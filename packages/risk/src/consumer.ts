/**
 * Split 06 §6.8 — the async consumer. One `withTransaction` per message: dedupe INSERT
 * (`ON CONFLICT DO NOTHING` → zero rows ⇒ already handled), the `risk_scores` row when
 * worth keeping, the freeze/step-up call, and `enqueueEvent`. Redis counter maintenance
 * happens AFTER commit — a lost increment costs recall, not correctness.
 */
import { performance } from 'node:perf_hooks';
import {
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';
import { redis, sqs } from '@app/config';
import { log, newId, runWithContext } from '@app/core';
import { withTransaction } from '@app/db';
import { freezeAccount, invalidateSubjectState, requireStepUp } from './state.ts';
import type { Scorer } from './scorer.ts';

export const RISK_QUEUE = 'risk-scoring';
export const RISK_DLQ = 'risk-scoring-dlq';
export const RISK_MAX_RECEIVES = 5;

export interface RiskEventEnvelope {
  eventId: string;
  type: string;
  payload: { refId?: string; initiatorId?: string; amountCents?: number };
  occurredAt: string;
}

const CONSUMED_TYPES = new Set([
  'transfer.completed',
  'topup.completed',
  'withdrawal.completed',
  'payment.completed',
]);

export type ProcessOutcome = 'processed' | 'duplicate' | 'skipped';

/**
 * The whole per-event decision, callable directly by tests. Requires only
 * `{eventId, type, occurredAt}` + a refId; everything else is hydrated from `transactions`.
 */
export async function processRiskEvent(
  envelope: RiskEventEnvelope,
  deps: { scorer: Scorer },
): Promise<ProcessOutcome> {
  if (!CONSUMED_TYPES.has(envelope.type)) return 'skipped';
  const refId = envelope.payload.refId;
  if (refId === undefined) {
    log.warn({ reasonCode: 'missing_ref_id' }, 'risk event without refId skipped');
    return 'skipped';
  }

  const started = performance.now();
  const result = await withTransaction(async (tx) => {
    const { rowCount } = await tx.query(
      `INSERT INTO risk_processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING`,
      [envelope.eventId],
    );
    if ((rowCount ?? 0) === 0) return { outcome: 'duplicate' as const };

    const { rows } = await tx.query<{
      initiator_id: string;
      counterparty_id: string | null;
      amount_cents: string;
    }>(
      `SELECT initiator_id, counterparty_id, amount_cents::text AS amount_cents
         FROM transactions WHERE ref_id = $1`,
      [refId],
    );
    const txn = rows[0];
    if (txn === undefined) {
      log.warn({ reasonCode: 'unknown_ref_id' }, 'risk event with no transaction row');
      return { outcome: 'skipped' as const };
    }

    const scored = await deps.scorer.score({
      eventId: envelope.eventId,
      type: envelope.type,
      refId,
      userId: txn.initiator_id,
      amountCents: Number(txn.amount_cents),
      counterpartyId: txn.counterparty_id,
      occurredAt: new Date(envelope.occurredAt),
    });

    let applied = false;
    if (scored.recommended === 'freeze') {
      const { changed } = await freezeAccount(tx, {
        userId: txn.initiator_id,
        source: 'async_scorer',
        actor: 'system:risk-scorer',
        reasonCode: scored.signals[0] ?? 'high_score',
        detail: { score: scored.score, signals: scored.signals },
      });
      applied = changed;
    } else if (scored.recommended === 'step_up') {
      const { changed } = await requireStepUp(tx, {
        userId: txn.initiator_id,
        source: 'async_scorer',
        actor: 'system:risk-scorer',
        reasonCode: scored.signals[0] ?? 'elevated_score',
        score: scored.score,
        signals: scored.signals,
      });
      applied = changed;
    }

    // Stored when recommended ≠ none or the score clears the flag floor (§3).
    if (scored.recommended !== 'none' || scored.score >= 50) {
      await tx.query(
        `INSERT INTO risk_scores (event_id, user_id, ref_id, score, signals, recommended, applied, scorer)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (event_id) DO NOTHING`,
        [
          envelope.eventId,
          txn.initiator_id,
          refId,
          scored.score,
          scored.signals,
          scored.recommended,
          applied,
          deps.scorer.name,
        ],
      );
    }
    await tx.query(
      `UPDATE risk_subject_state SET last_score = $2, updated_at = now() WHERE user_id = $1`,
      [txn.initiator_id, scored.score],
    );
    return {
      outcome: 'processed' as const,
      userId: txn.initiator_id,
      amountCents: Number(txn.amount_cents),
      changedState: applied,
    };
  });

  if (result.outcome === 'processed') {
    // After commit: cache invalidation + risk:sum maintenance (settled money moved).
    if (result.changedState) await invalidateSubjectState(result.userId);
    try {
      const r = redis();
      if (!r.isOpen) await r.connect();
      const hour = Math.floor(Date.now() / 3_600_000);
      const key = `risk:sum:${result.userId}:${hour}`;
      await r.incrBy(key, result.amountCents);
      await r.expire(key, 90_000);
    } catch {
      // Recall, not correctness.
    }
    log.info(
      { latencyMs: Math.round(performance.now() - started) },
      'risk event scored',
    );
  }
  return result.outcome;
}

/** The SQS runner used by services/risk-scorer. Returns after one receive round. */
export async function consumeOnce(deps: { scorer: Scorer }): Promise<number> {
  const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: RISK_QUEUE }));
  if (QueueUrl === undefined) throw new Error(`queue ${RISK_QUEUE} does not exist`);
  const out = await sqs().send(
    new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1 }),
  );
  let handled = 0;
  for (const message of out.Messages ?? []) {
    if (message.Body === undefined) continue;
    // The EventBridge → SQS target wraps our detail; SendMessage tests post the detail raw.
    try {
      const parsed = JSON.parse(message.Body) as { detail?: RiskEventEnvelope } & RiskEventEnvelope;
      const envelope = parsed.detail ?? parsed;
      await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
        processRiskEvent(envelope, deps),
      );
    } catch (err) {
      // Poison message: leave it UNDELETED so the visibility timeout redelivers and the
      // redrive policy moves it to the DLQ after RISK_MAX_RECEIVES (§6.8). Never dropped.
      log.error({ err }, 'risk event processing failed; message left for redelivery');
      continue;
    }
    await sqs().send(
      new DeleteMessageCommand({ QueueUrl, ReceiptHandle: message.ReceiptHandle }),
    );
    handled += 1;
  }
  return handled;
}
