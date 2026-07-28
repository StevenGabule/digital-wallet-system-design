import { runWithContext } from '@app/core';
import { query, withTransaction } from '@app/db';
import { resetConfig, useTestSchema } from '@app/test-support';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DomainEvent } from '../src/index.ts';
import { enqueueEvent, eventBridgePublisher, publisherTick, setPublisher } from '../src/index.ts';

describe('at-least-once delivery', () => {
  useTestSchema();
  const delivered: DomainEvent[] = [];

  beforeAll(async () => {
    await resetConfig({ ...process.env, OUTBOX_CLAIM_TIMEOUT_MS: '100' });
    // Publishes (records the delivery) and THEN crashes before mark — the exact window
    // at-least-once exists for.
    setPublisher({
      publish: async (events) => {
        delivered.push(...events);
        throw new Error('crashed after publish, before mark');
      },
    });
  });

  afterAll(async () => {
    setPublisher(eventBridgePublisher());
    await resetConfig({ ...process.env });
  });

  it('redelivers a byte-identical event_id after the claim timeout', async () => {
    await runWithContext({ correlationId: 'cor_alo', requestId: 'req_alo' }, () =>
      withTransaction((tx) =>
        enqueueEvent(tx, { type: 'wallet.created', aggregateId: 'wal_1', payload: { a: 1 } }),
      ),
    );

    await publisherTick();
    expect(delivered).toHaveLength(1);
    const first = delivered[0];

    await new Promise((r) => setTimeout(r, 150));
    await publisherTick();
    expect(delivered).toHaveLength(2);
    const second = delivered[1];

    // The dedupe contract is event_id, stable across every redelivery.
    expect(second?.eventId).toBe(first?.eventId);
    expect(second?.eventSeq).toBe(first?.eventSeq);
    expect(second?.occurredAt).toBe(first?.occurredAt);
    expect(second?.payload).toEqual(first?.payload);

    const { rows } = await query<{ published_at: Date | null; attempts: number }>(
      'SELECT published_at, attempts FROM outbox_events',
    );
    expect(rows[0]?.published_at).toBeNull();
    expect(rows[0]?.attempts).toBe(2);
  }, 30_000);
});
