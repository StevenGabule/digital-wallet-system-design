import { runWithContext } from '@app/core';
import { query, withTransaction } from '@app/db';
import { capturingPublisher, useTestSchema } from '@app/test-support';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enqueueEvent, eventBridgePublisher, publisherTick, setPublisher } from '../src/index.ts';

const TOTAL = 200;

describe('concurrent publisherTick calls', () => {
  useTestSchema();
  const cap = capturingPublisher();

  beforeAll(async () => {
    setPublisher(cap.publisher);
    await runWithContext({ correlationId: 'cor_conc', requestId: 'req_conc' }, () =>
      withTransaction(async (tx) => {
        for (let i = 0; i < TOTAL; i += 1) {
          await enqueueEvent(tx, {
            type: 'wallet.created',
            aggregateId: `wal_${i}`,
            payload: { i },
          });
        }
      }),
    );
  });

  afterAll(() => {
    setPublisher(eventBridgePublisher());
  });

  it('never claims one event twice in a round, and together publishes all 200', async () => {
    // What this proves is the SAFETY property: N publishers with no coordination never
    // claim one event twice, and together cover the whole backlog. Note it does NOT
    // distinguish SKIP LOCKED from a plain FOR UPDATE — without SKIP LOCKED the ticks would
    // simply serialize on the row locks and still produce disjoint sets. SKIP LOCKED buys
    // latency, not correctness, in this design.
    const results = await Promise.all([publisherTick(), publisherTick(), publisherTick()]);
    const claimedTotal = results.reduce((n, r) => n + r.claimed, 0);

    const ids = cap.events.map((e) => e.eventId);
    expect(new Set(ids).size).toBe(ids.length); // no event_id claimed by two ticks
    expect(claimedTotal).toBe(ids.length);

    // Drain whatever the three ticks did not cover (batchSize is 100 by default).
    while ((await publisherTick()).claimed > 0) {
      /* keep draining */
    }

    const all = cap.events.map((e) => e.eventId);
    expect(new Set(all).size).toBe(TOTAL);

    const { rows } = await query<{ n: string }>(
      'SELECT count(*)::text AS n FROM outbox_events WHERE published_at IS NULL',
    );
    expect(rows[0]?.n).toBe('0');
  }, 60_000);
});
