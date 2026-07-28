import { authHeader, useTestDynamoTable, useTestServer } from '@app/test-support';
import { query, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { describe, expect, it } from 'vitest';
import { dynamoIdempotencyStore, idempotent } from '../src/index.ts';
import { key, post } from './helpers.ts';

let runs = 0;
const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/pay', { preHandler: idempotent() }, async (request) => {
    runs += 1;
    // §6.1's audit value: only non-empty if buildServer's principal fold-in ran BEFORE the
    // handler opened its transaction.
    const principalInDb = await withTransaction(async (tx) => {
      const { rows } = await tx.query<{ p: string }>(
        `SELECT current_setting('wallet.principal_id', true) AS p`,
      );
      return rows[0]?.p ?? '';
    });
    return { principalInDb, principal: request.principal?.userId ?? 'none' };
  });
};

/** §5.3: requestContextPlugin → authPlugin → requireScopes → idempotent() → handler. */
describe('preHandler order', () => {
  useTestSchema();
  useTestDynamoTable();
  const server = useTestServer(routes);

  it('an UNAUTHENTICATED request is rejected before any key is claimed', async () => {
    runs = 0;
    const k = key();
    const res = await post({ url: server.url, key: k });

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(runs).toBe(0);

    // A key must not be burned by an unauthenticated probe: no pk could even be built,
    // because idempotent() runs after auth.
    const store = dynamoIdempotencyStore();
    const { rows } = await query<{ n: string }>('SELECT 1 AS n');
    expect(rows).toHaveLength(1);
    // Nothing was claimed under any plausible namespace.
    expect(await store.get(`#${k}`)).toBeUndefined();
    expect(await store.get(k)).toBeUndefined();
  });

  it('the stored record proves the principal existed when idempotent() built the pk', async () => {
    const auth = authHeader();
    const k = key();
    const res = await post({ url: server.url, key: k, headers: auth });
    expect(res.status).toBe(200);

    const userId = (res.json() as { principal: string }).principal;
    expect(userId).toMatch(/^usr_/);

    const record = await dynamoIdempotencyStore().get(`${userId}#${k}`);
    expect(record, 'the pk is not namespaced by the principal').toBeDefined();
    expect(record?.principalId).toBe(userId);
    expect(record?.pk.startsWith(`${userId}#`)).toBe(true);
  });

  it('the principal reaches the database as wallet.principal_id (§6.1)', async () => {
    // The section-08 hand-off: deleting buildServer's principal fold-in makes this fail.
    const auth = authHeader();
    const res = await post({ url: server.url, key: key(), headers: auth });
    const body = res.json() as { principalInDb: string; principal: string };
    expect(body.principalInDb).toBe(body.principal);
    expect(body.principalInDb).toMatch(/^usr_/);
  });
});
