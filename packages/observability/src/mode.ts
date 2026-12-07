/**
 * Split 13 §6.4 — the degradation ladder, enforced twice and owned nowhere near
 * `withTransaction`: the edge plugin is the friendly path, the 0021 trigger the one that
 * cannot be bypassed. Reads degrade LAST — a database incident should cost a user the
 * ability to send money, not the ability to see it.
 */
import { getConfig } from '@app/config';
import type { Principal } from '@app/auth';
import { AppError, counter, log } from '@app/core';
import { query, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import fp from 'fastify-plugin';
import type { FastifyPluginAsync } from 'fastify';

export type DegradationMode = 'full' | 'read_only' | 'outage';

export interface ModeState {
  readonly mode: DegradationMode;
  readonly version: number;
  readonly reason: string;
  readonly actorId: string;
  readonly changedAt: Date;
}

export class SystemReadOnlyError extends AppError {
  constructor() {
    super({
      code: 'service_read_only',
      httpStatus: 503,
      message: 'the system is in read-only mode; money movement is paused',
    });
  }
}
export class SystemOutageError extends AppError {
  constructor() {
    super({
      code: 'service_unavailable',
      httpStatus: 503,
      message: 'the system is in a declared outage',
    });
  }
}

const staleReads = counter('ops_mode_stale_reads_total');

let cached: ModeState | undefined;
let refresher: NodeJS.Timeout | undefined;

function rowToState(row: {
  mode: DegradationMode;
  version: string;
  reason: string;
  actor_id: string;
  changed_at: Date;
}): ModeState {
  return {
    mode: row.mode,
    version: Number(row.version),
    reason: row.reason,
    actorId: row.actor_id,
    changedAt: row.changed_at,
  };
}

async function readMode(): Promise<ModeState> {
  const { rows } = await query<{
    mode: DegradationMode;
    version: string;
    reason: string;
    actor_id: string;
    changed_at: Date;
  }>(
    'SELECT mode, version::text AS version, reason, actor_id, changed_at FROM ops_degradation_mode WHERE id = 1',
  );
  const row = rows[0];
  if (row === undefined) throw new Error('ops_degradation_mode row missing');
  return rowToState(row);
}

/** §4.2 — never throws; a read failure keeps the LAST KNOWN mode and counts the staleness.
 *  Never fails open to `full` on a read error, never closed to `outage` on a transient one;
 *  the DB guard remains authoritative for writes (§8 #6). */
export async function refreshMode(): Promise<void> {
  try {
    cached = await readMode();
  } catch (err) {
    staleReads.inc();
    log.warn({ err }, 'degradation mode unreadable; keeping the last known mode');
  }
}

/** Process-local, refreshed every MODE_CACHE_MS. Before the first successful refresh the
 *  answer is the seeded initial: 'full'. */
export function currentMode(): DegradationMode {
  return cached?.mode ?? 'full';
}

export async function modeState(): Promise<ModeState> {
  return readMode();
}

/** §6.4's transition table: degrading may skip a rung; recovering may not. */
export function transitionAllowed(from: DegradationMode, to: DegradationMode): boolean {
  if (from === to) return false;
  if (from === 'outage' && to === 'full') return false; // pass through read_only and LOOK
  return true;
}

export async function setMode(
  p: Principal,
  input: { mode: DegradationMode; reason: string; expectedVersion: number },
): Promise<ModeState> {
  if (!['full', 'read_only', 'outage'].includes(input.mode)) {
    throw new AppError({ code: 'invalid_mode', httpStatus: 400, message: 'mode must be full, read_only or outage' });
  }
  if (typeof input.reason !== 'string' || input.reason.trim().length < 3) {
    throw new AppError({ code: 'reason_required', httpStatus: 422, message: 'a reason of at least 3 characters is required' });
  }
  const next = await withTransaction(async (tx) => {
    // The whole transition — mode row, history row, ops.mode_changed — runs as wallet_ops,
    // atomically. The role's exact grants are what make "the API role cannot change it"
    // (§3.2) a property rather than a comment; tests exercise this path, never a superuser.
    await tx.query('SET LOCAL ROLE wallet_ops');
    const before = await tx.query<{ mode: DegradationMode; version: string }>(
      'SELECT mode, version::text AS version FROM ops_degradation_mode WHERE id = 1 FOR UPDATE',
    );
    if (before.rows[0] === undefined) {
      throw new AppError({ code: 'internal_error', httpStatus: 500, message: 'the degradation mode row is missing' });
    }
    const from = before.rows[0].mode;
    // The stale-operator answer comes FIRST: a loser holding yesterday's version gets the
    // conflict, not a legality verdict computed against a state it never saw.
    if (Number(before.rows[0].version) !== input.expectedVersion) {
      throw new AppError({ code: 'mode_version_conflict', httpStatus: 409, message: 'another operator changed the mode; re-read and retry' });
    }
    if (!transitionAllowed(from, input.mode)) {
      throw new AppError({
        code: 'illegal_mode_transition',
        httpStatus: 409,
        message: `the ${from} → ${input.mode} transition is refused; recovery is one rung at a time`,
      });
    }
    const updated = await tx.query<{
      mode: DegradationMode;
      version: string;
      reason: string;
      actor_id: string;
      changed_at: Date;
    }>(
      `UPDATE ops_degradation_mode
          SET mode = $1, version = version + 1, reason = $2, actor_id = $3, changed_at = now()
        WHERE id = 1 AND version = $4
        RETURNING mode, version::text AS version, reason, actor_id, changed_at`,
      [input.mode, input.reason, p.userId, Number.isFinite(input.expectedVersion) ? input.expectedVersion : -1],
    );
    const row = updated.rows[0];
    if (row === undefined) {
      // Another operator moved it; the loser re-reads. Both intentions are in the history.
      throw new AppError({ code: 'mode_version_conflict', httpStatus: 409, message: 'another operator changed the mode; re-read and retry' });
    }
    await tx.query(
      `INSERT INTO ops_mode_transitions (from_mode, to_mode, reason, actor_id) VALUES ($1, $2, $3, $4)`,
      [from, input.mode, input.reason, p.userId],
    );
    await enqueueEvent(tx, {
      type: 'ops.mode_changed',
      aggregateId: 'degradation_mode',
      payload: {
        fromMode: from,
        toMode: input.mode,
        reason: input.reason,
        actorId: p.userId,
        version: Number(row.version),
        changedAt: row.changed_at.toISOString(),
      },
    });
    return rowToState(row);
  });
  cached = next;
  return next;
}

// ── Route classification (§6.4): ONE exported table, not per-route annotations ────────────

export type RouteClass = 'money_move' | 'read' | 'correction' | 'mutation_nonfinancial';

/** Method+prefix rules, most specific first. Adding a route cannot accidentally opt out:
 *  anything unmatched is treated as money_move AND fails the enumeration test by name. */
export const ROUTE_CLASSES: readonly { method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' | '*'; pattern: RegExp; cls: RouteClass }[] = [
  // correction — never blocked: a webhook rejected in read_only becomes a provider retry
  // storm and, later, a reconciliation break.
  { method: '*', pattern: /^\/support(\/|$)/, cls: 'correction' },
  { method: '*', pattern: /^\/ops(\/|$)/, cls: 'correction' },
  { method: '*', pattern: /^\/webhooks(\/|$)/, cls: 'correction' },
  { method: '*', pattern: /^\/v1\/ops(\/|$)/, cls: 'correction' },
  { method: '*', pattern: /^\/v1\/admin(\/|$)/, cls: 'correction' },
  { method: '*', pattern: /^\/(livez|readyz|healthz)$/, cls: 'read' },
  // money movement — every POST carrying idempotent() money semantics.
  { method: 'POST', pattern: /^\/v1\/topups(\/|$)/, cls: 'money_move' },
  { method: 'POST', pattern: /^\/v1\/cashouts(\/|$)/, cls: 'money_move' },
  { method: 'POST', pattern: /^\/v1\/withdrawals(\/|$)/, cls: 'money_move' },
  { method: 'POST', pattern: /^\/v1\/transfers$/, cls: 'money_move' },
  { method: 'POST', pattern: /^\/v1\/payments$/, cls: 'money_move' },
  { method: 'POST', pattern: /^\/v1\/payment-intents\/[^/]+\/(confirm|capture)$/, cls: 'money_move' },
  { method: 'POST', pattern: /^\/v1\/requests\/[^/]+\/accept$/, cls: 'money_move' },
  // Refunds are reversal-shaped postings (reverses_ref_id rides every leg), and a
  // degraded system must never be prevented from correcting itself — the same §6.4 rule
  // as /support reversals; the 0021 guard's bypass agrees.
  { method: 'POST', pattern: /^\/v1\/refunds(\/|$)/, cls: 'correction' },
  // nonfinancial mutations — blocked only at outage.
  { method: '*', pattern: /^\/v1\/payment-intents(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/requests(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/funding-sources(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/kyc(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/disputes(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/merchants(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/wallet-qr(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/users(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/bill-splits(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/notifications(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/statements(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/qr(\/|$)/, cls: 'mutation_nonfinancial' },
  { method: '*', pattern: /^\/v1\/devices(\/|$)/, cls: 'mutation_nonfinancial' },
  // Split 14 (plan D10): issuing, freezing or re-limiting a card moves no money. The card
  // network's webhook is under /webhooks (correction) and handles read-only itself (14 §6.6).
  { method: '*', pattern: /^\/v1\/cards(\/|$)/, cls: 'mutation_nonfinancial' },
];

export function classifyRoute(
  method: string,
  url: string,
): { cls: RouteClass; explicit: boolean } {
  const path = url.split('?')[0] ?? url;
  if (method === 'GET' || method === 'HEAD') {
    // Reads degrade LAST (§6.4) — except /support, /ops, /webhooks which are corrections.
    for (const rule of ROUTE_CLASSES) {
      if (rule.cls === 'correction' && rule.pattern.test(path)) return { cls: 'correction', explicit: true };
    }
    return { cls: 'read', explicit: true };
  }
  for (const rule of ROUTE_CLASSES) {
    if ((rule.method === '*' || rule.method === method) && rule.pattern.test(path)) {
      return { cls: rule.cls, explicit: true };
    }
  }
  // Fail closed, loudly: unclassified mutations are money moves and the enumeration test
  // fails the build naming them (§8 #7).
  return { cls: 'money_move', explicit: false };
}

/** onRequest hook, registered once per service composition root (01 §2's extension point).
 *  fastify-plugin, so the hook escapes plugin encapsulation and covers every route. */
export const degradationPlugin: FastifyPluginAsync = fp(async (fastify) => {
  await refreshMode();
  if (refresher === undefined) {
    refresher = setInterval(() => void refreshMode(), getConfig().ops.modeCacheMs);
    refresher.unref();
  }
  fastify.addHook('onRequest', (request, _reply, done) => {
    const mode = currentMode();
    if (mode === 'full') {
      done();
      return;
    }
    const { cls } = classifyRoute(request.method, request.url);
    if (cls === 'correction') {
      done();
      return;
    }
    if (mode === 'read_only') {
      if (cls === 'money_move') {
        done(new SystemReadOnlyError());
        return;
      }
      done();
      return;
    }
    // outage: everything but corrections is refused; readyz separately reports 503.
    done(new SystemOutageError());
  });
}, { name: 'degradation-plugin' });

/** Test seam: forget the cached mode (a suite's schema is not another suite's). */
export function resetModeCacheForTests(): void {
  cached = undefined;
  if (refresher !== undefined) {
    clearInterval(refresher);
    refresher = undefined;
  }
}
