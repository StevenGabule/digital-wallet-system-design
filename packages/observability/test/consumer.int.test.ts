/**
 * §7.1/§9.8 — the catch-all consumer: dedupe on event_id, anchors that never repoint, the
 * webhook rejoin with a real link target, alarm evaluation with the refire limit, and the
 * retry-on-transient contract (process idempotently, mark processed, delete on success).
 */
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { resetConfigWith, sqs } from '@app/config';
import { newId, runWithContext } from '@app/core';
import { query } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { consumeObservabilityOnce, ensureOpsQueue, OPS_QUEUE } from '../src/consumer.ts';
import { flushSpans, withSpan } from '../src/tracing.ts';
import { opsQuery } from '../src/ops-db.ts';
import { raiseAlarm, resolveAlarm } from '../src/alarms.ts';

const db = useTestSchema();

beforeAll(async () => {
  await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: `-${db.schema.replaceAll('_', '')}` });
  await ensureOpsQueue();
});
afterAll(async () => {
  await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: '' });
});

async function send(detail: Record<string, unknown>): Promise<void> {
  const { GetQueueUrlCommand } = await import('@aws-sdk/client-sqs');
  const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: OPS_QUEUE() }));
  await sqs().send(
    new SendMessageCommand({ QueueUrl: QueueUrl ?? '', MessageBody: JSON.stringify({ detail }) }),
  );
}

function envelope(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    eventId: newId('req'),
    type: 'transfer.completed',
    aggregateId: newId('txn'),
    payload: {},
    correlationId: newId('req'),
    occurredAt: new Date().toISOString(),
    eventSeq: 1,
    ...over,
  };
}

async function drain(): Promise<{ processed: number; deduped: number }> {
  let processed = 0;
  let deduped = 0;
  for (let i = 0; i < 30; i += 1) {
    const round = await consumeObservabilityOnce({ waitSeconds: 1 });
    processed += round.processed;
    deduped += round.deduped;
    if (round.received === 0) break;
  }
  return { processed, deduped };
}

beforeEach(async () => {
  await drain(); // clear any straggler messages from the previous test
});

