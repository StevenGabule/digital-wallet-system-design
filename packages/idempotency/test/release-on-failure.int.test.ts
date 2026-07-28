import { AppError } from '@app/core';
import { TxInDoubt, withTransaction } from '@app/db';
import { authHeader, useTestDynamoTable, useTestSchema, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync } from 'fastify';
import { describe, expect, it } from 'vitest';
import { dynamoIdempotencyStore, idempotent } from '../src/index.ts';
import { key, post } from './helpers.ts';

let mode: 'ok' | 'rolled-back' | 'in-doubt' | 'domain-4xx' = 'ok';
let runs = 0;

const routes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/pay', { preHandler: idempotent() }, async () => {
    runs += 1;
    if (mode === 'rolled-back') {
      // A plain Error inside withTransaction arrives as TxRolledBack → wire 500.
      await withTransaction(async () => {
        throw new Error('ledger write failed');
      });
    }
    if (mode === 'in-doubt') {
      // Constructing the class directly is legitimate: section-05 already proved the
      // deterministic PRODUCTION of an in-doubt commit. This suite tests the middleware's
      // reaction to it.
      throw new TxInDoubt(new Error('connection died mid-commit'));
    }
    if (mode === 'domain-4xx') {
      throw new AppError({
        code: 'insufficient_funds',
        httpStatus: 422,
        message: 'not enough money',
        details: { shortfallCents: 500 },
      });
    }
    return { ok: true };
  });
};

describe('§12.2 disposition, end to end through the real error handler', () => {
  useTestSchema();
  useTestDynamoTable();
  const server = useTestServer(routes);

  it('TxRolledBack RELEASES the key — an immediate same-key retry succeeds', async () => {
    const auth = authHeader();
    const k = key();

    mode = 'rolled-back';
    runs = 0;
    const failed = await post({ url: server.url, key: k, headers: auth });
    expect(failed.status).toBe(500);
    expect(runs).toBe(1);

    mode = 'ok';
    const retry = await post({ url: server.url, key: k, headers: auth });
    // Only possible if the key was released.
    expect(retry.status).toBe(200);
    expect(retry.headers.get('idempotent-replay')).toBeNull();
    expect(runs).toBe(2);
  });

  it('TxInDoubt does NOT release — the retry gets 409 (the §12.2 wiring test)', async () => {
    const auth = authHeader();
    const k = key();

    mode = 'in-doubt';
    runs = 0;
    const inDoubt = await post({ url: server.url, key: k, headers: auth });
    expect(inDoubt.status).toBe(500);
    expect(runs).toBe(1);

    // This passes ONLY if @app/http's error handler really called
    // setIdempotencyDisposition(req, 'retain').
    mode = 'ok';
    const retry = await post({ url: server.url, key: k, headers: auth });
    expect(retry.status).toBe(409);
    expect((retry.json() as { error: { code: string } }).error.code).toBe(
      'request_still_processing',
    );
    // The handler did NOT run again: the money may already have moved.
    expect(runs).toBe(1);

    // The record is still there, still processing, until the 48 h TTL.
    const record = await dynamoIdempotencyStore().get(`${sub(auth)}#${k}`);
    expect(record?.status).toBe('processing');
  });

  it('a deterministic 4xx is STORED and replayed', async () => {
    const auth = authHeader();
    const k = key();

    mode = 'domain-4xx';
    runs = 0;
    const first = await post({ url: server.url, key: k, headers: auth });
    expect(first.status).toBe(422);
    expect((first.json() as { error: { code: string } }).error.code).toBe('insufficient_funds');

    const replay = await post({ url: server.url, key: k, headers: auth });
    expect(replay.status).toBe(422);
    expect(replay.text).toBe(first.text);
    expect(replay.headers.get('idempotent-replay')).toBe('true');
    // The handler ran exactly once even though the outcome was an error.
    expect(runs).toBe(1);
  });
});

function sub(auth: Record<string, string>): string {
  const payload = (auth.authorization ?? '').slice('Bearer '.length).split('.')[1] ?? '';
  return (JSON.parse(Buffer.from(payload, 'base64url').toString()) as { sub: string }).sub;
}
