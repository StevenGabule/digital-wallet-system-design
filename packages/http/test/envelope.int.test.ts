import { getConfig, resetConfigWith } from '@app/config';
import { ConflictError, log, UnauthenticatedError } from '@app/core';
import { SerializationFailure, TxInDoubt } from '@app/db';
import { useTestSchema, useTestServer } from '@app/test-support';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const LEAKY_MESSAGE = 'secret pg detail: constraint "wallets_pkey"';

/**
 * An array holder. Neither a reassigned `let` nor `delete` on an optional property survives
 * TS's control-flow narrowing — both leave the read site typed `never`.
 */
const seen: { disposition?: string }[] = [];

const routes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/boom/app-error', async () => {
    throw new ConflictError('wallet_frozen', 'this wallet is frozen', { walletId: 'wal_1' });
  });

  fastify.get('/boom/unknown', async () => {
    throw new Error(LEAKY_MESSAGE);
  });

  fastify.post(
    '/validated',
    {
      schema: {
        body: {
          type: 'object',
          required: ['amountMinor'],
          properties: { amountMinor: { type: 'integer' } },
        },
      },
    },
    async () => ({ ok: true }),
  );

  fastify.get(
    '/boom/in-doubt',
    {
      preHandler: (request, _reply, done) => {
        (request as unknown as { idempotency: unknown }).idempotency = {
          pk: 'usr_1#key',
          requestId: 'req_1',
        };
        done();
      },
    },
    async (request: FastifyRequest) => {
      // The handler stashes the object so the test can read the handler's write.
      seen.push((request as unknown as { idempotency: { disposition?: string } }).idempotency);
      if ((request.query as { ordinary?: string }).ordinary === '1') {
        throw new ConflictError('ordinary_conflict', 'an ordinary domain conflict');
      }
      throw new TxInDoubt(new Error('connection died mid-commit'));
    },
  );

  fastify.get('/boom/null', async () => {
    // Deliberately a non-Error throw: legal JS, and the handler must survive it.
    const nothing: unknown = null;
    throw nothing;
  });

  fastify.get('/boom/unauthenticated', async () => {
    throw new UnauthenticatedError('nope');
  });

  fastify.get('/boom/serialization', async () => {
    throw new SerializationFailure(5);
  });

  fastify.get('/ok', async () => ({ ok: true }));
};



/**
 * Small enough that an over-limit body fits in ONE socket write.
 *
 * At the 1 MiB production default this test was flaky (~1 run in 4, EPIPE): Fastify rejects
 * on Content-Length and closes the socket while the client is still streaming the megabyte,
 * so the 413 races the client's remaining write and the response is genuinely unobservable.
 * The server is behaving correctly; the test was asserting something the transport does not
 * guarantee. Shrinking the limit exercises the identical Fastify code path deterministically.
 */
const SMALL_BODY_LIMIT = 4_096;

