/**
 * Split 04 §6.3–§6.5 — the pump. Each tick, in ONE transaction: read the clock, take due
 * `sim_rail_events` with `FOR UPDATE SKIP LOCKED`, apply each (update `rail_operations`,
 * insert `rail_operation_events`, `enqueueEvent`), stamp `fired_at`, move the watermark.
 * Webhook delivery happens OUTSIDE that transaction, after commit — a webhook is never sent
 * for a state change that rolled back.
 */
import { createHmac } from 'node:crypto';
import { getConfig } from '@app/config';
import { log, newId, runWithContext } from '@app/core';
import { withTransaction } from '@app/db';
import type { Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { NACHA_RETURN_CODES, type NachaReturnCode } from '../types.ts';
import { railId } from '../ids.ts';
import type { RailClock } from '../clock.ts';

interface SimEvent {
  id: string;
  rail: 'bank' | 'card';
  rail_op_id: string;
  fire_at: Date;
  kind:
    | 'settle'
    | 'return'
    | 'fail'
    | 'micro_deposit_delivered'
    | 'card_capture'
    | 'card_settle'
    | 'chargeback';
  payload: Record<string, unknown>;
}

interface OpRow {
  id: string;
  rail: 'bank' | 'card';
  kind: string;
  funding_source_id: string;
  user_id: string;
  ref_id: string | null;
  amount_cents: string;
  status: string;
  trace_number: string | null;
  network_reference_id: string | null;
  effective_date: string | null;
  auth_code: string | null;
}

export interface WebhookDelivery {
  path: '/webhooks/ach-settlement' | '/webhooks/card-network';
  body: Record<string, unknown>;
}

const TERMINAL_FOR_SETTLEMENT = new Set(['returned', 'failed', 'charged_back', 'voided', 'canceled']);

async function loadOp(tx: Tx, id: string): Promise<OpRow | undefined> {
  const { rows } = await tx.query<OpRow>(
    `SELECT id, rail, kind, funding_source_id, user_id, ref_id, amount_cents::text AS amount_cents,
            status, trace_number, network_reference_id, effective_date::text AS effective_date,
            auth_code
       FROM rail_operations WHERE id = $1 FOR UPDATE`,
    [id],
  );
  return rows[0];
}

async function recordProviderEvent(
  tx: Tx,
  op: OpRow,
  eventType: string,
  occurredAt: Date,
  payload: Record<string, unknown>,
): Promise<string> {
  const providerEventId = railId('evt');
  await tx.query(
    `INSERT INTO rail_operation_events (rail_op_id, provider_event_id, event_type, occurred_at, payload)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (provider_event_id) DO NOTHING`,
    [op.id, providerEventId, eventType, occurredAt, JSON.stringify(payload)],
  );
  return providerEventId;
}

/** Applies one due event. Returns webhook deliveries to send after commit. */
async function applyEvent(tx: Tx, event: SimEvent, at: Date): Promise<WebhookDelivery[]> {
  const op = await loadOp(tx, event.rail_op_id);
  if (op === undefined) return [];
  const deliveries: WebhookDelivery[] = [];
  const occurredAt = at.toISOString();

  switch (event.kind) {
    case 'settle':
    case 'card_settle': {
      if (TERMINAL_FOR_SETTLEMENT.has(op.status)) {
        // Settle after return: rejected — terminal states win; logged and left for 11.
        log.warn({ reasonCode: op.status }, 'settlement for a terminal rail op ignored');
        return [];
      }
      await tx.query(
        `UPDATE rail_operations SET status = 'settled', settled_at = $2, updated_at = now()
          WHERE id = $1`,
        [op.id, at],
      );
      const eventId = await recordProviderEvent(tx, op, event.rail === 'bank' ? 'ach.settled' : 'card.settled', at, {
        railOpId: op.id,
        amountCents: Number(op.amount_cents),
      });
      await enqueueEvent(tx, {
        type: 'rail.operation.settled',
        aggregateId: op.id,
        payload: { railOpId: op.id, refId: op.ref_id, settlementDate: occurredAt.slice(0, 10) },
      });
      deliveries.push(
        op.rail === 'bank'
          ? {
              path: '/webhooks/ach-settlement',
              body: {
                eventId,
                eventType: 'ach.settled',
                occurredAt,
                railOpId: op.id,
                traceNumber: op.trace_number,
                amountCents: Number(op.amount_cents),
                effectiveDate: op.effective_date,
                settlementDate: occurredAt.slice(0, 10),
                returnCode: null,
                returnReason: null,
              },
            }
          : {
              path: '/webhooks/card-network',
              body: {
                eventId,
                eventType: 'card.settled',
                occurredAt,
                railOpId: op.id,
                networkReferenceId: op.network_reference_id,
                amountCents: Number(op.amount_cents),
                authCode: op.auth_code,
                declineCode: null,
                chargebackReasonCode: null,
                originalNetworkReferenceId: null,
              },
            },
      );
      return deliveries;
    }

    case 'return': {
      const code = event.payload.code as NachaReturnCode;
      const meta = NACHA_RETURN_CODES[code];
      await tx.query(
        `UPDATE rail_operations SET status = 'returned', return_code = $2,
                terminal_at = $3, updated_at = now()
          WHERE id = $1`,
        [op.id, code, at],
      );
      if (!meta.retryable) {
        // §4.2: R02/R03/R07/R10 say the account is unusable — suspend the source, same tx.
        const { rowCount } = await tx.query(
          `UPDATE funding_sources SET status = 'suspended', updated_at = now()
            WHERE id = $1 AND status NOT IN ('unlinked')`,
          [op.funding_source_id],
        );
        if ((rowCount ?? 0) > 0) {
          await enqueueEvent(tx, {
            type: 'funding_source.suspended',
            aggregateId: op.funding_source_id,
            payload: { fundingSourceId: op.funding_source_id, userId: op.user_id, reason: code },
          });
        }
      }
      const eventId = await recordProviderEvent(tx, op, 'ach.returned', at, {
        railOpId: op.id,
        returnCode: code,
        traceNumber: op.trace_number,
      });
      await enqueueEvent(tx, {
        type: 'rail.operation.returned',
        aggregateId: op.id,
        payload: { railOpId: op.id, refId: op.ref_id, returnCode: code, retryable: meta.retryable },
      });
      deliveries.push({
        path: '/webhooks/ach-settlement',
        body: {
          eventId,
          eventType: 'ach.returned',
          occurredAt,
          railOpId: op.id,
          traceNumber: op.trace_number,
          amountCents: Number(op.amount_cents),
          effectiveDate: op.effective_date,
          settlementDate: null,
          returnCode: code,
          returnReason: meta.reason,
        },
      });
      return deliveries;
    }

    case 'micro_deposit_delivered': {
      await tx.query(
        `UPDATE funding_source_verifications
            SET status = 'awaiting_amounts', deposits_delivered_at = $2
          WHERE funding_source_id = $1 AND status = 'awaiting_deposit'`,
        [op.funding_source_id, at],
      );
      await tx.query(
        `UPDATE rail_operations SET status = 'settled', settled_at = $2, updated_at = now()
          WHERE id = $1`,
        [op.id, at],
      );
      return [];
    }

    case 'chargeback': {
      if (op.status !== 'settled') {
        log.warn({ reasonCode: op.status }, 'chargeback on a non-settled op ignored');
        return [];
      }
      const reasonCode = event.payload.reasonCode as string;
      await tx.query(
        `UPDATE rail_operations SET status = 'charged_back', chargeback_reason_code = $2,
                terminal_at = $3, updated_at = now()
          WHERE id = $1`,
        [op.id, reasonCode, at],
      );
      const eventId = await recordProviderEvent(tx, op, 'card.chargeback', at, {
        railOpId: op.id,
        chargebackReasonCode: reasonCode,
        networkReferenceId: op.network_reference_id,
      });
      await enqueueEvent(tx, {
        type: 'rail.card.chargeback_received',
        aggregateId: op.id,
        payload: {
          railOpId: op.id,
          refId: op.ref_id,
          reasonCode,
          amountCents: Number((event.payload.amountCents as number | undefined) ?? op.amount_cents),
        },
      });
      deliveries.push({
        path: '/webhooks/card-network',
        body: {
          eventId,
          eventType: 'card.chargeback',
          occurredAt,
          railOpId: op.id,
          networkReferenceId: op.network_reference_id,
          amountCents: Number((event.payload.amountCents as number | undefined) ?? op.amount_cents),
          authCode: op.auth_code,
          declineCode: null,
          chargebackReasonCode: reasonCode,
          originalNetworkReferenceId: op.network_reference_id,
        },
      });
      return deliveries;
    }

    case 'card_capture':
    case 'fail':
      // fail is synchronous at submit; card_capture reserved for future scripted flows.
      return [];
  }
}

export function signRailWebhook(rawBody: string, atSeconds: number, secret: string): string {
  const hex = createHmac('sha256', secret).update(`${atSeconds}.${rawBody}`).digest('hex');
  return `t=${atSeconds},v1=${hex}`;
}

const BACKOFF_MS = [0, 100, 400, 1600, 6400] as const;

async function deliverWebhook(delivery: WebhookDelivery, at: Date): Promise<void> {
  const base = getConfig().rails.webhookBaseUrl;
  if (base === undefined) return; // 04's own suites capture via their own receiver
  const rawBody = JSON.stringify(delivery.body);
  const signature = signRailWebhook(
    rawBody,
    Math.floor(at.getTime() / 1000),
    getConfig().rails.webhookSecret,
  );
  for (const [attempt, wait] of BACKOFF_MS.entries()) {
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      const res = await fetch(`${base}${delivery.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rail-signature': signature },
        body: rawBody,
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) return;
      log.warn({ attempt, status: res.status }, 'rail webhook delivery rejected');
    } catch (err) {
      log.warn({ attempt, err }, 'rail webhook delivery failed');
    }
  }
}

/**
 * One pump tick. Returns the number of events fired. Safe to run from many processes at
 * once (`SKIP LOCKED`); the watermark only ever moves forward.
 */
export async function pumpOnce(clock: RailClock): Promise<number> {
  const at = await clock.now();
  const { fired, deliveries } = await runWithContext(
    { correlationId: newId('req'), requestId: newId('req') },
    () =>
      withTransaction(async (tx) => {
        const { rows: due } = await tx.query<SimEvent>(
          `SELECT id::text AS id, rail, rail_op_id, fire_at, kind, payload
             FROM sim_rail_events
            WHERE fired_at IS NULL AND fire_at <= $1
            ORDER BY fire_at
            FOR UPDATE SKIP LOCKED
            LIMIT 50`,
          [at],
        );
        const out: WebhookDelivery[] = [];
        for (const event of due) {
          out.push(...(await applyEvent(tx, event, event.fire_at)));
          await tx.query(
            `UPDATE sim_rail_events SET fired_at = $2, attempts = attempts + 1 WHERE id = $1`,
            [event.id, at],
          );
        }
        // Watermark: everything due up to min(now, next unfired) has fired.
        await tx.query(
          `UPDATE sim_clock SET pump_watermark = GREATEST(pump_watermark, LEAST(
             $1::timestamptz,
             coalesce((SELECT min(fire_at) FROM sim_rail_events WHERE fired_at IS NULL), $1::timestamptz)
           )), updated_at = now() WHERE id`,
          [at],
        );
        return { fired: due.length, deliveries: out };
      }),
  );
  for (const delivery of deliveries) await deliverWebhook(delivery, at);
  return fired;
}
