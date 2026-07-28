import { authHeader, useTestDynamoTable, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { describe, expect, it } from 'vitest';
import { dynamoIdempotencyStore, idempotent } from '../src/index.ts';
import { key, post } from './helpers.ts';

let runs = 0;
const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/pay', { preHandler: idempotent() }, async (request) => {
    runs += 1;
    return { forUser: (request.principal?.userId ?? 'none') };
  });
};

describe('the pk namespace (DoD 7)', () => {
  useTestDynamoTable();
  const server = useTestServer(routes);

  it('the SAME key from two principals proceeds independently — no cross-account replay', async () => {
    // An unscoped key space would replay user A's stored body to user B.
    const alice = authHeader();
    const bob = authHeader();
    const k = key();
    runs = 0;

    const a = await post({ url: server.url, key: k, headers: alice });
    const b = await post({ url: server.url, key: k, headers: bob });

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(runs).toBe(2); // two handler executions, not a replay
    expect(a.headers.get('idempotent-replay')).toBeNull();
    expect(b.headers.get('idempotent-replay')).toBeNull();

    const aUser = (a.json() as { forUser: string }).forUser;
    const bUser = (b.json() as { forUser: string }).forUser;
    expect(aUser).not.toBe(bUser);
    // Neither response is the other's.
    expect(a.text).not.toBe(b.text);

    // Two distinct records, each namespaced by its own principal.
    const store = dynamoIdempotencyStore();
    const recA = await store.get(`${aUser}#${k}`);
    const recB = await store.get(`${bUser}#${k}`);
    expect(recA?.principalId).toBe(aUser);
    expect(recB?.principalId).toBe(bUser);
    expect(recA?.response).not.toBe(recB?.response);
  });

  it('each principal replays only its OWN stored response', async () => {
    const alice = authHeader();
    const bob = authHeader();
    const k = key();

    const a1 = await post({ url: server.url, key: k, headers: alice });
    const b1 = await post({ url: server.url, key: k, headers: bob });
    const a2 = await post({ url: server.url, key: k, headers: alice });

    expect(a2.headers.get('idempotent-replay')).toBe('true');
    expect(a2.text).toBe(a1.text);
    expect(a2.text).not.toBe(b1.text);
  });
});