describe('the §5.1 error envelope', () => {
  useTestSchema();
  // Registered BEFORE useTestServer, because hooks run in registration order
  // (vitest.config.ts pins sequence.hooks: 'list') and buildServer reads bodyLimit at boot.
  beforeAll(async () => {
    await resetConfigWith({ HTTP_BODY_LIMIT_BYTES: String(SMALL_BODY_LIMIT) });
  });
  const server = useTestServer(routes);

  it('maps an AppError subclass to its own status and code', async () => {
    const res = await fetch(`${server.url}/boom/app-error`);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: Record<string, unknown> };
    expect(body.error.code).toBe('wallet_frozen');
    expect(body.error.message).toBe('this wallet is frozen');
    expect(body.error.details).toEqual({ walletId: 'wal_1' });
    expect(body.error.correlationId).toBeTypeOf('string');
  });

  it('maps an Ajv validation failure to 400 invalid_request with the path in details', async () => {
    const res = await fetch(`${server.url}/validated`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountMinor: 'not-an-integer' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; details?: unknown } };
    expect(body.error.code).toBe('invalid_request');
    expect(JSON.stringify(body.error.details)).toContain('amountMinor');
  });

  it('NEVER puts a 5xx cause on the wire (§12.13)', async () => {
    const res = await fetch(`${server.url}/boom/unknown`);
    expect(res.status).toBe(500);
    const raw = await res.text();
    expect(raw).not.toContain('secret pg detail');
    expect(raw).not.toContain('wallets_pkey');
    const body = JSON.parse(raw) as { error: { code: string; message: string; correlationId: string } };
    expect(body.error.code).toBe('internal_error');
    expect(body.error.message).toBe('An internal error occurred.');
    // Not merely "a string": correlationId() returns the literal 'unset' when the ALS store
    // is missing, which is useless on exactly the responses where it matters most.
    expect(body.error.correlationId).toBe(res.headers.get('x-correlation-id'));
    expect(body.error.correlationId).not.toBe('unset');
  });

  it('logs the real message even though the wire never sees it', async () => {
    // Spying the REAL singleton the handler uses. Asserting on a freshly built logger would
    // only be a test of pino — deleting the handler's log call would leave it green.
    const spy = vi.spyOn(log, 'error');
    let calls: unknown[][] = [];
    try {
      await fetch(`${server.url}/boom/unknown`);
      // Read BEFORE restoring: mockRestore() also resets mock.calls.
      calls = [...spy.mock.calls];
    } finally {
      spy.mockRestore();
    }
    const call = calls.find((c) => c[1] === 'request failed');
    expect(call, 'the handler logged nothing at error level').toBeDefined();
    expect(String((call?.[0] as { err?: Error }).err?.message)).toContain('secret pg detail');
  });

  it('logs a 4xx at warn, not error — client garbage must not page anyone', async () => {
    const errorSpy = vi.spyOn(log, 'error');
    const warnSpy = vi.spyOn(log, 'warn');
    let errorCalls: unknown[][] = [];
    let warnCalls: unknown[][] = [];
    try {
      await fetch(`${server.url}/boom/app-error`);
      errorCalls = [...errorSpy.mock.calls];
      warnCalls = [...warnSpy.mock.calls];
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
    expect(warnCalls.some((c) => c[1] === 'request failed')).toBe(true);
    expect(errorCalls.some((c) => c[1] === 'request failed')).toBe(false);
  });

  it('echoes a VALID inbound correlation id, on success and on error', async () => {
    const inbound = 'trace-abc.123:xyz_9';
    const ok = await fetch(`${server.url}/ok`, { headers: { 'x-correlation-id': inbound } });
    expect(ok.headers.get('x-correlation-id')).toBe(inbound);

    const bad = await fetch(`${server.url}/boom/app-error`, {
      headers: { 'x-correlation-id': inbound },
    });
    expect(bad.headers.get('x-correlation-id')).toBe(inbound);
    const body = (await bad.json()) as { error: { correlationId: string } };
    expect(body.error.correlationId).toBe(inbound);
  });

  it.each([
    ['illegal characters', 'has spaces and <angles>'],
    ['over 64 characters', 'a'.repeat(65)],
    ['an empty value', ''],
  ])('mints a fresh id instead of echoing an INVALID inbound one — %s (§12.16)', async (_l, bad) => {
    const res = await fetch(`${server.url}/ok`, { headers: { 'x-correlation-id': bad } });
    const echoed = res.headers.get('x-correlation-id');
    expect(echoed).not.toBe(bad);
    expect(echoed).toMatch(/^req_[0-9abcdefghjkmnpqrstvwxyz]{16}$/);
  });

  it('writes disposition=retain onto the idempotency context for TxInDoubt (§12.2)', async () => {
    seen.length = 0;
    const res = await fetch(`${server.url}/boom/in-doubt`);
    expect(res.status).toBe(500);
    expect(seen).toHaveLength(1);
    // The commit outcome is unknown, so the key must never be released for retry.
    expect(seen[0]?.disposition).toBe('retain');
  });

  it('does NOT mark the idempotency context for a non-TxInDoubt error', async () => {
    // The route DOES install a context, so an unconditional `disposition = 'retain'` in the
    // handler would be caught here. Asserting on a route with no context at all would not.
    seen.length = 0;
    const res = await fetch(`${server.url}/boom/in-doubt?ordinary=1`);
    expect(res.status).toBe(409);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.disposition).toBeUndefined();
  });

  it.each([
    ['an oversized body', 413, 'payload_too_large'],
    ['malformed JSON', 400, 'invalid_request'],
  ])('maps %s to %i, not 500', async (label, status, code) => {
    // These are Fastify framework errors: not AppErrors, no err.validation, but they already
    // carry a correct 4xx statusCode. Falling through to 500 makes the bodyLimit deliverable
    // meaningless and tells the client to retry something that can never succeed.
    const body =
      label === 'an oversized body'
        ? JSON.stringify({ pad: 'x'.repeat(getConfig().http.bodyLimitBytes) })
        : '{not json';
    const res = await fetch(`${server.url}/validated`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(res.status).toBe(status);
    const parsed = (await res.json()) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe(code);
    // A fixed message per status — never err.message, which can carry internals.
    expect(parsed.error.message).not.toContain('x'.repeat(50));
  });

  it('survives `throw null` with the envelope intact', async () => {
    // Property access on null inside the handler previously threw, Fastify fell back to its
    // OWN shape, and the internal TypeError text went on the wire.
    const res = await fetch(`${server.url}/boom/null`);
    expect(res.status).toBe(500);
    const raw = await res.text();
    expect(raw).not.toContain('Cannot read properties');
    const body = JSON.parse(raw) as { error: { code: string; correlationId: string } };
    expect(body.error.code).toBe('internal_error');
    expect(body.error.correlationId).toBe(res.headers.get('x-correlation-id'));
  });

  it('sends WWW-Authenticate on a 401 and Retry-After on a SerializationFailure', async () => {
    const unauth = await fetch(`${server.url}/boom/unauthenticated`);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toBe('Bearer');

    const conflict = await fetch(`${server.url}/boom/serialization`);
    expect(conflict.status).toBe(503);
    expect(conflict.headers.get('retry-after')).toBe('1');
    const body = (await conflict.json()) as { error: { code: string } };
    expect(body.error.code).toBe('write_conflict');
  });

  it('answers an unmatched route with the same envelope shape', async () => {
    const res = await fetch(`${server.url}/no-such-route`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; correlationId: string } };
    expect(body.error.code).toBe('not_found');
    expect(body.error.correlationId).toBe(res.headers.get('x-correlation-id'));
    expect(body.error.correlationId).not.toBe('unset');
  });
});
