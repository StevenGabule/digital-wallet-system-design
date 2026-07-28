import { closePool, getPool } from '@app/db';
import { resetConfig, useTestSchema, useTestServer } from '@app/test-support';
import type { PoolClient } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * ISOLATED SUITE. The 503 case closes the shared pool, which would poison any sibling test
 * file sharing the process — so this file stands alone and restores the pool when done
 * (`closePool()` clears the memo; the next `getPool()` lazily rebuilds).
 */
const UNREACHABLE = 'postgres://wallet:wallet@127.0.0.1:1/wallet';

describe('GET /healthz', () => {
  useTestSchema();
  const server = useTestServer();

  afterAll(async () => {
    // Leave the process with a live pool no matter which case ran last.
    await closePool();
  });

  it('answers 200 ok with a live pool', async () => {
    const res = await fetch(`${server.url}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('answers 503 degraded when the database is unreachable', async () => {
    // `closePool()` ALONE cannot produce a 503: getPool() rebuilds lazily and succeeds. The
    // honest failure is a pool that cannot connect, so re-point DATABASE_URL and let the
    // rebuild target it.
    try {
      await resetConfig({ ...process.env, DATABASE_URL: UNREACHABLE });
      await closePool();

      const res = await fetch(`${server.url}/healthz`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: 'degraded' });
    } finally {
      // In a finally: a failed assertion above would otherwise leave process-wide config
      // pointing at a dead port, breaking useTestSchema's truncate, the next test, and
      // teardown — one real failure becoming three unrelated ones.
      await resetConfig({ ...process.env });
      await closePool();
    }
    // …and it recovers once the database is reachable again.
    const recovered = await fetch(`${server.url}/healthz`);
    expect(recovered.status).toBe(200);
  }, 30_000);

  it('honours the 1 s per-query timeout rather than queueing behind a saturated pool', async () => {
    await closePool();
    const pool = getPool();
    const held: PoolClient[] = [];
    try {
      // Check out every connection and park each on a long sleep, so the health query can
      // only queue. Without the per-query deadline it would wait for the sleeps to finish.
      for (let i = 0; i < pool.options.max; i += 1) {
        const client = await pool.connect();
        held.push(client);
        void client.query('SELECT pg_sleep(10)').catch(() => undefined);
      }

      const started = Date.now();
      const res = await fetch(`${server.url}/healthz`);
      const elapsed = Date.now() - started;

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: 'degraded' });
      // ~1 s, not the 10 s the held connections are sleeping for. The upper bound is tight
      // enough that a regression to a 4 s deadline fails.
      expect(elapsed).toBeLessThan(2_000);
      expect(elapsed).toBeGreaterThanOrEqual(900);
    } finally {
      for (const client of held) client.release(new Error('test teardown'));
      await closePool();
    }
  }, 30_000);
});
