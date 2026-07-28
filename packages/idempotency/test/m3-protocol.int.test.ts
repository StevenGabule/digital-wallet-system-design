import { bodyHash, newId } from '@app/core';
import { authHeader, useTestDynamoTable, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { describe, expect, it } from 'vitest';
import { dynamoIdempotencyStore, idempotent } from '../src/index.ts';
import { key, post } from './helpers.ts';

const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/pay', { preHandler: idempotent() }, async () => ({ paid: true }));
  fastify.post('/other', { preHandler: idempotent() }, async () => ({ paid: true }));
};

describe('the §5.2 status table', () => {
  useTestDynamoTable();
  const server = useTestServer(routes);

  it('a missing Idempotency-Key is 400 idempotency_key_required', async () => {
    const res = await post({ url: server.url, headers: authHeader() });
    expect(res.status).toBe(400);
    expect((res.json() as { error: { code: string } }).error.code).toBe('idempotency_key_required');
  });

  it.each([
    ['a 300-character key', 'k'.repeat(300)],
    ['an empty key', ''],
    ['a key with a control character', `bad${String.fromCharCode(9)}key`],
    ['a key with a non-ASCII character', 'käy'],
  ])('%s is 400 idempotency_key_invalid', async (_label, k) => {
    const res = await post({ url: server.url, key: k, headers: authHeader() });
    expect(res.status).toBe(400);
    expect((res.json() as { error: { code: string } }).error.code).toBe('idempotency_key_invalid');
  });

  it('a key in `processing` is 409 request_still_processing with Retry-After: 1', async () => {
    // Seeded directly rather than raced: the race itself is m3-race's job, and this test is
    // about the status-table row.
    const auth = authHeader();
    const userId = decodeSub(auth);
    const k = key();
    const body = { amountMinor: 100 };
    await dynamoIdempotencyStore().claim({
      pk: `${userId}#${k}`,
      bodyHash: bodyHash(body),
      method: 'POST',
      path: '/pay',
      principalId: userId,
      requestId: newId('req'),
      createdAt: Math.floor(Date.now() / 1000),
    });

    const res = await post({ url: server.url, key: k, headers: auth, body });
    expect(res.status).toBe(409);
    expect(res.headers.get('retry-after')).toBe('1');
    expect((res.json() as { error: { code: string } }).error.code).toBe('request_still_processing');
  });

  it('a completed key replays byte-identically with the §12.7 headers', async () => {
    const auth = authHeader();
    const k = key();
    const first = await post({ url: server.url, key: k, headers: auth });
    expect(first.status).toBe(200);
    expect(first.headers.get('idempotent-replay')).toBeNull();

    const replay = await post({ url: server.url, key: k, headers: auth });
    expect(replay.status).toBe(200);
    // Byte-identical: the stored string is sent as-is, never re-parsed and re-serialized.
    expect(replay.text).toBe(first.text);
    expect(replay.headers.get('idempotent-replay')).toBe('true');
    // Explicit, because Fastify would send a stored raw string as text/plain.
    expect(replay.headers.get('content-type')).toContain('application/json');
  });
});

describe('the 422 mismatch response is uniform across all four variants', () => {
  useTestDynamoTable();
  const server = useTestServer(routes);

  it('body, path and principal mismatches are indistinguishable', async () => {
    const auth = authHeader();
    const other = authHeader();
    const k = key();
    await post({ url: server.url, key: k, headers: auth, body: { amountMinor: 100 } });

    const differentBody = await post({
      url: server.url,
      key: k,
      headers: auth,
      body: { amountMinor: 999 },
    });
    const differentPath = await post({
      url: server.url,
      path: '/other',
      key: k,
      headers: auth,
      body: { amountMinor: 100 },
    });

    expect(differentBody.status).toBe(422);
    expect(differentPath.status).toBe(422);
    const codeOf = (r: { json: () => unknown }) => (r.json() as { error: { code: string } }).error.code;
    expect(codeOf(differentBody)).toBe('idempotency_key_reused_with_different_body');
    expect(codeOf(differentPath)).toBe('idempotency_key_reused_with_different_body');

    // The key space must not be an existence oracle: nothing may hint WHICH attribute
    // differed. Strip correlationId, which is per-request by design.
    const shape = (r: { json: () => unknown }) => {
      const b = r.json() as { error: Record<string, unknown> };
      const { correlationId: _c, ...rest } = b.error;
      return rest;
    };
    expect(shape(differentPath)).toEqual(shape(differentBody));

    // A different principal never even reaches the 422 — it gets its own pk namespace.
    const differentPrincipal = await post({ url: server.url, key: k, headers: other });
    expect(differentPrincipal.status).toBe(200);
  });
});

function decodeSub(auth: Record<string, string>): string {
  const payload = (auth.authorization ?? '').slice('Bearer '.length).split('.')[1] ?? '';
  return (JSON.parse(Buffer.from(payload, 'base64url').toString()) as { sub: string }).sub;
}
