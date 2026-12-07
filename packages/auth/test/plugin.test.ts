import { disposeConfig, initConfig } from '@app/config';
import { newId, UnauthenticatedError } from '@app/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { authPlugin, requireAuth, signToken } from '../src/index.ts';

const ENV: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:55433/wallet',
  AUTH_JWT_SECRET: 'test-secret-that-is-at-least-32-chars',
  QR_SIGNING_SECRET: 'test-secret-that-is-at-least-32-chars',
  KYC_FINGERPRINT_KEY: 'test-secret-that-is-at-least-32-chars',
  RAIL_WEBHOOK_SECRET: 'test-secret-that-is-at-least-32-chars',
  CARD_ISSUING_WEBHOOK_SECRET: 'test-secret-that-is-at-least-32-chars',
  AUTH_ISSUER: 'wallet-test',
};
const USER = newId('usr');

beforeEach(async () => {
  await disposeConfig();
  await initConfig(ENV);
});

afterAll(async () => {
  await disposeConfig();
});

type OnRequest = (req: FastifyRequest) => Promise<void>;

/**
 * A fake instance capturing what the plugin decorates and hooks. Registering the plugin into
 * a real server is section-08's job; the hook's own behaviour belongs here — in particular
 * the no-header-continues rule, which is asserted nowhere else in the repo.
 */
async function loadPlugin(): Promise<{
  decorated: Record<string, unknown>;
  onRequest: OnRequest;
}> {
  const decorated: Record<string, unknown> = {};
  let onRequest: OnRequest | undefined;
  const fake = {
    decorateRequest: (name: string, value: unknown) => {
      decorated[name] = value;
    },
    addHook: (event: string, handler: OnRequest) => {
      if (event === 'onRequest') onRequest = handler;
    },
  } as unknown as FastifyInstance;

  // fastify-plugin attaches metadata; the wrapped function is still directly callable.
  await (authPlugin as unknown as (i: FastifyInstance, o: object) => Promise<void>)(fake, {});
  if (onRequest === undefined) throw new Error('the plugin registered no onRequest hook');
  return { decorated, onRequest };
}

const request = (authorization?: string): FastifyRequest =>
  ({ headers: authorization === undefined ? {} : { authorization }, principal: null }) as
    unknown as FastifyRequest;

describe('authPlugin', () => {
  it('decorates request.principal with null (§12.8)', async () => {
    const { decorated } = await loadPlugin();
    // Fastify v5 forbids reference-type defaults on decorateRequest.
    expect(Object.hasOwn(decorated, 'principal')).toBe(true);
    expect(decorated.principal).toBeNull();
  });

  it('registers as a fastify-plugin so the decoration escapes encapsulation', () => {
    const meta = (authPlugin as unknown as Record<symbol, unknown>);
    const keys = Object.getOwnPropertySymbols(meta).map(String);
    expect(keys.join(',')).toMatch(/fastify-plugin|skip-override/);
  });

  it('LEAVES principal null and continues when there is no Authorization header', async () => {
    // The single most load-bearing decision in this file: getting it wrong makes /healthz
    // 401 or makes every route public.
    const { onRequest } = await loadPlugin();
    const req = request();
    await expect(onRequest(req)).resolves.toBeUndefined();
    expect(req.principal).toBeNull();
  });

  it('populates principal from a valid Bearer token', async () => {
    const { onRequest } = await loadPlugin();
    const req = request(`Bearer ${signToken({ userId: USER, scopes: ['wallet:read'] })}`);
    await onRequest(req);
    expect(req.principal).toEqual({ userId: USER, scopes: ['wallet:read'] });
  });

  it.each(['bearer', 'BEARER', 'BeArEr'])(
    'accepts the %s scheme — RFC 7235 makes it case-insensitive',
    async (scheme) => {
      const { onRequest } = await loadPlugin();
      const req = request(`${scheme} ${signToken({ userId: USER, scopes: [] })}`);
      await onRequest(req);
      expect((req.principal as { userId: string } | null)?.userId).toBe(USER);
    },
  );

  it('tolerates extra whitespace between the scheme and the token', async () => {
    const { onRequest } = await loadPlugin();
    const req = request(`Bearer   ${signToken({ userId: USER, scopes: [] })}`);
    await onRequest(req);
    expect(req.principal).not.toBeNull();
  });

  it.each([
    ['a non-Bearer scheme', 'Basic dXNlcjpwYXNz'],
    ['a bare token', 'just-a-token'],
    ['an empty Bearer', 'Bearer '],
    ['a Bearer with an invalid token', 'Bearer not.a.token'],
  ])('rejects %s with UnauthenticatedError', async (_label, header) => {
    const { onRequest } = await loadPlugin();
    await expect(onRequest(request(header))).rejects.toBeInstanceOf(UnauthenticatedError);
  });
});

describe('requireAuth denies rather than crashes when the plugin never ran', () => {
  it('treats an undefined principal as unauthenticated, not as a 500', () => {
    // If authPlugin is not registered, `principal` is undefined rather than null. A
    // `=== null` guard would fall through and throw a TypeError — a security gate whose
    // failure mode on misconfiguration is "crash past" instead of "deny".
    const undecorated = {} as FastifyRequest;
    expect(() => requireAuth(undecorated)).toThrow(UnauthenticatedError);
  });
});
