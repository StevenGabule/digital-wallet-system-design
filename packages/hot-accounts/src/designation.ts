/**
 * §6.5 — designation. Promotion is immediate (adding a serial path alongside a parallel one
 * is correct in both orders); demotion drains through the marker, because removing the serial
 * path while messages sit behind it could commit a new direct write ahead of an older queued
 * one. No cent is lost either way — which is exactly why it is prevented deliberately.
 */
import { correlationId, newId } from '@app/core';
import { getConfig } from '@app/config';
import { query, type Tx } from '@app/db';
import { AccountNotFoundError } from '@app/ledger';
import { enqueueEvent } from '@app/outbox';
import {
  AccountAlreadyHotError,
  AccountNotHotError,
  DemotionInProgressError,
  HotAccountLimitReachedError,
} from './errors.ts';
import type { HotAccountView, HotState } from './types.ts';

export async function promote(
  tx: Tx,
  args: {
    accountId: string;
    reason: 'manual' | 'auto_contention';
    actorId?: string;
    note?: string;
  },
): Promise<void> {
  const account = await tx.query('SELECT 1 FROM accounts WHERE id = $1', [args.accountId]);
  if (account.rows.length === 0) throw new AccountNotFoundError({ accountId: args.accountId });

  // Lock the designation row (if any) so two transitions serialize.
  const existing = await tx.query<{ state: HotState }>(
    'SELECT state::text AS state FROM hot_accounts WHERE account_id = $1 FOR UPDATE',
    [args.accountId],
  );
  const state = existing.rows[0]?.state;
  if (state === 'hot') throw new AccountAlreadyHotError(args.accountId);
  if (state === 'draining') throw new DemotionInProgressError(args.accountId);

  // The cap counts hot + draining. Enforced because promoting an uncontended account is a
  // THROUGHPUT REDUCTION — over-promotion is this feature's failure mode (§6.5).
  const active = await tx.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM hot_accounts WHERE state <> 'cold'`,
  );
  const limit = getConfig().hot.maxAccounts;
  if (Number(active.rows[0]?.n ?? 0) >= limit) throw new HotAccountLimitReachedError(limit);

  await tx.query(
    `INSERT INTO hot_accounts (account_id, state, reason, actor_id, note, promoted_at, last_transition_at)
     VALUES ($1, 'hot', $2::hot_account_reason, $3, $4, now(), now())
     ON CONFLICT (account_id) DO UPDATE
        SET state = 'hot', reason = EXCLUDED.reason, actor_id = EXCLUDED.actor_id,
            note = EXCLUDED.note, promoted_at = now(), drain_started_at = NULL,
            drain_marker_ref = NULL, demoted_at = NULL, last_transition_at = now()`,
    [args.accountId, args.reason, args.actorId ?? null, args.note ?? null],
  );

  await enqueueEvent(tx, {
    type: 'hot_account.promoted',
    aggregateId: args.accountId,
    payload: {
      accountId: args.accountId,
      reason: args.reason,
      actorId: args.actorId ?? null,
      note: args.note ?? null,
      occurredAt: new Date().toISOString(),
    },
  });
}

/**
 * §6.5 — the drain marker IS the demotion mechanism: a `hot_writes` row with an empty leg
 * list enqueued into the account's own group. FIFO guarantees per-group order, so when the
 * consumer reaches it, everything enqueued before it has been processed. The caller sends
 * the SQS message AFTER COMMIT (01 §6.1); the enqueue-recovery sweeper is the net.
 */
export async function beginDemotion(
  tx: Tx,
  args: { accountId: string; actorId?: string },
): Promise<void> {
  const existing = await tx.query<{ state: HotState }>(
    'SELECT state::text AS state FROM hot_accounts WHERE account_id = $1 FOR UPDATE',
    [args.accountId],
  );
  const state = existing.rows[0]?.state;
  if (state === undefined || state === 'cold') throw new AccountNotHotError(args.accountId);
  if (state === 'draining') throw new DemotionInProgressError(args.accountId);

  const depth = await tx.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM hot_writes WHERE message_group_id = $1 AND state = 'queued'`,
    [args.accountId],
  );

  const markerRef = newId('ref');
  await tx.query(
    `INSERT INTO hot_writes (id, ref_id, message_group_id, account_ids, posting, principal_id, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      newId('hw'),
      markerRef,
      args.accountId,
      [args.accountId],
      JSON.stringify({ kind: 'drain_marker', legs: [], header: null, events: [] }),
      args.actorId ?? 'system',
      correlationId(),
    ],
  );
  await tx.query(
    `UPDATE hot_accounts
        SET state = 'draining', drain_started_at = now(), drain_marker_ref = $2,
            actor_id = COALESCE($3, actor_id), last_transition_at = now()
      WHERE account_id = $1`,
    [args.accountId, markerRef, args.actorId ?? null],
  );

  await enqueueEvent(tx, {
    type: 'hot_account.demotion_started',
    aggregateId: args.accountId,
    payload: {
      accountId: args.accountId,
      actorId: args.actorId ?? null,
      queuedDepth: Number(depth.rows[0]?.n ?? 0),
      occurredAt: new Date().toISOString(),
    },
  });
}

interface ViewRow {
  account_id: string;
  state: HotState;
  reason: 'manual' | 'auto_contention';
  actor_id: string | null;
  note: string | null;
  promoted_at: Date | null;
  drain_started_at: Date | null;
  depth: string;
  oldest_age_ms: string | null;
}

export async function listHotAccounts(): Promise<readonly HotAccountView[]> {
  const { rows } = await query<ViewRow>(
    `SELECT h.account_id, h.state::text AS state, h.reason::text AS reason, h.actor_id, h.note,
            h.promoted_at, h.drain_started_at,
            count(w.id) FILTER (WHERE w.state = 'queued')::text AS depth,
            (EXTRACT(EPOCH FROM (now() - min(w.created_at) FILTER (WHERE w.state = 'queued'))) * 1000)::bigint::text
              AS oldest_age_ms
       FROM hot_accounts h
       LEFT JOIN hot_writes w ON w.message_group_id = h.account_id
      WHERE h.state <> 'cold'
      GROUP BY h.account_id
      ORDER BY h.account_id`,
  );
  return rows.map((r) => ({
    accountId: r.account_id,
    state: r.state,
    reason: r.reason,
    actorId: r.actor_id,
    note: r.note,
    promotedAt: r.promoted_at?.toISOString() ?? null,
    drainStartedAt: r.drain_started_at?.toISOString() ?? null,
    queuedDepth: Number(r.depth),
    oldestQueuedAgeMs: r.oldest_age_ms === null ? null : Number(r.oldest_age_ms),
  }));
}
