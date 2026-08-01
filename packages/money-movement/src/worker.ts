/**
 * §6.1 — the poller. Claims due sagas with FOR UPDATE SKIP LOCKED (N replicas, no
 * coordination), leases them briefly, then runs `decideNextAction` → `executeStep`.
 * The same tick drains recorded-but-unapplied webhooks (plan §2: the poller IS the fast
 * path at 250 ms) and extends saga holds (T18).
 */
import { currentContext, enterWithContext, log, newId, runWithContext } from '@app/core';
import { query, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { decideNextAction } from './decide.ts';
import { executeStep, type ExecutorDeps } from './executor.ts';
import { loadSaga, loadSteps } from './repo.ts';
import { HOLD_EXTEND_MARGIN_MS } from './types.ts';

const CLAIM_LEASE_MS = 5_000;

export async function runDueSagas(
  deps: ExecutorDeps,
  opts: { batchSize?: number; now?: Date } = {},
): Promise<{ claimed: number; advanced: number; parked: number }> {
  const batchSize = opts.batchSize ?? 20;
  // The DATABASE clock, not the host's: next_attempt_at is stamped by now(), and a Docker
  // VM's clock routinely runs ahead of the host — a host Date would find freshly-stamped
  // work perpetually "not due". opts.now exists for tests that time-travel.
  const now =
    opts.now ??
    (await query<{ now: Date }>(`SELECT now() AS now`)).rows[0]?.now ??
    new Date();

  const ids = await withTransaction(async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `SELECT id FROM money_sagas
        WHERE status IN ('created','reserved','rail_submitted','pending_settlement',
                         'rail_indeterminate','compensating')
          AND next_attempt_at IS NOT NULL AND next_attempt_at <= $1
        ORDER BY next_attempt_at
        FOR UPDATE SKIP LOCKED
        LIMIT $2`,
      [now, batchSize],
    );
    // Short lease so a second tick (or replica) skips these while we work them.
    if (rows.length > 0) {
      await tx.query(
        `UPDATE money_sagas SET next_attempt_at = $2 WHERE id = ANY($1)`,
        [rows.map((r) => r.id), new Date(now.getTime() + CLAIM_LEASE_MS)],
      );
    }
    return rows.map((r) => r.id);
  });

  let advanced = 0;
  let parked = 0;
  // The lease pushed next_attempt_at 5 s out; these rows WERE due at claim time, so the
  // decision runs at the lease horizon — otherwise the claim sabotages its own decider.
  const decisionNow = new Date(now.getTime() + CLAIM_LEASE_MS + 1);
  for (const sagaId of ids) {
    await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
      const saga = await loadSaga(sagaId);
      if (saga === null) return;
      // §6.1 (13's conformance fix): the turn runs under the SAGA's causal id — one
      // correlation per chain, minted once by the originating request, never re-minted.
      const ctx = currentContext();
      if (saga.correlationId !== null && ctx !== undefined) {
        enterWithContext({ ...ctx, correlationId: saga.correlationId });
      }
      await extendHoldIfNeeded(sagaId);
      const steps = await loadSteps(sagaId);
      const action = decideNextAction(saga, steps, decisionNow);
      switch (action.kind) {
        case 'run': {
          const viaAbandon =
            action.step === 'compensate_release' && saga.status === 'rail_indeterminate';
          try {
            const result = await executeStep(sagaId, action.step, deps, { viaAbandon });
            if (result !== null) advanced += 1;
          } catch (err) {
            if ((err as { code?: string }).code === 'step_request_hash_mismatch') {
              // §3.2: a drifting retry input is a hard stop, never a silent proceed.
              parked += 1;
              await parkSaga(sagaId, 'step_request_hash_mismatch');
              return;
            }
            throw err;
          }
          return;
        }
        case 'park': {
          parked += 1;
          await parkSaga(sagaId, action.reason);
          return;
        }
        case 'wait':
        case 'done':
          return;
      }
    });
  }
  return { claimed: ids.length, advanced, parked };
}

