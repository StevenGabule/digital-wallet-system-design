import { runWithContext } from '@app/core';
import { query, withTransaction } from '@app/db';
import { capturingPublisher, resetConfig, useTestSchema } from '@app/test-support';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { enqueueEvent, eventBridgePublisher, publisherTick, setPublisher, sweepPublished } from '../src/index.ts';

const CTX = { correlationId: 'cor_tick', requestId: 'req_tick' };

const enqueue = (type: string, aggregateId: string, payload: unknown = { a: 1 }) =>
  runWithContext(CTX, () => withTransaction((tx) => enqueueEvent(tx, { type, aggregateId, payload })));

describe('publisherTick claim → publish → mark', () => {
  useTestSchema();
  let cap = capturingPublisher();

  beforeEach(() => {
    cap = capturingPublisher();
    setPublisher(cap.publisher);
  });

  afterAll(() => {
    setPublisher(eventBridgePublisher());
  });

  it('marks exactly the claimed rows and clears last_error', async () => {
    await enqueue('wallet.created', 'wal_1');
    await enqueue('wallet.credited', 'wal_1');

    const result = await publisherTick();
    expect(result).toEqual({ claimed: 2, published: 2, failed: 0 });

    const { rows } = await query<{ published_at: Date | null; last_error: string | null }>(
      'SELECT published_at, last_error FROM outbox_events ORDER BY seq',
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.published_at !== null)).toBe(true);
    expect(rows.every((r) => r.last_error === null)).toBe(true);
  });

  it('puts eventSeq on the published event (§12.6)', async () => {
    await enqueue('wallet.created', 'wal_1');
    await enqueue('wallet.credited', 'wal_2');
    await publisherTick();

    expect(cap.events).toHaveLength(2);
    for (const e of cap.events) {
      expect(typeof e.eventSeq).toBe('number');
      expect(e.eventSeq).toBeGreaterThan(0);
      expect(e.eventId).toMatch(/^[0-9a-f-]{36}$/);
      expect(e.correlationId).toBe('cor_tick');
      expect(typeof e.occurredAt).toBe('string');
    }
    // Claimed and published in seq order.
    expect(cap.events[0]?.eventSeq).toBeLessThan(cap.events[1]?.eventSeq ?? 0);
  });

  it('a tick with an empty backlog does nothing', async () => {
    expect(await publisherTick()).toEqual({ claimed: 0, published: 0, failed: 0 });
  });

  it('a publish failure leaves published_at NULL with last_error recorded', async () => {
    setPublisher({
      publish: async () => {
        throw new Error('eventbridge exploded');
      },
    });
    await enqueue('wallet.created', 'wal_1');

    const result = await publisherTick();
    expect(result).toEqual({ claimed: 1, published: 0, failed: 1 });

    const { rows } = await query<{ published_at: Date | null; last_error: string | null; attempts: number }>(
      'SELECT published_at, last_error, attempts FROM outbox_events',
    );
    expect(rows[0]?.published_at).toBeNull();
    expect(rows[0]?.last_error).toContain('eventbridge exploded');
    expect(rows[0]?.attempts).toBe(1);
  });

  it('a row at attempts >= maxAttempts drops out of selection', async () => {
    await enqueue('wallet.created', 'wal_1');
    await query('UPDATE outbox_events SET attempts = 10');
    expect(await publisherTick()).toEqual({ claimed: 0, published: 0, failed: 0 });
  });
});

describe('reclaim after the claim timeout', () => {
  useTestSchema();

  beforeEach(async () => {
    // resetConfig disposes every memoized config and AWS client — without that, the changed
    // timeout would silently not take (§12.14).
    await resetConfig({ ...process.env, OUTBOX_CLAIM_TIMEOUT_MS: '100' });
  });

  afterAll(async () => {
    await resetConfig({ ...process.env });
    setPublisher(eventBridgePublisher());
  });

  it('re-claims a row whose claim has gone stale', async () => {
    setPublisher({
      publish: async () => {
        throw new Error('down');
      },
    });
    await enqueue('wallet.created', 'wal_1');

    expect((await publisherTick()).claimed).toBe(1);
    // Still inside the 100 ms window: not re-eligible.
    expect((await publisherTick()).claimed).toBe(0);

    await new Promise((r) => setTimeout(r, 150));
    expect((await publisherTick()).claimed).toBe(1);

    const { rows } = await query<{ attempts: number }>('SELECT attempts FROM outbox_events');
    // attempts counts CLAIMS, not publish failures (named and accepted).
    expect(rows[0]?.attempts).toBe(2);
  });
});

describe('the sweep', () => {
  useTestSchema();

  it('deletes only published rows past retention', async () => {
    const cap = capturingPublisher();
    setPublisher(cap.publisher);
    await enqueue('wallet.created', 'wal_old');
    await enqueue('wallet.created', 'wal_new');
    await publisherTick();
    await enqueue('wallet.created', 'wal_unpublished');

    // Age one published row past the retention window.
    await query(
      `UPDATE outbox_events SET published_at = now() - interval '400 days' WHERE aggregate_id = 'wal_old'`,
    );

    const deleted = await sweepPublished();
    expect(deleted).toBe(1);

    const { rows } = await query<{ aggregate_id: string }>(
      'SELECT aggregate_id FROM outbox_events ORDER BY seq',
    );
    expect(rows.map((r) => r.aggregate_id).sort()).toEqual(['wal_new', 'wal_unpublished']);
    setPublisher(eventBridgePublisher());
  });
});
