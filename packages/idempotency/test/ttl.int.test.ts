import { authHeader, useTestDynamoTable, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { describe, expect, it } from 'vitest';
import { dynamoIdempotencyStore, IDEMPOTENCY_TTL_SECONDS, idempotent } from '../src/index.ts';
import { key, post } from './helpers.ts';

const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/pay', { preHandler: idempotent() }, async () => ({ ok: true }));
};

describe('the 48-hour TTL (DoD 7)', () => {
  useTestDynamoTable();
  const server = useTestServer(routes);

  it('is 172800 seconds, fixed', () => {
    // A CONSTANT, never an env var.
    expect(IDEMPOTENCY_TTL_SECONDS).toBe(172_800);
    expect(IDEMPOTENCY_TTL_SECONDS).toBe(48 * 60 * 60);
  });

  it('stores ttl === createdAt + 172800', async () => {
    // The ATTRIBUTE is the contract. Never wait for expiry: LocalStack's TTL sweep is ~60
    // minutes, so a test that waited would be a test of LocalStack's scheduler.
    const auth = authHeader();
    const k = key();
    const before = Math.floor(Date.now() / 1000);
    await post({ url: server.url, key: k, headers: auth });
    const after = Math.floor(Date.now() / 1000);

    const record = await dynamoIdempotencyStore().get(`${sub(auth)}#${k}`);
    expect(record).toBeDefined();
    expect(record?.createdAt).toBeGreaterThanOrEqual(before);
    expect(record?.createdAt).toBeLessThanOrEqual(after);
    expect(record?.ttl).toBe((record?.createdAt ?? 0) + IDEMPOTENCY_TTL_SECONDS);
    // Epoch SECONDS, not milliseconds — DynamoDB TTL would never fire otherwise.
    expect(record?.ttl).toBeLessThan(Date.now());
  });

  it('carries every §3.3 attribute', async () => {
    const auth = authHeader();
    const k = key();
    await post({ url: server.url, key: k, headers: auth, body: { amountMinor: 42 } });

    const record = await dynamoIdempotencyStore().get(`${sub(auth)}#${k}`);
    expect(record).toMatchObject({
      pk: `${sub(auth)}#${k}`,
      status: 'completed',
      method: 'POST',
      path: '/pay',
      principalId: sub(auth),
      statusCode: 200,
    });
    expect(record?.bodyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(record?.requestId).toMatch(/^req_/);
    expect(record?.completedAt).toBeGreaterThanOrEqual(record?.createdAt ?? 0);
    expect(record?.response).toBe(JSON.stringify({ ok: true }));
  });
});

function sub(auth: Record<string, string>): string {
  const payload = (auth.authorization ?? '').slice('Bearer '.length).split('.')[1] ?? '';
  return (JSON.parse(Buffer.from(payload, 'base64url').toString()) as { sub: string }).sub;
}
