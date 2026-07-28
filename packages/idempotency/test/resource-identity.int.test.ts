import { authHeader, useTestDynamoTable, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { describe, expect, it } from 'vitest';
import { idempotent } from '../src/index.ts';
import { key, post } from './helpers.ts';

let runs = 0;
const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/wallets/:walletId/transfers', { preHandler: idempotent() }, async (request) => {
    runs += 1;
    return { wallet: (request.params as { walletId: string }).walletId };
  });
};

describe('the resolved path is part of the request identity', () => {
  useTestDynamoTable();
  const server = useTestServer(routes);

  it('two different wallets under ONE key do not replay each other', async () => {
    // The route PATTERN is identical for both, so comparing on `routeOptions.url` would
    // replay wallet A's response for a transfer against wallet B — a success the caller
    // never requested. Comparing the RESOLVED url makes it §5.2's path mismatch instead:
    // 422, which is the correct answer for reusing one key across two resources.
    const auth = authHeader();
    const k = key();
    runs = 0;

    const a = await post({ url: server.url, path: '/wallets/wlt_A/transfers', key: k, headers: auth });
    const b = await post({ url: server.url, path: '/wallets/wlt_B/transfers', key: k, headers: auth });

    expect(a.status).toBe(200);
    expect((a.json() as { wallet: string }).wallet).toBe('wlt_A');

    expect(b.status).toBe(422);
    expect((b.json() as { error: { code: string } }).error.code).toBe(
      'idempotency_key_reused_with_different_body',
    );
    // Crucially: B was NOT handed A's body, and B's handler did not run.
    expect(b.headers.get('idempotent-replay')).toBeNull();
    expect(b.text).not.toContain('wlt_A');
    expect(runs).toBe(1);
  });

  it('the SAME wallet replays as normal', async () => {
    const auth = authHeader();
    const k = key();
    const first = await post({ url: server.url, path: '/wallets/wlt_C/transfers', key: k, headers: auth });
    const again = await post({ url: server.url, path: '/wallets/wlt_C/transfers', key: k, headers: auth });
    expect(again.headers.get('idempotent-replay')).toBe('true');
    expect(again.text).toBe(first.text);
  });
});
