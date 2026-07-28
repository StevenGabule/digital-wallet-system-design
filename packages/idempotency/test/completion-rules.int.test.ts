import { AppError, snapshotMetrics, resetMetrics } from '@app/core';
import { withTransaction } from '@app/db';
import { authHeader, useTestDynamoTable, useTestSchema, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { dynamoIdempotencyStore, idempotent } from '../src/index.ts';
import { key, post } from './helpers.ts';

let runs = 0;
let mode:
  | 'ok'
  | 'post-commit-failure'
  | 'serialization-failure'
  | 'huge'
  | 'buffer'
  | 'domain-409'
  | 'domain-429' = 'ok';

const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post(
    '/pay',
    {
      preHandler: idempotent(),
      preSerialization: async (_req, _reply, payload) => {
        if (mode === 'post-commit-failure') {
          // Anything failing AFTER the handler returned — and after its ledger transaction
          // committed.
          throw new Error('post-commit serialization failure');
        }
        return payload;
      },
    },
    async (_request, reply) => {
      runs += 1;
      if (mode === 'serialization-failure') {
        // A real 40001 storm: withTransaction exhausts its retries and raises
        // SerializationFailure (503 write_conflict) — a KNOWN rollback.
        await withTransaction(async (tx) => {
          await tx.query(`DO $$ BEGIN RAISE EXCEPTION 'forced' USING ERRCODE = '40001'; END $$;`);
        });
      }
      if (mode === 'domain-409') {
        throw new AppError({ code: 'wallet_frozen', httpStatus: 409, message: 'frozen' });
      }
      if (mode === 'domain-429') {
        throw new AppError({ code: 'rate_limited', httpStatus: 429, message: 'slow down' });
      }
      if (mode === 'huge') return { pad: 'x'.repeat(70 * 1024) };
      if (mode === 'buffer') {
        // A route author reaching for a raw payload — forbidden on keyed routes (§12.7).
        return reply.type('application/octet-stream').send(Buffer.from('raw bytes'));
      }
      return { ok: true };
    },
  );
};

const sub = (auth: Record<string, string>): string => {
  const payload = (auth.authorization ?? '').slice('Bearer '.length).split('.')[1] ?? '';
  return (JSON.parse(Buffer.from(payload, 'base64url').toString()) as { sub: string }).sub;
};

describe('the completion/release rule', () => {
  useTestSchema();
  useTestDynamoTable();
  const server = useTestServer(routes);

  beforeEach(() => {
    runs = 0;
    mode = 'ok';
    resetMetrics();
  });

  it('a 5xx raised AFTER the handler committed RETAINS the key — no double execution', async () => {
    // Reproduced before the fix: the key was released, the client retried, and the handler
    // ran a second time. A status code carries no information about commit state.
    const auth = authHeader();
    const k = key();
    mode = 'post-commit-failure';

    const first = await post({ url: server.url, key: k, headers: auth });
    expect(first.status).toBe(500);
    expect(runs).toBe(1);

    const retry = await post({ url: server.url, key: k, headers: auth });
    expect(retry.status).toBe(409);
    expect(runs, 'the handler ran twice — the money would have moved twice').toBe(1);

    const record = await dynamoIdempotencyStore().get(`${sub(auth)}#${k}`);
    expect(record?.status).toBe('processing');
  });

  it('SerializationFailure RELEASES: 503 write_conflict, Retry-After, same key retries clean', async () => {
    const auth = authHeader();
    const k = key();
    mode = 'serialization-failure';

    const first = await post({ url: server.url, key: k, headers: auth });
    expect(first.status).toBe(503);
    expect((first.json() as { error: { code: string } }).error.code).toBe('write_conflict');
    expect(first.headers.get('retry-after')).toBe('1');

    mode = 'ok';
    const retry = await post({ url: server.url, key: k, headers: auth });
    // Released, so the SAME key retries cleanly.
    expect(retry.status).toBe(200);
    expect(retry.headers.get('idempotent-replay')).toBeNull();
  }, 30_000);

  it.each([
    ['409', 'domain-409' as const, 409],
    ['429', 'domain-429' as const, 429],
  ])('a handler-thrown %s releases the key', async (_label, m, status) => {
    const auth = authHeader();
    const k = key();
    mode = m;

    expect((await post({ url: server.url, key: k, headers: auth })).status).toBe(status);
    expect(await dynamoIdempotencyStore().get(`${sub(auth)}#${k}`)).toBeUndefined();

    mode = 'ok';
    expect((await post({ url: server.url, key: k, headers: auth })).status).toBe(200);
  });

  it('an over-64 KB payload is NOT stored: the key stays processing and the counter fires', async () => {
    const auth = authHeader();
    const k = key();
    mode = 'huge';

    const res = await post({ url: server.url, key: k, headers: auth });
    expect(res.status).toBe(200); // the response still goes out
    expect(snapshotMetrics().idempotency_complete_failed).toBe(1);

    const record = await dynamoIdempotencyStore().get(`${sub(auth)}#${k}`);
    // Left `processing` by design — better than a record that cannot be replayed.
    expect(record?.status).toBe('processing');
    expect(record?.response).toBeUndefined();
  });

  it('a non-string payload is NOT stored', async () => {
    const auth = authHeader();
    const k = key();
    mode = 'buffer';

    const res = await post({ url: server.url, key: k, headers: auth });
    expect(res.status).toBe(200);
    expect(snapshotMetrics().idempotency_complete_failed).toBe(1);
    const record = await dynamoIdempotencyStore().get(`${sub(auth)}#${k}`);
    expect(record?.status).toBe('processing');
  });

  it('the completion runs exactly once even when onSend is re-entered', async () => {
    const auth = authHeader();
    const k = key();
    mode = 'post-commit-failure';
    // preSerialization throws → the error handler sends → onSend runs again. The record must
    // reflect the FIRST decision, not be re-decided.
    await post({ url: server.url, key: k, headers: auth });
    const record = await dynamoIdempotencyStore().get(`${sub(auth)}#${k}`);
    expect(record?.status).toBe('processing');
    expect(record?.completedAt).toBeUndefined();
  });
});
