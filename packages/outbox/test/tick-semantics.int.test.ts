import { getConfig } from '@app/config';
import { runWithContext } from '@app/core';
import { getPool, query, withTransaction } from '@app/db';
import { capturingPublisher, useTestSchema } from '@app/test-support';
import { afterAll, describe, expect, it } from 'vitest';
import { enqueueEvent, eventBridgePublisher, publisherTick, setPublisher } from '../src/index.ts';

const CTX = { correlationId: 'cor_sem', requestId: 'req_sem' };
const enqueue = (aggregateId: string, payload: unknown = { a: 1 }) =>
  runWithContext(CTX, () =>
    withTransaction((tx) =>
      enqueueEvent(tx, { type: 'wallet.created', aggregateId, payload }),
    ),
  );

afterAll(() => {
  setPublisher(eventBridgePublisher());
});

describe('a partial accept, driven all the way through a tick', () => {
  useTestSchema();

  it('marks only the accepted rows and leaves the rest unpublished with last_error', async () => {
    // The plan's partial-batch bullet is about publisherTick's MARK step, not just about
    // what eventBridgePublisher returns.
    for (const n of ['a', 'b', 'c']) await enqueue(`wal_${n}`);
    setPublisher({
      publish: async (events) => events.filter((e) => e.aggregateId !== 'wal_b').map((e) => e.eventId),
    });

    expect(await publisherTick()).toEqual({ claimed: 3, published: 2, failed: 1 });

    const { rows } = await query<{
      aggregate_id: string;
      published_at: Date | null;
      last_error: string | null;
    }>('SELECT aggregate_id, published_at, last_error FROM outbox_events ORDER BY seq');

    const byId = new Map(rows.map((r) => [r.aggregate_id, r]));
    expect(byId.get('wal_a')?.published_at).not.toBeNull();
    expect(byId.get('wal_a')?.last_error).toBeNull();
    expect(byId.get('wal_c')?.published_at).not.toBeNull();
    // One rejected entry delays one event, never its batch siblings.
    expect(byId.get('wal_b')?.published_at).toBeNull();
    expect(byId.get('wal_b')?.last_error).not.toBeNull();
  });
});

describe('the publisher return value is never trusted verbatim', () => {
  useTestSchema();

  it('an id outside the claimed batch cannot stamp published_at on anything', async () => {
    // A publisher returning a foreign id would otherwise mark an event that was never
    // published — silent, permanent event loss.
    await enqueue('wal_1');
    const foreign = '00000000-0000-4000-8000-000000000000';
    setPublisher({ publish: async () => [foreign] });

    const result = await publisherTick();
    expect(result.published).toBe(0);
    expect(result.claimed).toBe(1);

    const { rows } = await query<{ published_at: Date | null }>(
      'SELECT published_at FROM outbox_events',
    );
    expect(rows[0]?.published_at).toBeNull();
  });

  it('published can never exceed claimed', async () => {
    await enqueue('wal_1');
    setPublisher({
      publish: async (events) => [
        ...events.map((e) => e.eventId),
        ...events.map((e) => e.eventId), // duplicated ids
      ],
    });
    const result = await publisherTick();
    expect(result.published).toBeLessThanOrEqual(result.claimed);
  });
});

describe('the payload round trip', () => {
  useTestSchema();

  it('delivers exactly what was enqueued, through jsonb', async () => {
    const payload = {
      nested: { deep: [1, 'two', true, null] },
      unicode: 'héllo 😀',
      zero: 0,
      negative: -1,
      big: 9007199254740991,
      emptyObject: {},
      emptyArray: [],
    };
    await enqueue('wal_1', payload);
    const cap = capturingPublisher();
    setPublisher(cap.publisher);
    await publisherTick();

    expect(cap.events).toHaveLength(1);
    expect(cap.events[0]?.payload).toEqual(payload);
    expect(cap.events[0]?.aggregateId).toBe('wal_1');
    expect(cap.events[0]?.type).toBe('wallet.created');
  });

  it('drops undefined-valued keys, exactly as JSON does', async () => {
    await enqueue('wal_2', { kept: 1, dropped: undefined });
    const cap = capturingPublisher();
    setPublisher(cap.publisher);
    await publisherTick();
    expect(cap.events[0]?.payload).toEqual({ kept: 1 });
  });
});

describe('FOR UPDATE SKIP LOCKED, distinguished from a plain FOR UPDATE', () => {
  const db = useTestSchema();

  it('claims rows BEHIND ones another transaction holds locked, without blocking', async () => {
    // The discriminator: under a plain FOR UPDATE this tick would block on the held rows
    // until the pool's 5 s statement_timeout and fail. Under SKIP LOCKED it skips them and
    // returns immediately with the rows behind.
    for (let i = 0; i < 8; i += 1) await enqueue(`wal_${i}`);
    const cap = capturingPublisher();
    setPublisher(cap.publisher);

    const holder = await getPool().connect();
    try {
      await holder.query('BEGIN');
      const held = await holder.query<{ event_id: string }>(
        `SELECT event_id FROM outbox_events WHERE published_at IS NULL
          ORDER BY seq LIMIT 3 FOR UPDATE`,
      );
      expect(held.rows).toHaveLength(3);
      const heldIds = new Set(held.rows.map((r) => r.event_id));

      const started = Date.now();
      const result = await publisherTick();
      const elapsed = Date.now() - started;

      expect(result.claimed).toBe(5); // the 5 rows behind the 3 held ones
      expect(elapsed).toBeLessThan(getConfig().db.statementTimeoutMs);
      expect(cap.events.some((e) => heldIds.has(e.eventId))).toBe(false);

      await holder.query('ROLLBACK');
    } finally {
      holder.release();
    }

    // Once the lock is released the held rows are claimable.
    expect((await publisherTick()).claimed).toBe(3);
    expect(db.schema).toMatch(/^test_/);
  }, 30_000);
});
