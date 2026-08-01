/**
 * §6.2 steps 2–3 — the executor. Claim the attempt (TX1, `sse_attempt_uq` arbitrates), do
 * the work, record exactly one success (`sse_one_success_uq`). The rail's own idempotency
 * key collapses concurrent physical submissions; the index collapses concurrent recordings.
 *
 * Compensation shapes under R1 semantics (plan §1):
 *   pre-post   → releaseHold (nothing was debited; the hold evaporates)
 *   pre-settle → releasePendingRef (the released mirrors ARE the never-settled marker)
 *   post-settle→ reversing legs with reverses_ref_id; a top-up clawback splits any
 *                shortfall to suspense per R3 (wallets never go negative).
 */
import { AppError, log, newId, sha256Hex, type Money } from '@app/core';
import { query, withTransaction } from '@app/db';
import type { Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import {
  placeHold,
  postEntries,
  releaseHold,
  releasePendingRef,
  settleRef,
} from '@app/ledger';
import {
  RailRejectedError,
  RailTimeoutError,
  type BankRail,
  type CardRail,
  type RailOperation,
} from '@app/rails';
import { recordExpectation } from '@app/reconciliation';
import { lockSaga, mapSaga, type SagaRow } from './repo.ts';
import {
  CASHOUT_INDETERMINATE_DEADLINE_MS,
  PROBE_SCHEDULE_MS,
  SUBMIT_BACKOFF_MS,
  SUBMIT_MAX_ATTEMPTS,
  TOPUP_INDETERMINATE_DEADLINE_MS,
  type MoneySaga,
  type SagaStep,
  type StepExecution,
} from './types.ts';

export interface ExecutorDeps {
  bank: BankRail;
  card: CardRail;
}

const FUNDING_CLEARING = 'acc_funding_clearing_usd';
const SUSPENSE = 'acc_suspense_usd';

interface ClaimResult {
  attempt: number;
  claimed: boolean;
}

/** TX1 — claim this attempt. The loser's INSERT conflicts and it backs off. */
async function claimAttempt(
  sagaId: string,
  step: SagaStep,
  idempotencyKey: string,
  requestHash: string,
): Promise<ClaimResult> {
  return withTransaction(async (tx) => {
    const { rows } = await tx.query<{ n: string; prior_hash: string | null }>(
      `SELECT count(*)::text AS n,
              (SELECT request_hash FROM saga_step_executions
                WHERE saga_id = $1 AND step = $2 ORDER BY attempt DESC LIMIT 1) AS prior_hash
         FROM saga_step_executions WHERE saga_id = $1 AND step = $2`,
      [sagaId, step],
    );
    const attempt = Number(rows[0]?.n ?? 0) + 1;
    const priorHash = rows[0]?.prior_hash;
    if (priorHash !== null && priorHash !== undefined && priorHash !== requestHash) {
      // §3.2: a retry that reconstructed its input differently is a bug made visible —
      // hard-stop, never a silent proceed.
      throw new AppError({
        code: 'step_request_hash_mismatch',
        httpStatus: 500,
        message: 'retry input drifted from the original attempt',
      });
    }
    const { rowCount } = await tx.query(
      `INSERT INTO saga_step_executions (saga_id, step, attempt, status, idempotency_key, request_hash)
       VALUES ($1, $2, $3, 'started', $4, $5)
       ON CONFLICT (saga_id, step, attempt) DO NOTHING`,
      [sagaId, step, attempt, idempotencyKey, requestHash],
    );
    return { attempt, claimed: (rowCount ?? 0) === 1 };
  });
}

async function finishStep(
  tx: Tx,
  sagaId: string,
  step: SagaStep,
  attempt: number,
  status: 'succeeded' | 'failed',
  errorCode?: string,
  response?: unknown,
): Promise<void> {
  await tx.query(
    `UPDATE saga_step_executions
        SET status = $4, error_code = $5, response = $6, finished_at = now()
      WHERE saga_id = $1 AND step = $2 AND attempt = $3`,
    [sagaId, step, attempt, status, errorCode ?? null, response !== undefined ? JSON.stringify(response) : null],
  );
}

function eventPrefix(kind: MoneySaga['kind']): 'topup' | 'cashout' {
  return kind === 'topup' ? 'topup' : 'cashout';
}

// ── submit_rail ─────────────────────────────────────────────────────────────────────────

type RailOutcome =
  | { outcome: 'accepted'; op: RailOperation }
  | { outcome: 'rejected'; code: string }
  | { outcome: 'timeout'; railOpId: string | null };

async function callRail(tx: Tx, saga: MoneySaga, deps: ExecutorDeps): Promise<RailOutcome> {
  try {
    if (saga.rail === 'card') {
      // §6.2: a top-up's amount cannot change between auth and capture — one adapter call.
      const auth = await deps.card.authorize(tx, {
        railIdempotencyKey: saga.railIdempotencyKey,
        fundingSourceId: saga.fundingSourceId,
        userId: saga.initiatorId,
        refId: saga.refId,
        amount: saga.amountCents,
        descriptor: 'TOPUP',
      });
      const captured = await deps.card.capture(tx, {
        railIdempotencyKey: `${saga.railIdempotencyKey}:capture`,
        railOpId: auth.id,
        amount: saga.amountCents,
      });
      return { outcome: 'accepted', op: captured };
    }
    const req = {
      railIdempotencyKey: saga.railIdempotencyKey,
      fundingSourceId: saga.fundingSourceId,
      userId: saga.initiatorId,
      refId: saga.refId,
      amount: saga.amountCents,
      secCode: 'WEB' as const,
      descriptor: saga.kind === 'topup' ? 'TOPUP' : 'CASHOUT',
    };
    const op =
      saga.kind === 'topup' ? await deps.bank.debit(tx, req) : await deps.bank.credit(tx, req);
    if (op.status === 'submitted_unknown') {
      // The idempotent replay of an unacknowledged submission is STILL unacknowledged —
      // reading the echo as acceptance would post legs for money that may never move.
      return { outcome: 'timeout', railOpId: op.id };
    }
    if (op.status === 'failed' || op.status === 'declined' || op.status === 'canceled') {
      return { outcome: 'rejected', code: op.returnCode ?? op.status };
    }
    return { outcome: 'accepted', op };
  } catch (e) {
    if (e instanceof RailTimeoutError) return { outcome: 'timeout', railOpId: e.railOpId };
    if (e instanceof RailRejectedError) return { outcome: 'rejected', code: e.code };
    throw e;
  }
}

async function runSubmitRail(
  saga: MoneySaga,
  attempt: number,
  deps: ExecutorDeps,
): Promise<void> {
  await withTransaction(
    async (tx) => {
      const fresh = await lockSaga(tx, saga.id);
      if (fresh.status !== 'reserved') {
        await finishStep(tx, saga.id, 'submit_rail', attempt, 'failed', 'stale_status');
        return;
      }
      const result = await callRail(tx, fresh, deps);

      if (result.outcome === 'accepted') {
        await finishStep(tx, saga.id, 'submit_rail', attempt, 'succeeded', undefined, {
          railOpId: result.op.id,
        });
        await tx.query(
          `UPDATE money_sagas
              SET status = 'rail_submitted', rail_reference = $2, rail_outcome_rank = 10,
                  attempt_count = $3, next_attempt_at = now(), updated_at = now()
            WHERE id = $1`,
          [saga.id, result.op.id, attempt],
        );
        return;
      }

      if (result.outcome === 'rejected') {
        // T4/C4: nothing posted yet — release path.
        await finishStep(tx, saga.id, 'submit_rail', attempt, 'failed', result.code);
        await tx.query(
          `UPDATE money_sagas
              SET status = 'compensating', last_error_code = $2, attempt_count = $3,
                  next_attempt_at = now(), updated_at = now()
            WHERE id = $1`,
          [saga.id, result.code, attempt],
        );
        return;
      }

      // Timeout: absence of information, never failure (§6.5).
      await finishStep(tx, saga.id, 'submit_rail', attempt, 'failed', 'rail_timeout');
      if (attempt < SUBMIT_MAX_ATTEMPTS) {
        const backoff = SUBMIT_BACKOFF_MS[attempt - 1] ?? 32_000;
        const jitter = Math.floor(Math.random() * backoff);
        await tx.query(
          `UPDATE money_sagas
              SET attempt_count = $2,
                  next_attempt_at = now() + ($3 || ' milliseconds')::interval,
                  updated_at = now()
            WHERE id = $1`,
          [saga.id, attempt, String(jitter)],
        );
        return;
      }
      const deadlineMs =
        fresh.kind === 'topup' ? TOPUP_INDETERMINATE_DEADLINE_MS : CASHOUT_INDETERMINATE_DEADLINE_MS;
      await tx.query(
        `UPDATE money_sagas
            SET status = 'rail_indeterminate', attempt_count = $2,
                indeterminate_since = now(),
                deadline_at = now() + ($3 || ' milliseconds')::interval,
                next_attempt_at = now() + ($4 || ' milliseconds')::interval,
                updated_at = now()
          WHERE id = $1`,
        [saga.id, attempt, String(deadlineMs), String(PROBE_SCHEDULE_MS[0])],
      );
      if (fresh.holdId !== null) {
        // C6: the hold must outlive the deadline; 05 owns saga-hold lifetimes (plan §1 #6).
        await tx.query(
          `UPDATE holds SET expires_at = now() + ($2 || ' milliseconds')::interval
            WHERE id = $1 AND state = 'pending'`,
          [fresh.holdId, String(deadlineMs + 3_600_000)],
        );
      }
    },
    { isolation: 'serializable' },
  );
}

// ── post_pending (T7/C7) ────────────────────────────────────────────────────────────────

async function runPostPending(saga: MoneySaga, attempt: number): Promise<void> {
  await withTransaction(
    async (tx) => {
      const fresh = await lockSaga(tx, saga.id);
      if (fresh.status !== 'rail_submitted') {
        await finishStep(tx, saga.id, 'post_pending', attempt, 'failed', 'stale_status');
        return;
      }
      // R2's blessed pattern: neutralize the hold and post the forward pair under the
      // saga's OWN refId, one transaction — the rows 11 matches.
      if (fresh.holdId !== null) {
        await releaseHold(tx, fresh.holdId, 'superseded_by_pending_legs');
      }
      await postEntries(tx, {
        refId: fresh.refId,
        legs: [
          {
            accountId: fresh.sourceAccountId,
            direction: 'debit',
            amountCents: fresh.amountCents,
            state: 'pending_settlement',
          },
          {
            accountId: fresh.destinationAccountId,
            direction: 'credit',
            amountCents: fresh.amountCents,
            state: 'pending_settlement',
          },
        ],
      });
      const txnType = fresh.kind === 'topup' ? 'topup' : 'withdrawal';
      await tx.query(
        `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id,
                                   amount_cents, currency, ref_id)
         VALUES ($1, $2, 'pending', $3, NULL, $4, 'USD', $5)
         ON CONFLICT (ref_id) DO NOTHING`,
        [fresh.txnId, txnType, fresh.initiatorId, Number(fresh.amountCents), fresh.refId],
      );
      // 11 §4.1 (plan D3): the settlement expectation is born in the SAME transaction
      // as the pending legs. The rail's own reference is already known — submit_rail
      // precedes this step — so the matcher gets its P1 key from day one.
      const { rows: railOp } = await tx.query<{ trace_number: string | null; network_reference_id: string | null }>(
        `SELECT trace_number, network_reference_id FROM rail_operations WHERE id = $1`,
        [fresh.railReference],
      );
      const railRef = fresh.rail === 'bank'
        ? railOp[0]?.trace_number
        : railOp[0]?.network_reference_id;
      await recordExpectation(tx, {
        refId: fresh.refId,
        clearingAccountId: fresh.kind === 'topup' ? fresh.sourceAccountId : fresh.destinationAccountId,
        rail: fresh.rail === 'bank' ? 'bank_ach' : 'card_network',
        direction: fresh.kind === 'topup' ? 'inbound' : 'outbound',
        amountCents: fresh.amountCents,
        counterpartyRef: fresh.fundingSourceId,
        railReference: railRef ?? undefined,
        // ponytail: fixed SLAs (ACH T+2 business ≤ 4 calendar days, card T+3); a real
        // rail calendar replaces these when one exists.
        expectedBy: new Date(Date.now() + (fresh.rail === 'bank' ? 4 : 3) * 86_400_000),
      });
      await finishStep(tx, saga.id, 'post_pending', attempt, 'succeeded');
      await tx.query(
        `UPDATE money_sagas SET status = 'pending_settlement', next_attempt_at = NULL,
                updated_at = now()
          WHERE id = $1`,
        [saga.id],
      );
      await enqueueEvent(tx, {
        type: `${eventPrefix(fresh.kind)}.pending`,
        aggregateId: saga.id,
        payload: {
          sagaId: saga.id,
          txnId: fresh.txnId,
          userId: fresh.initiatorId,
          amountCents: Number(fresh.amountCents),
          refId: fresh.refId,
        },
      });
    },
    { isolation: 'serializable' },
  );
}

// ── settle_entries (T8/C8, webhook-driven) ──────────────────────────────────────────────

export async function runSettleEntries(tx: Tx, saga: MoneySaga): Promise<void> {
  await settleRef(tx, saga.refId);
  await tx.query(`UPDATE transactions SET status = 'completed', updated_at = now() WHERE id = $1`, [
    saga.txnId,
  ]);
  await tx.query(
    `INSERT INTO saga_step_executions
       (saga_id, step, attempt, status, idempotency_key, request_hash, finished_at)
     VALUES ($1, 'settle_entries', 1, 'succeeded', $1, $2, now())
     ON CONFLICT (saga_id, step, attempt) DO NOTHING`,
    [saga.id, saga.refId],
  );
  await tx.query(
    `UPDATE money_sagas SET status = 'settled', terminal_at = now(), next_attempt_at = NULL,
            updated_at = now()
      WHERE id = $1`,
    [saga.id],
  );
  await enqueueEvent(tx, {
    type: `${eventPrefix(saga.kind)}.settled`,
    aggregateId: saga.id,
    payload: {
      sagaId: saga.id,
      txnId: saga.txnId,
      userId: saga.initiatorId,
      amountCents: Number(saga.amountCents),
      refId: saga.refId,
    },
  });
}

// ── probe_rail (§6.5 step 2) ────────────────────────────────────────────────────────────

async function runProbe(saga: MoneySaga, attempt: number): Promise<void> {
  const { rows } = await query<{ id: string; status: string }>(
    `SELECT id, status FROM rail_operations WHERE rail = $1 AND rail_idempotency_key = $2`,
    [saga.rail, saga.railIdempotencyKey],
  );
  const op = rows[0];
  const definiteAccept =
    op !== undefined && ['submitted', 'authorized', 'captured', 'settled'].includes(op.status);
  const definiteReject =
    op !== undefined && ['failed', 'declined', 'canceled', 'voided'].includes(op.status);

  await withTransaction(
    async (tx) => {
      const fresh = await lockSaga(tx, saga.id);
      if (fresh.status !== 'rail_indeterminate') {
        await finishStep(tx, saga.id, 'probe_rail', attempt, 'failed', 'stale_status');
        return;
      }
      await finishStep(tx, saga.id, 'probe_rail', attempt, 'succeeded', undefined, {
        found: op?.status ?? 'not_found',
      });
      if (definiteAccept) {
        await tx.query(
          `UPDATE money_sagas SET status = 'rail_submitted', rail_reference = coalesce(rail_reference, $2),
                  rail_outcome_rank = GREATEST(rail_outcome_rank, 10),
                  next_attempt_at = now(), updated_at = now()
            WHERE id = $1`,
          [saga.id, op?.id],
        );
        return;
      }
      if (definiteReject || op === undefined) {
        // T13: rejected or never landed → release path.
        await tx.query(
          `UPDATE money_sagas SET status = 'compensating', last_error_code = $2,
                  next_attempt_at = now(), updated_at = now()
            WHERE id = $1`,
          [saga.id, op?.status ?? 'not_found'],
        );
        return;
      }
      // Still indefinite: widen the probe schedule (T14).
      const nextMs = PROBE_SCHEDULE_MS[Math.min(attempt, PROBE_SCHEDULE_MS.length - 1)] ?? 3_600_000;
      await tx.query(
        `UPDATE money_sagas SET next_attempt_at = now() + ($2 || ' milliseconds')::interval,
                updated_at = now()
          WHERE id = $1`,
        [saga.id, String(nextMs)],
      );
    },
    { isolation: 'serializable' },
  );
}

// ── compensations ───────────────────────────────────────────────────────────────────────

async function runCompensateRelease(saga: MoneySaga, attempt: number, viaAbandon: boolean): Promise<void> {
  await withTransaction(
    async (tx) => {
      const fresh = await lockSaga(tx, saga.id);
      if (['failed', 'returned', 'settled', 'needs_operator'].includes(fresh.status)) {
        await finishStep(tx, saga.id, 'compensate_release', attempt, 'failed', 'stale_status');
        return;
      }
      if (fresh.holdId !== null) {
        await releaseHold(tx, fresh.holdId, viaAbandon ? 'indeterminate_abandoned' : (fresh.railReturnCode ?? 'rail_rejected'));
      }
      await finishStep(tx, saga.id, 'compensate_release', attempt, 'succeeded');
      await tx.query(
        `UPDATE money_sagas SET status = 'failed', terminal_at = now(), next_attempt_at = NULL,
                updated_at = now()
          WHERE id = $1`,
        [saga.id],
      );
      await enqueueEvent(tx, {
        type: `${eventPrefix(fresh.kind)}.failed`,
        aggregateId: saga.id,
        payload: {
          sagaId: saga.id,
          // Split 09 (its plan D4): the read-side flips the transaction document by txnId.
          txnId: fresh.txnId,
          userId: fresh.initiatorId,
          amountCents: Number(fresh.amountCents),
          reasonCode: fresh.railReturnCode ?? (viaAbandon ? 'indeterminate_abandoned' : 'rail_rejected'),
        },
      });
      if (viaAbandon && fresh.kind === 'topup') {
        await enqueueEvent(tx, {
          type: 'topup.abandoned_indeterminate',
          aggregateId: saga.id,
          payload: {
            sagaId: saga.id,
            userId: fresh.initiatorId,
            amountCents: Number(fresh.amountCents),
            railIdempotencyKey: fresh.railIdempotencyKey,
          },
        });
      }
    },
    { isolation: 'serializable' },
  );
}

async function runCompensateReverse(saga: MoneySaga, attempt: number): Promise<void> {
  await withTransaction(
    async (tx) => {
      const fresh = await lockSaga(tx, saga.id);
      if (fresh.status !== 'compensating') {
        await finishStep(tx, saga.id, 'compensate_reverse', attempt, 'failed', 'stale_status');
        return;
      }

      // Pre-settlement (T9/C9): the released mirrors ARE the marker; nothing settled moved.
      const releasedPending = await releasePendingRef(tx, fresh.refId);
      let reversalRefId: string | null = null;
      let overdrawnShortfall = 0;

      if (!releasedPending) {
        // Post-settlement (T10/C10): real reversing legs, reverses_ref_id stamped.
        reversalRefId = newId('ref');
        if (fresh.kind === 'topup') {
          // R3: the wallet never goes negative — the clawback splits any shortfall to
          // suspense (a receivable), and 10 collects (plan §1's §9-wins delta).
          const { rows } = await tx.query<{ balance_cents: string; pending_cents: string }>(
            `SELECT balance_cents::text AS balance_cents, pending_cents::text AS pending_cents
               FROM accounts WHERE id = $1 FOR UPDATE`,
            [fresh.destinationAccountId],
          );
          const balance = BigInt(rows[0]?.balance_cents ?? '0');
          const pending = BigInt(rows[0]?.pending_cents ?? '0');
          const available = balance + (pending < 0n ? pending : 0n);
          const amount = BigInt(Number(fresh.amountCents));
          const fromWallet = available >= amount ? amount : available > 0n ? available : 0n;
          const shortfall = amount - fromWallet;
          overdrawnShortfall = Number(shortfall);
          const legs = [
            ...(fromWallet > 0n
              ? [{ accountId: fresh.destinationAccountId, direction: 'debit' as const, amountCents: Number(fromWallet) as Money }]
              : []),
            ...(shortfall > 0n
              ? [{ accountId: SUSPENSE, direction: 'debit' as const, amountCents: Number(shortfall) as Money }]
              : []),
            { accountId: FUNDING_CLEARING, direction: 'credit' as const, amountCents: fresh.amountCents },
          ];
          await postEntries(tx, { refId: reversalRefId, legs, reversesRefId: fresh.refId });
        } else {
          // Cash-out return: money comes BACK — never negative, no split needed.
          await postEntries(tx, {
            refId: reversalRefId,
            legs: [
              { accountId: fresh.destinationAccountId, direction: 'debit', amountCents: fresh.amountCents },
              { accountId: fresh.sourceAccountId, direction: 'credit', amountCents: fresh.amountCents },
            ],
            reversesRefId: fresh.refId,
          });
        }
        await tx.query(`UPDATE transactions SET status = 'reversed', updated_at = now() WHERE id = $1`, [
          fresh.txnId,
        ]);
      } else {
        await tx.query(`UPDATE transactions SET status = 'failed', updated_at = now() WHERE id = $1`, [
          fresh.txnId,
        ]);
      }

      await finishStep(tx, saga.id, 'compensate_reverse', attempt, 'succeeded');
      await tx.query(
        `UPDATE money_sagas SET status = 'returned', reversal_ref_id = $2, terminal_at = now(),
                next_attempt_at = NULL, updated_at = now()
          WHERE id = $1`,
        [saga.id, reversalRefId],
      );
      await enqueueEvent(tx, {
        type: `${eventPrefix(fresh.kind)}.returned`,
        aggregateId: saga.id,
        payload: {
          sagaId: saga.id,
          txnId: fresh.txnId,
          userId: fresh.initiatorId,
          amountCents: Number(fresh.amountCents),
          returnCode: fresh.railReturnCode,
          reversalRefId,
        },
      });
      if (overdrawnShortfall > 0) {
        await enqueueEvent(tx, {
          type: 'wallet.overdrawn',
          aggregateId: fresh.initiatorId,
          payload: {
            userId: fresh.initiatorId,
            walletAccountId: fresh.destinationAccountId,
            shortfallCents: overdrawnShortfall,
            causeRefId: fresh.refId,
          },
        });
      }
    },
    { isolation: 'serializable' },
  );
}

// ── the public entry ────────────────────────────────────────────────────────────────────

export async function executeStep(
  sagaId: string,
  step: SagaStep,
  deps: ExecutorDeps,
  opts: { viaAbandon?: boolean } = {},
): Promise<StepExecution | null> {
  const { rows } = await query<SagaRow>(`SELECT * FROM money_sagas WHERE id = $1`, [sagaId]);
  const saga = rows[0] !== undefined ? mapSaga(rows[0]) : null;
  if (saga === null) throw new Error(`no saga ${sagaId}`);

  const requestHash = sha256Hex(
    JSON.stringify({ step, refId: saga.refId, amountCents: Number(saga.amountCents), fundingSourceId: saga.fundingSourceId }),
  );
  const claim = await claimAttempt(sagaId, step, saga.railIdempotencyKey, requestHash);
  if (!claim.claimed) return null; // another worker owns this attempt

  try {
    switch (step) {
      case 'submit_rail':
        await runSubmitRail(saga, claim.attempt, deps);
        break;
      case 'post_pending':
        await runPostPending(saga, claim.attempt);
        break;
      case 'probe_rail':
        await runProbe(saga, claim.attempt);
        break;
      case 'compensate_release':
        await runCompensateRelease(saga, claim.attempt, opts.viaAbandon ?? false);
        break;
      case 'compensate_reverse':
        await runCompensateReverse(saga, claim.attempt);
        break;
      case 'reserve':
      case 'settle_entries':
        throw new Error(`${step} is not worker-runnable`);
    }
  } catch (e) {
    // The attempt row must not stay `started` forever: record the failure and let the
    // poller schedule the retry (or the park) on the next tick.
    log.error({ err: e, reasonCode: step }, 'saga step failed');
    await withTransaction(async (tx) => {
      await finishStep(tx, sagaId, step, claim.attempt, 'failed', (e as { code?: string }).code ?? 'step_error');
      await tx.query(
        `UPDATE money_sagas SET next_attempt_at = now() + interval '2 seconds', updated_at = now()
          WHERE id = $1 AND terminal_at IS NULL`,
        [sagaId],
      );
    }).catch(() => undefined);
  }

  const steps = await query<{ status: StepExecution['status']; finished_at: Date | null; error_code: string | null }>(
    `SELECT status, finished_at, error_code FROM saga_step_executions
      WHERE saga_id = $1 AND step = $2 AND attempt = $3`,
    [sagaId, step, claim.attempt],
  );
  const row = steps.rows[0];
  return {
    step,
    attempt: claim.attempt,
    status: row?.status ?? 'failed',
    requestHash,
    errorCode: row?.error_code ?? null,
    finishedAt: row?.finished_at ?? null,
  };
}
