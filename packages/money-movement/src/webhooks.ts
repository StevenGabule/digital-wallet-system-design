/**
 * §6.6/§6.7 — receive (verify raw bytes BEFORE any parse/lookup/ledger touch, durably
 * record allow-listed fields, never the body) and apply (rank lattice, park, ignore).
 */
import { createHash } from 'node:crypto';
import { getConfig } from '@app/config';
import { AppError, currentContext, enterWithContext, log } from '@app/core';
import { query, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { containsLuhnValidPan, verifyRailSignature, SystemRailClock, type RailClock } from '@app/rails';
import { runSettleEntries } from './executor.ts';
import { lockSaga, mapSaga, type SagaRow } from './repo.ts';
import { OUTCOME_RANK, TERMINAL_STATUSES } from './types.ts';

export interface RawWebhook {
  provider: 'ach' | 'card';
  rawBody: Buffer;
  signatureHeader: string;
  receivedAt: Date;
}

export type WebhookReceipt =
  | { outcome: 'accepted'; eventId: string }
  | { outcome: 'duplicate'; eventId: string }
  | { outcome: 'in_flight'; eventId: string }
  | { outcome: 'parked'; eventId: string; reason: string };

const MAX_BODY_BYTES = 64 * 1024;

/** 04's shipped vocabulary, normalized to §6.6's (card.chargeback → …opened). */
function normalizeType(raw: string): string {
  return raw === 'card.chargeback' ? 'card.chargeback.opened' : raw;
}

export async function receiveWebhook(
  w: RawWebhook,
  clock: RailClock = SystemRailClock,
): Promise<WebhookReceipt> {
  if (w.rawBody.length > MAX_BODY_BYTES) {
    throw new AppError({ code: 'payload_too_large', httpStatus: 413, message: 'body exceeds 64 KiB' });
  }
  // ← NO LEDGER TOUCH ABOVE THIS LINE. The signature is the authentication, verified over
  //   the RAW bytes: a JSON round-trip's HMAC is a different HMAC.
  const verdict = await verifyRailSignature(
    w.rawBody,
    w.signatureHeader,
    getConfig().rails.webhookSecret,
    clock,
  );
  if (!verdict.ok) {
    const code = verdict.reason === 'stale' ? 'signature_timestamp_skew' : verdict.reason === 'malformed' ? 'malformed_header' : 'invalid_signature';
    log.warn({ reasonCode: code }, 'webhook rejected before parse');
    throw new AppError({ code, httpStatus: 401, message: 'signature verification failed' });
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(w.rawBody.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new AppError({ code: 'malformed_payload', httpStatus: 400, message: 'unparseable body' });
  }
  const eventId = String(parsed.eventId ?? '');
  const rawType = String(parsed.eventType ?? parsed.type ?? '');
  const reference = String(parsed.railOpId ?? parsed.reference ?? '');
  if (eventId === '' || rawType === '' || reference === '') {
    throw new AppError({ code: 'malformed_payload', httpStatus: 400, message: 'missing eventId/type/reference' });
  }
  // §6.7's scan — with 04's roe_no_pan exclusions: trace and network-reference fields are
  // legitimately 13–19 digits and pass Luhn one time in ten.
  const scanCopy: Record<string, unknown> = { ...parsed };
  for (const key of ['traceNumber', 'originalTraceNumber', 'networkReferenceId', 'originalNetworkReferenceId']) {
    delete scanCopy[key];
  }
  if (containsLuhnValidPan(JSON.stringify(scanCopy))) {
    // A card network should never send one; an incident, not a payload to store.
    log.error({ reasonCode: 'pan_shaped_content' }, 'PAN-shaped webhook rejected');
    throw new AppError({ code: 'pan_shaped_content', httpStatus: 422, message: 'rejected' });
  }

  const type = normalizeType(rawType);
  const rank = OUTCOME_RANK[type] ?? 0;
  const bodySha = createHash('sha256').update(w.rawBody).digest('hex');

  return withTransaction(async (tx) => {
    const inserted = await tx.query<{ saga_id: string | null }>(
      `INSERT INTO webhook_events
         (provider, provider_event_id, status, event_type, rail_reference, saga_id,
          outcome_rank, body_sha256, signature_header, return_code, amount_cents, provider_sent_at)
       SELECT $1::webhook_provider, $2, 'processing'::webhook_event_status, $3, $4, s.id,
              $5::smallint, $6, $7, $8, $9::bigint, $10::timestamptz
         FROM (SELECT $4::text AS ref) r
         LEFT JOIN money_sagas s ON s.rail = CASE WHEN $1 = 'ach' THEN 'bank'::saga_rail ELSE 'card'::saga_rail END
                                AND s.rail_reference = r.ref
       ON CONFLICT (provider, provider_event_id) DO NOTHING
       RETURNING saga_id`,
      [
        w.provider,
        eventId,
        type,
        reference,
        rank,
        bodySha,
        w.signatureHeader,
        parsed.returnCode ?? parsed.chargebackReasonCode ?? parsed.declineCode ?? null,
        parsed.amountCents ?? null,
        parsed.occurredAt !== undefined ? new Date(String(parsed.occurredAt)) : null,
      ],
    );
    if ((inserted.rowCount ?? 0) === 0) {
      const { rows } = await tx.query<{ status: string }>(
        `SELECT status FROM webhook_events WHERE provider = $1 AND provider_event_id = $2`,
        [w.provider, eventId],
      );
      if (rows[0]?.status === 'processing') {
        throw new AppError({
          code: 'event_still_processing',
          httpStatus: 409,
          message: 'the first copy is still being applied',
        });
      }
      return { outcome: 'duplicate' as const, eventId };
    }
    await enqueueEvent(tx, {
      type: 'rail.event_received',
      aggregateId: eventId,
      // sagaId: the §7 shape 13's hop-7 rejoin keys on — resolved by the INSERT above.
      payload: {
        provider: w.provider,
        providerEventId: eventId,
        eventType: type,
        sagaId: inserted.rows[0]?.saga_id ?? null,
      },
    });
    return { outcome: 'accepted' as const, eventId };
  });
}

/** §6.6's apply — idempotent; the rank lattice makes replay-in-any-order converge. */
export async function applyWebhookEvent(
  provider: 'ach' | 'card',
  providerEventId: string,
): Promise<void> {
  await withTransaction(
    async (tx) => {
      const { rows } = await tx.query<{
        status: string;
        event_type: string;
        saga_id: string | null;
        outcome_rank: number;
        return_code: string | null;
        amount_cents: string | null;
      }>(
        `SELECT status, event_type, saga_id, outcome_rank, return_code, amount_cents::text AS amount_cents
           FROM webhook_events
          WHERE provider = $1 AND provider_event_id = $2
          FOR UPDATE`,
        [provider, providerEventId],
      );
      const event = rows[0];
      if (event === undefined || event.status !== 'processing') return; // exactly-once effect

      const mark = (status: string, ignoreReason?: string) =>
        tx.query(
          `UPDATE webhook_events
              SET status = $3::webhook_event_status, ignore_reason = $4,
                  applied_at = CASE WHEN $3::text = 'applied' THEN now() ELSE applied_at END,
                  attempt_count = attempt_count + 1
            WHERE provider = $1 AND provider_event_id = $2`,
          [provider, providerEventId, status, ignoreReason ?? null],
        );

      if (event.saga_id === null) {
        await mark('parked', 'unknown_reference'); // 11's break queue reads parked rows
        return;
      }
      const saga = await lockSaga(tx, event.saga_id);
      // §6.1 (13's conformance fix): everything this apply writes — postings, events,
      // audit rows — belongs to the saga's one causal chain. The GUCs were set at BEGIN
      // from the drain loop's minted id; re-issue them for this transaction.
      const ctx = currentContext();
      if (saga.correlationId !== null && ctx !== undefined) {
        enterWithContext({ ...ctx, correlationId: saga.correlationId });
        await tx.query(`SELECT set_config('wallet.correlation_id', $1, true)`, [saga.correlationId]);
      }

      // T11 — a chargeback on a settled saga is recorded and RELAYED, never applied to the
      // ledger here; 10 owns what happens next.
      if (event.event_type === 'card.chargeback.opened') {
        await mark('applied');
        await enqueueEvent(tx, {
          type: 'card.chargeback.opened',
          aggregateId: saga.id,
          payload: {
            sagaId: saga.id,
            txnId: saga.txnId,
            refId: saga.refId,
            userId: saga.initiatorId,
            amountCents: Number(event.amount_cents ?? saga.amountCents),
            reasonCode: event.return_code,
            // Split 10 (its plan D3): the relay carries the case identity — the sim mints
            // no case ids, so the provider event id doubles as one.
            providerEventId,
            networkCaseId: providerEventId,
          },
        });
        return;
      }

      if (TERMINAL_STATUSES.includes(saga.status) && saga.status !== 'settled') {
        await mark('parked', 'saga_terminal'); // §6.6: park, post nothing, break
        return;
      }
      if (event.outcome_rank <= saga.railOutcomeRank) {
        await mark('ignored', 'stale_rank');
        if (event.outcome_rank < saga.railOutcomeRank) {
          // A settled after a returned is a rail contradicting itself: flagged, not silent.
          log.warn({ reasonCode: 'rail_contradiction' }, 'stale-rank webhook flagged');
        }
        return;
      }

      switch (event.event_type) {
        case 'ach.settled':
        case 'card.settled': {
          if (saga.status === 'settled') {
            await mark('ignored', 'stale_rank');
            return;
          }
          if (saga.status !== 'pending_settlement') {
            // Settlement raced ahead of post_pending: stay `processing` — the drain retries
            // every tick until the poller catches the saga up. Parking would strand it.
            return;
          }
          await runSettleEntries(tx, saga);
          await tx.query(`UPDATE money_sagas SET rail_outcome_rank = $2 WHERE id = $1`, [
            saga.id,
            event.outcome_rank,
          ]);
          await mark('applied');
          return;
        }
        case 'ach.returned': {
          // A late return re-opens a TERMINAL settled saga (T10): terminal_at must clear or
          // the terminal-stamped CHECK fires.
          await tx.query(
            `UPDATE money_sagas SET status = 'compensating', rail_return_code = $2,
                    rail_outcome_rank = $3, next_attempt_at = now(), terminal_at = NULL,
                    updated_at = now()
              WHERE id = $1`,
            [saga.id, event.return_code, event.outcome_rank],
          );
          await mark('applied');
          return;
        }
        default:
          await mark('ignored', 'unhandled_type');
      }
    },
    { isolation: 'serializable' },
  );
}