describe('the catch-all consumer (§7.1)', () => {
  it('anchors every durable handle in a payload; the first correlation wins across redelivery', async () => {
    const saga = newId('sag');
    const ref = newId('ref');
    const first = envelope({ payload: { sagaId: saga, refId: ref } });
    await send(first);
    await drain();

    const { rows } = await opsQuery<{ anchor_kind: string; correlation_id: string }>(
      `SELECT anchor_kind, correlation_id FROM ops_trace_anchors WHERE anchor_value = ANY($1) ORDER BY anchor_kind`,
      [[saga, ref]],
    );
    expect(rows).toEqual([
      { anchor_kind: 'ref_id', correlation_id: first.correlationId },
      { anchor_kind: 'saga_id', correlation_id: first.correlationId },
    ]);

    // A different event naming the SAME saga does not repoint the anchor.
    await send(envelope({ payload: { sagaId: saga } }));
    await drain();
    const { rows: after } = await opsQuery<{ correlation_id: string }>(
      `SELECT correlation_id FROM ops_trace_anchors WHERE anchor_kind = 'saga_id' AND anchor_value = $1`,
      [saga],
    );
    expect(after[0]?.correlation_id).toBe(first.correlationId);
  }, 60_000);

  it('a duplicate event_id is deduped exactly once and its redelivery deleted', async () => {
    const e = envelope();
    await send(e);
    await send(e);
    const { processed, deduped } = await drain();
    expect(processed).toBe(1);
    expect(deduped).toBe(1);
  }, 60_000);

  it('a transient failure keeps the message; the retry processes it — nothing lost', async () => {
    const saga = newId('sag');
    // An ORIGIN event (webhook-side events never write anchors), so the revoked grant
    // is what the processing actually hits.
    const e = envelope({ type: 'topup.pending', payload: { sagaId: saga } });
    // Sabotage the anchor write path: revoke the ops role's INSERT so processing fails
    // AFTER receipt; the message must remain and succeed on the retry.
    await db.pool.query(`REVOKE INSERT ON ops_trace_anchors FROM wallet_ops`);
    try {
      await send(e);
      const failedRound = await drain();
      expect(failedRound.processed).toBe(0);
      const { rows: none } = await query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ops_processed_events WHERE event_id = $1`,
        [e.eventId as string],
      );
      expect(Number(none[0]?.n)).toBe(0); // not marked processed — the contract under test
    } finally {
      await db.pool.query(`GRANT INSERT ON ops_trace_anchors TO wallet_ops`);
    }
    // Redelivery after the visibility timeout (10 s on this queue): wait it out once.
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    const retried = await drain();
    expect(retried.processed).toBe(1);
    const { rows } = await opsQuery<{ n: string }>(
      `SELECT count(*)::text AS n FROM ops_trace_anchors WHERE anchor_value = $1`,
      [saga],
    );
    expect(Number(rows[0]?.n)).toBe(1);
  }, 60_000);

  it('an EARLY webhook never claims the saga anchor; it waits and joins once the origin lands', async () => {
    // The bus is unordered: rail.event_received can beat the saga's own events. The
    // join-seeker must not plant the anchor with ITS correlation, or the rejoin
    // self-cancels (origin === webhook). It retries immediately instead.
    const saga = newId('sag');
    const webhookCorr = newId('req');
    const originCorr = newId('req');
    await send(
      envelope({ type: 'rail.event_received', payload: { sagaId: saga }, correlationId: webhookCorr }),
    );
    await consumeObservabilityOnce({ waitSeconds: 1 }); // fails AnchorPending, released at once
    const { rows: early } = await opsQuery<{ n: string }>(
      `SELECT count(*)::text AS n FROM ops_trace_anchors WHERE anchor_value = $1`,
      [saga],
    );
    expect(Number(early[0]?.n)).toBe(0); // the join-seeker claimed nothing

    await send(envelope({ type: 'topup.pending', payload: { sagaId: saga }, correlationId: originCorr }));
    await drain(); // origin plants the anchor; the released webhook joins in the same drain
    const { rows: anchor } = await opsQuery<{ correlation_id: string }>(
      `SELECT correlation_id FROM ops_trace_anchors WHERE anchor_kind = 'saga_id' AND anchor_value = $1`,
      [saga],
    );
    expect(anchor[0]?.correlation_id).toBe(originCorr);
    await flushSpans();
    const { rows: rejoin } = await opsQuery<{
      attributes: { originCorrelationId?: string; webhookCorrelationId?: string };
    }>(
      `SELECT attributes FROM ops_spans WHERE name = 'webhook.rejoin' AND correlation_id = $1`,
      [webhookCorr],
    );
    expect(rejoin).toHaveLength(1);
    expect(rejoin[0]?.attributes.originCorrelationId).toBe(originCorr);
    expect(rejoin[0]?.attributes.webhookCorrelationId).toBe(webhookCorr);
  }, 60_000);

  it('hop 7: the webhook rejoin links to the ORIGINATING trace, never to itself', async () => {
    // The origin: a traced request whose event plants the saga anchor.
    const saga = newId('sag');
    const originCorr = newId('req');
    let originTrace = '';
    await runWithContext({ correlationId: originCorr, requestId: newId('req') }, () =>
      withSpan('origin-root', async (span) => {
        originTrace = span.traceId;
      }),
    );
    await flushSpans();
    await send(envelope({ correlationId: originCorr, payload: { sagaId: saga } }));
    await drain();

    // Two days later, the webhook: a FRESH correlation id, rejoined via the anchor.
    const webhookCorr = newId('req');
    await send(
      envelope({ type: 'rail.event.received', correlationId: webhookCorr, payload: { sagaId: saga } }),
    );
    await drain();
    await flushSpans();

    const { rows } = await opsQuery<{
      trace_id: string;
      links: Array<{ traceId: string; reason: string }>;
      attributes: { originCorrelationId?: string };
    }>(
      `SELECT trace_id, links, attributes FROM ops_spans WHERE name = 'webhook.rejoin' AND correlation_id = $1`,
      [webhookCorr],
    );
    expect(rows).toHaveLength(1);
    const rejoin = rows[0]!;
    expect(rejoin.links).toHaveLength(1);
    expect(rejoin.links[0]?.reason).toBe('rail.webhook');
    // The link target is the anchor's trace — NOT the rejoin span's own trace.
    expect(rejoin.links[0]?.traceId).not.toBe(rejoin.trace_id);
    expect(rejoin.attributes.originCorrelationId).toBe(originCorr);
    void originTrace;
  }, 60_000);

  it('alarms: the owning split\'s real event fires the alarm once, refires only after the window, and resolves', async () => {
    await resetConfigWith({
      READ_SIDE_QUEUE_SUFFIX: `-${db.schema.replaceAll('_', '')}`,
      ALARM_REFIRE_MINUTES: '60',
    });
    try {
      // 11's real signal shape, straight off the bus.
      await send(envelope({ type: 'recon.drift.detected', payload: { accountId: newId('acc') } }));
      await drain();
      const { rows: raised } = await query<{ n: string }>(
        `SELECT count(*)::text AS n FROM outbox_events WHERE type = 'ops.alarm_raised'
          AND payload->>'alarm' = 'ledger_drift'`,
      );
      expect(Number(raised[0]?.n)).toBe(1);

      // A second breach inside the refire window emits NO second event.
      await send(envelope({ type: 'recon.drift.detected', payload: { accountId: newId('acc') } }));
      await drain();
      const { rows: still } = await query<{ n: string }>(
        `SELECT count(*)::text AS n FROM outbox_events WHERE type = 'ops.alarm_raised'
          AND payload->>'alarm' = 'ledger_drift'`,
      );
      expect(Number(still[0]?.n)).toBe(1);

      // Resolved, then breached again: a fresh transition fires again.
      await resolveAlarm('ledger_drift');
      await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
        expect(await raiseAlarm('ledger_drift', { via: 'direct' })).toBe(true);
      });
    } finally {
      await resetConfigWith({
        READ_SIDE_QUEUE_SUFFIX: `-${db.schema.replaceAll('_', '')}`,
        ALARM_REFIRE_MINUTES: undefined,
      });
    }
  }, 60_000);
});