/** T18 — 05 owns saga-hold lifetimes; extend when the margin runs thin. */
async function extendHoldIfNeeded(sagaId: string): Promise<void> {
  await query(
    `UPDATE holds h
        SET expires_at = now() + interval '1 hour'
       FROM money_sagas s
      WHERE s.id = $1 AND h.id = s.hold_id AND h.state = 'pending'
        AND s.terminal_at IS NULL
        AND h.expires_at < now() + ($2 || ' milliseconds')::interval`,
    [sagaId, String(HOLD_EXTEND_MARGIN_MS)],
  );
}

async function parkSaga(sagaId: string, reason: string): Promise<void> {
  await withTransaction(async (tx) => {
    const { rows } = await tx.query<{ status: string; kind: string; amount_cents: string; indeterminate_since: Date | null; last_error_code: string | null }>(
      `SELECT status, kind, amount_cents::text AS amount_cents, indeterminate_since, last_error_code
         FROM money_sagas WHERE id = $1 FOR UPDATE`,
      [sagaId],
    );
    const row = rows[0];
    if (row === undefined || ['settled', 'failed', 'returned', 'needs_operator'].includes(row.status)) return;
    await tx.query(
      `UPDATE money_sagas
          SET status = 'needs_operator', last_error_code = coalesce(last_error_code, $2),
              terminal_at = now(), next_attempt_at = NULL, updated_at = now()
        WHERE id = $1`,
      [sagaId, reason],
    );
    await enqueueEvent(tx, {
      type: 'saga.needs_operator',
      aggregateId: sagaId,
      payload: {
        sagaId,
        kind: row.kind,
        status: row.status,
        amountCents: Number(row.amount_cents),
        indeterminateSince: row.indeterminate_since?.toISOString() ?? null,
        lastErrorCode: row.last_error_code ?? reason,
      },
    });
  });
  log.warn({ reasonCode: reason }, 'saga parked for an operator');
}

/** Drain recorded-but-unapplied webhook events. */
export async function drainWebhookEvents(limit = 50): Promise<number> {
  const { rows } = await query<{ provider: 'ach' | 'card'; provider_event_id: string }>(
    `SELECT provider, provider_event_id FROM webhook_events
      WHERE status = 'processing' ORDER BY received_at LIMIT $1`,
    [limit],
  );
  const { applyWebhookEvent } = await import('./webhooks.ts');
  let applied = 0;
  for (const row of rows) {
    await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
      // The apply step re-enters the saga's causal id below, once resolved (webhooks.ts).
      try {
        await applyWebhookEvent(row.provider, row.provider_event_id);
        applied += 1;
      } catch (err) {
        log.error({ err }, 'webhook apply failed; will retry next tick');
      }
    });
  }
  return applied;
}

/** §4 — operator resolution, called by 10/11 tooling. */
export async function resolveIndeterminateSaga(args: {
  sagaId: string;
  resolution: 'force_settle' | 'force_compensate' | 'write_off';
  actorId: string;
  note: string;
}): Promise<void> {
  await withTransaction(async (tx) => {
    const { rows } = await tx.query<{ status: string }>(
      `SELECT status FROM money_sagas WHERE id = $1 FOR UPDATE`,
      [args.sagaId],
    );
    const status = rows[0]?.status;
    if (status !== 'needs_operator' && status !== 'rail_indeterminate') {
      throw new Error(`saga ${args.sagaId} is ${status ?? 'missing'}, not operator-resolvable`);
    }
    const next =
      args.resolution === 'force_settle'
        ? 'rail_submitted' // resume at post_pending / settle path (C13)
        : 'compensating'; // C14; write_off compensates and the note carries the decision
    await tx.query(
      `UPDATE money_sagas
          SET status = $2, resolved_by = $3, resolved_at = now(), resolution = $4,
              next_attempt_at = now(), terminal_at = NULL, updated_at = now()
        WHERE id = $1`,
      [args.sagaId, next, args.actorId, args.resolution],
    );
    await enqueueEvent(tx, {
      type: 'saga.resolved_by_operator',
      aggregateId: args.sagaId,
      payload: { sagaId: args.sagaId, resolution: args.resolution, actorId: args.actorId, note: args.note },
    });
  });
}
