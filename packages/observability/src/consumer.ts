/**
 * Split 13 §7.1 — the catch-all consumer: ONE EventBridge rule with `source = 'wallet'` and
 * no detail-type filter, so a new event type is automatically observable. Three purposes,
 * nothing else: trace anchoring, webhook rejoin, alarm evaluation. 13 writes to no other
 * split's tables and is on no money path.
 */
import {
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';
import { PutRuleCommand, PutTargetsCommand } from '@aws-sdk/client-eventbridge';
import { eventBridge, getConfig, sqs } from '@app/config';
import { log } from '@app/core';
import type { DomainEvent } from '@app/outbox';
import { raiseAlarm } from './alarms.ts';
import { opsQuery } from './ops-db.ts';
import { currentTraceId, withEventContext, withSpan, ZERO_TRACE } from './tracing.ts';

const suffix = (): string => getConfig().readSide.queueSuffix;
export const OPS_QUEUE = (): string => `ops-observability${suffix()}`;
const OPS_DLQ = (): string => `ops-observability-dlq${suffix()}`;

export async function ensureOpsQueue(): Promise<void> {
  const dlq = await sqs().send(new CreateQueueCommand({ QueueName: OPS_DLQ() }));
  const dlqAttrs = await sqs().send(
    new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl ?? '', AttributeNames: ['QueueArn'] }),
  );
  const main = await sqs().send(
    new CreateQueueCommand({
      QueueName: OPS_QUEUE(),
      Attributes: {
        VisibilityTimeout: '10',
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: dlqAttrs.Attributes?.QueueArn,
          maxReceiveCount: 5,
        }),
      },
    }),
  );
  const mainAttrs = await sqs().send(
    new GetQueueAttributesCommand({ QueueUrl: main.QueueUrl ?? '', AttributeNames: ['QueueArn'] }),
  );
  const busName = getConfig().outbox.busName;
  await eventBridge().send(
    new PutRuleCommand({
      Name: `ops-observability-rule${suffix()}`,
      EventBusName: busName,
      // No detail-type filter, deliberately: the anchor table and the correlation index
      // must cover events nobody has written yet.
      EventPattern: JSON.stringify({ source: ['wallet'] }),
      State: 'ENABLED',
    }),
  );
  await eventBridge().send(
    new PutTargetsCommand({
      Rule: `ops-observability-rule${suffix()}`,
      EventBusName: busName,
      Targets: [{ Id: 'ops-observability-queue', Arn: mainAttrs.Attributes?.QueueArn ?? '' }],
    }),
  );
  log.info({}, 'ops catch-all queue + rule ensured');
}

/** payload key → anchor kind (§7.1). The first correlation to claim a handle wins. */
const ANCHOR_KEYS: readonly { key: string; kind: string }[] = [
  { key: 'sagaId', kind: 'saga_id' },
  { key: 'refId', kind: 'ref_id' },
  { key: 'railOpId', kind: 'rail_op_id' },
  { key: 'transactionId', kind: 'txn_id' },
  { key: 'txnId', kind: 'txn_id' },
  { key: 'transferId', kind: 'txn_id' },
  { key: 'disputeId', kind: 'dispute_id' },
  { key: 'networkCaseId', kind: 'network_case_id' },
];

/** event type → alarm evaluation (§6.5's event-driven rows). */
const EVENT_ALARMS: Record<string, string> = {
  'recon.drift.detected': 'ledger_drift',
  'recon.break.opened': 'recon_break_opened',
  'recon.break.aged': 'recon_break_opened',
  'saga.needs_operator': 'saga_stuck',
  'topup.abandoned_indeterminate': 'saga_abandoned',
  'ops.audit_chain_broken': 'audit_chain_broken',
};

const WEBHOOK_SIDE_EVENTS = new Set(['rail.event.received', 'rail.event_received']);

/** An ordering transient, not a failure: the anchor's own event is still in the queue. */
class AnchorPending extends Error {
  constructor(sagaId: string) {
    super(`rejoin anchor for ${sagaId} not yet planted; redelivering`);
  }
}

async function anchor(event: DomainEvent): Promise<void> {
  // The webhook-side event is the JOIN-SEEKER, not the origin: letting it claim the saga
  // anchor would bind the handle to the webhook's fresh correlation and break the rejoin.
  if (WEBHOOK_SIDE_EVENTS.has(event.type)) return;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  for (const { key, kind } of ANCHOR_KEYS) {
    const value = payload[key];
    if (typeof value !== 'string' || value === '') continue;
    // ON CONFLICT DO NOTHING: the first correlation id to claim a handle is the
    // originating one, and a redelivery must not repoint it.
    await opsQuery(
      `INSERT INTO ops_trace_anchors (anchor_kind, anchor_value, correlation_id, trace_id)
       VALUES ($1, $2, $3, $4) ON CONFLICT (anchor_kind, anchor_value) DO NOTHING`,
      [kind, value, event.correlationId, currentTraceId() === ZERO_TRACE ? ZERO_TRACE : currentTraceId()],
    );
  }
}

