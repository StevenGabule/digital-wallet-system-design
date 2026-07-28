import { getEventListeners } from 'node:events';
import { getConfig } from '@app/config';
import { runWithContext, resetMetrics, snapshotMetrics } from '@app/core';
import { query, withTransaction } from '@app/db';
import { resetConfig, useTestSchema, waitFor } from '@app/test-support';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { DomainEvent } from '../src/index.ts';
import {
  enqueueEvent,
  eventBridgePublisher,
  runPublisher,
  sampleOutboxLag,
  setPublisher,
} from '../src/index.ts';

const CTX = { correlationId: 'cor_run', requestId: 'req_run' };
const enqueue = (aggregateId: string) =>
  runWithContext(CTX, () =>
    withTransaction((tx) =>
      enqueueEvent(tx, { type: 'wallet.created', aggregateId, payload: { a: 1 } }),
    ),
  );

describe('runPublisher shutdown (the plan\'s normative Shutdown row)', () => {
  useTestSchema();

  beforeEach(async () => {
    await resetConfig({ ...process.env, OUTBOX_POLL_INTERVAL_MS: '20' });
  });

  afterAll(async () => {
    setPublisher(eventBridgePublisher());
    await resetConfig({ ...process.env });
  });

  it('finishes the in-flight batch on abort, then resolves', async () => {
    const controller = new AbortController();
    const delivered: DomainEvent[] = [];
    // Abort the moment the publisher is mid-batch: the claim→publish→mark round it is
    // already inside must complete, not be stranded.
    setPublisher({
      publish: async (events) => {
        delivered.push(...events);
        controller.abort();
        return events.map((e) => e.eventId);
      },
    });

    await enqueue('wal_1');
    await runPublisher({ signal: controller.signal });

    expect(delivered).toHaveLength(1);
    const { rows } = await query<{ published_at: Date | null }>(
      'SELECT published_at FROM outbox_events',
    );
    // Marked, not stranded — the batch completed through mark before the loop exited.
    expect(rows[0]?.published_at).not.toBeNull();
  }, 20_000);

  it('resolves promptly when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    setPublisher({ publish: async (e) => e.map((x) => x.eventId) });
    await enqueue('wal_2');

    const started = Date.now();
    await runPublisher({ signal: controller.signal });
    expect(Date.now() - started).toBeLessThan(1_000);
    // It never ran a tick, so the row is untouched.
    const { rows } = await query<{ attempts: number }>('SELECT attempts FROM outbox_events');
    expect(rows[0]?.attempts).toBe(0);
  }, 20_000);

  it('keeps draining across ticks until aborted', async () => {
    const controller = new AbortController();
    const delivered: DomainEvent[] = [];
    setPublisher({
      publish: async (events) => {
        delivered.push(...events);
        return events.map((e) => e.eventId);
      },
    });
    for (const n of ['a', 'b', 'c']) await enqueue(`wal_${n}`);

    const loop = runPublisher({ signal: controller.signal });
    await waitFor(() => delivered.length === 3, { timeoutMs: 10_000 });
    controller.abort();
    await loop;

    const { rows } = await query<{ n: string }>(
      'SELECT count(*)::text AS n FROM outbox_events WHERE published_at IS NULL',
    );
    expect(rows[0]?.n).toBe('0');
  }, 20_000);

  it('does not accumulate abort listeners across ticks', async () => {
    // A hand-rolled once-listener is only removed when abort FIRES, so the loop leaked one
    // listener per tick on the daemon's single long-lived signal.
    const controller = new AbortController();
    setPublisher({ publish: async (e) => e.map((x) => x.eventId) });
    const loop = runPublisher({ signal: controller.signal });
    await new Promise((r) => setTimeout(r, 400)); // ~20 ticks at a 20 ms interval
    const listeners = getEventListeners(controller.signal, 'abort').length;
    controller.abort();
    await loop;
    expect(listeners).toBeLessThan(5);
  }, 20_000);
});

describe('metrics', () => {
  useTestSchema();

  beforeEach(() => {
    resetMetrics();
  });

  afterAll(() => {
    setPublisher(eventBridgePublisher());
  });

  /**
   * created_at cannot be UPDATEd — the 0001 immutability trigger forbids it (correctly), so
   * an aged row has to be INSERTed with the age it needs.
   */
  const insertAged = (aggregateId: string, ageInterval: string, attempts: number) =>
    query(
      `INSERT INTO outbox_events (type, aggregate_id, payload, correlation_id, created_at, attempts)
       VALUES ('wallet.created', $1, '{}'::jsonb, 'cor_run', now() - $2::interval, $3)`,
      [aggregateId, ageInterval, attempts],
    );

  it('outbox_lag is the age of the oldest LIVE unpublished event, and excludes poison', async () => {
    await insertAged('wal_poison', '1 hour', getConfig().outbox.maxAttempts);

    // Only a poison row exists: lag must be 0, not one hour.
    const onlyPoison = await sampleOutboxLag();
    expect(onlyPoison.poison).toBe(1);
    expect(onlyPoison.lagMs).toBe(0);

    await enqueue('wal_live');
    const withLive = await sampleOutboxLag();
    expect(withLive.lagMs).toBeGreaterThanOrEqual(0);
    expect(withLive.lagMs).toBeLessThan(60_000); // NOT the poison row's hour
    expect(withLive.poison).toBe(1);

    const snap = snapshotMetrics();
    expect(snap.outbox_lag).toBe(withLive.lagMs);
    expect(snap.outbox_poison_total).toBe(1);
  });

  it('reports zero lag on an empty table', async () => {
    expect(await sampleOutboxLag()).toEqual({ lagMs: 0, poison: 0 });
  });

  it('counts poison from the DATABASE, so a crash-looping publisher is still visible', async () => {
    // The plan's primary poison scenario: the process dies after the claim commits and
    // before any publish, so an in-process counter would never fire.
    await insertAged('wal_x', '1 second', getConfig().outbox.maxAttempts);
    const { poison } = await sampleOutboxLag();
    expect(poison).toBe(1);
    expect(snapshotMetrics().outbox_poison_total).toBe(1);
  });
});
