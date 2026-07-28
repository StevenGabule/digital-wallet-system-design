import {
  authHeader,
  resetConfig,
  useTestDynamoTable,
  useTestServer,
} from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { idempotent } from '../src/index.ts';
import { key, post } from './helpers.ts';

let runs = 0;
const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/pay', { preHandler: idempotent() }, async () => {
    runs += 1;
    return { ok: true };
  });
};

/**
 * OWN SUITE. It re-points IDEMPOTENCY_TABLE process-wide, which would poison any sibling
 * sharing the process.
 */
describe('failure-mode 10: the store is unavailable', () => {
  const table = useTestDynamoTable();
  const server = useTestServer(routes);

  afterEach(async () => {
    // In an afterEach, so a failed assertion cannot leave the process pointed at a table
    // that does not exist.
    await resetConfig({ ...process.env, IDEMPOTENCY_TABLE: table.tableName });
  });

  // No afterAll here: hooks run in registration order, so useTestDynamoTable's afterAll has
  // already cleared its handle (and restores the config binding itself) by then.
  it('answers 503 idempotency_store_unavailable and the handler NEVER RUNS', async () => {
    runs = 0;
    // §12.14: this only takes because resetConfig disposes the memoized Dynamo client.
    await resetConfig({ ...process.env, IDEMPOTENCY_TABLE: 'NoSuchTable_does_not_exist' });

    const res = await post({ url: server.url, key: key(), headers: authHeader() });

    expect(res.status).toBe(503);
    expect((res.json() as { error: { code: string } }).error.code).toBe(
      'idempotency_store_unavailable',
    );
    expect(res.headers.get('retry-after')).toBe('1');
    // Fails CLOSED: no ledger work happens without a key. Asserted positively, never
    // inferred from the status code.
    expect(runs).toBe(0);
  });

  it('recovers once the table is reachable again', async () => {
    runs = 0;
    const res = await post({ url: server.url, key: key(), headers: authHeader() });
    expect(res.status).toBe(200);
    expect(runs).toBe(1);
  });
});