/** §6.1 hop 7 — the webhook's fresh trace is joined to the originating one, from 13's side
 *  only, via the anchor the original request's events planted. */
async function rejoinWebhook(event: DomainEvent): Promise<void> {
  // 05 ships the underscore form; the spec wrote the dotted one. Accept both — §11 Q9's
  // event-name drift, observed rather than fixed here.
  if (event.type !== 'rail.event.received' && event.type !== 'rail.event_received') return;
  const payload = event.payload as { sagaId?: string };
  if (typeof payload.sagaId !== 'string') return;
  const { resolveAnchor } = await import('./tracing.ts');
  const origin = await resolveAnchor('saga_id', payload.sagaId);
  if (origin === undefined) {
    // The originating chain's events have not been consumed yet (bus delivery is
    // unordered). The saga exists, so its anchor is coming: redeliver and join then.
    throw new AnchorPending(payload.sagaId);
  }
  if (origin.correlationId === event.correlationId) return;
  await withSpan('webhook.rejoin', async (span) => {
    // The link targets the ORIGINATING trace the anchor recorded — never this span's own.
    span.addLink({ traceId: origin.traceId, reason: 'rail.webhook' });
    span.setAttribute('webhookCorrelationId', event.correlationId);
    span.setAttribute('originCorrelationId', origin.correlationId);
  });
}

async function evaluateAlarm(event: DomainEvent): Promise<void> {
  const name = EVENT_ALARMS[event.type];
  if (name !== undefined) {
    await raiseAlarm(name, { eventType: event.type, aggregateId: event.aggregateId });
  }
  if (event.type === 'ops.mode_changed') {
    const payload = event.payload as { toMode?: string };
    if (payload.toMode !== 'full') {
      await raiseAlarm('mode_degraded', { toMode: payload.toMode ?? 'unknown' });
    }
  }
}

interface EnvelopeDetail {
  eventId: string;
  type: string;
  aggregateId: string;
  payload: unknown;
  correlationId: string;
  occurredAt: string;
  eventSeq: number;
}

/** One consumer round, callable directly by tests. */
export async function consumeObservabilityOnce(
  opts: { waitSeconds?: number } = {},
): Promise<{ received: number; processed: number; deduped: number }> {
  const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: OPS_QUEUE() }));
  if (QueueUrl === undefined) throw new Error('ops queue missing');
  const out = await sqs().send(
    new ReceiveMessageCommand({
      QueueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: opts.waitSeconds ?? 0,
    }),
  );
  const messages = out.Messages ?? [];
  let processed = 0;
  let deduped = 0;
  for (const m of messages) {
    if (m.Body === undefined || m.ReceiptHandle === undefined) continue;
    let detail: EnvelopeDetail | undefined;
    try {
      const parsed = JSON.parse(m.Body) as { detail?: EnvelopeDetail } & EnvelopeDetail;
      detail = parsed.detail ?? parsed;
    } catch {
      log.error({ body: m.Body.slice(0, 200) }, 'ops consumer: unparseable envelope; deleting');
    }
    if (detail?.eventId === undefined) {
      // Unparseable is poison with no identity to dedupe on: delete explicitly, loudly.
      await sqs().send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: m.ReceiptHandle }));
      continue;
    }
    const seen = await opsQuery<{ n: string }>(
      `SELECT count(*)::text AS n FROM ops_processed_events WHERE event_id = $1`,
      [detail.eventId],
    );
    if (Number(seen.rows[0]?.n ?? 0) > 0) {
      deduped += 1;
      await sqs().send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: m.ReceiptHandle }));
      continue;
    }
    const event: DomainEvent = {
      eventId: detail.eventId,
      type: detail.type,
      aggregateId: detail.aggregateId,
      payload: detail.payload,
      correlationId: detail.correlationId,
      occurredAt: detail.occurredAt,
      eventSeq: detail.eventSeq,
    };
    try {
      // Process FIRST — every step is idempotent (anchors ON CONFLICT DO NOTHING, alarms
      // refire-guarded) — then mark processed, then delete. A transient failure keeps the
      // message for redelivery (then the DLQ), never silently losing an anchor or alarm.
      await withEventContext(event, async () => {
        await anchor(event);
        await rejoinWebhook(event);
        await evaluateAlarm(event);
      });
      await opsQuery(
        `INSERT INTO ops_processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING`,
        [detail.eventId],
      );
      processed += 1;
      await sqs().send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: m.ReceiptHandle }));
    } catch (err) {
      // §8 #14: late anchors and alarms, never a blocked money path — the message stays.
      log.error({ err, eventId: detail.eventId }, 'ops consumer failed on event; will redeliver');
      if (err instanceof AnchorPending) {
        // The anchor arrives within this very drain: waiting out the visibility timeout
        // would just delay the join. Real failures keep their backoff (and the DLQ).
        await sqs().send(
          new ChangeMessageVisibilityCommand({ QueueUrl, ReceiptHandle: m.ReceiptHandle, VisibilityTimeout: 0 }),
        );
      }
    }
  }
  return { received: messages.length, processed, deduped };
}
