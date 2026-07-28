import { authHeader, useTestDynamoTable, useTestSchema, useTestServer } from '@app/test-support';
import { query, withTransaction } from '@app/db';
import type { FastifyPluginAsync } from 'fastify';
import { describe, expect, it } from 'vitest';
import { idempotent } from '../src/index.ts';
import { key, post } from './helpers.ts';

/**
 * THE test M3 exists for. Two identical concurrent requests → exactly one 200, one 409, one
 * handler execution.
 *
 * The claimed window is held open the HONEST way: inside `withTransaction`, insert a row and
 * then await a database sleep. A `setTimeout` would violate withTransaction's
 * no-external-await rule and would not hold a real transaction open.
 */
const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/pay', { preHandler: idempotent() }, async (request) => {
    const body = request.body as { iteration: number };
    await withTransaction(
      async (tx) => {
        await tx.query('INSERT INTO users (id, handle) VALUES ($1, $2)', [
          `usr_${String(body.iteration).padStart(16, '0')}`,
          `run_${body.iteration}`,
        ]);
        await tx.query('SELECT pg_sleep(0.2)');
      },
      { isolation: 'serializable' },
    );
    return { ok: true, iteration: body.iteration };
  });
};

describe('M3: two identical concurrent requests', () => {
  useTestSchema();
  useTestDynamoTable();
  const server = useTestServer(routes);

  it('yields exactly one 200, one 409, and ONE handler execution — 50 times', async () => {
    const auth = authHeader();
    const completedKeys: string[] = [];

    for (let iteration = 0; iteration < 50; iteration += 1) {
      const k = key();
      const body = { iteration };
      const [a, b] = await Promise.all([
        post({ url: server.url, key: k, body, headers: auth }),
        post({ url: server.url, key: k, body, headers: auth }),
      ]);

      const statuses = [a.status, b.status].sort((x, y) => x - y);
      expect(statuses, `iteration ${iteration}`).toEqual([200, 409]);

      const conflict = a.status === 409 ? a : b;
      expect(conflict.headers.get('retry-after')).toBe('1');
      expect((conflict.json() as { error: { code: string } }).error.code).toBe(
        'request_still_processing',
      );

      // The row count IS the "handler body executed once" proof — never inferred from
      // status codes alone.
      const { rows } = await query<{ n: string }>(
        'SELECT count(*)::text AS n FROM users WHERE handle = $1',
        [`run_${iteration}`],
      );
      expect(rows[0]?.n, `iteration ${iteration} ran the handler more than once`).toBe('1');

      completedKeys.push(k);
    }

    // A third request with a completed key replays the stored 200.
    const replayKey = completedKeys[0] ?? '';
    expect(replayKey).not.toBe('');
    const replay = await post({
      url: server.url,
      key: replayKey,
      body: { iteration: 0 },
      headers: auth,
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotent-replay')).toBe('true');
    expect(replay.headers.get('content-type')).toContain('application/json');
    expect(replay.json()).toEqual({ ok: true, iteration: 0 });
  }, 300_000);
});
