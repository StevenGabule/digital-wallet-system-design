import { randomUUID } from 'node:crypto';
import { initConfig } from '@app/config';
import { newId } from '@app/core';
import { type Principal, signToken } from '@app/auth';
import { buildServer } from '@app/http';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { afterAll, beforeAll } from 'vitest';

/**
 * Because this calls the REAL `buildServer`, every test using it exercises the production
 * envelope, error handler and plugin chain. That is the design — never hand-roll a Fastify
 * instance in a test.
 */
export function useTestServer(routes?: FastifyPluginAsync): {
  readonly app: FastifyInstance;
  readonly url: string;
} {
  let app: FastifyInstance | undefined;
  let url: string | undefined;

  beforeAll(async () => {
    await initConfig();
    const instance = buildServer(routes !== undefined ? { routes } : {});
    await instance.listen({ port: 0, host: '127.0.0.1' });
    // Assigned BEFORE anything that can throw: otherwise afterAll's close() no-ops and the
    // listening socket leaks for the process lifetime, hanging vitest on an open handle.
    app = instance;
    const address = instance.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('useTestServer could not resolve the listening port');
    }
    url = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    const instance = app;
    app = undefined;
    url = undefined;
    await instance?.close();
  });

  return {
    // Lazy getters (§S23): a suite touching these at module scope must fail loudly.
    get app(): FastifyInstance {
      if (app === undefined) throw new Error('useTestServer().app read before beforeAll ran');
      return app;
    },
    get url(): string {
      if (url === undefined) throw new Error('useTestServer().url read before beforeAll ran');
      return url;
    },
  };
}

/** `userId` defaults satisfy §12.16's `sub` grammar by construction. */
export function authHeader(p?: Partial<Principal>): Record<string, string> {
  const principal: Principal = {
    userId: p?.userId ?? newId('usr'),
    scopes: p?.scopes ?? ['wallet:read', 'wallet:write'],
  };
  return { authorization: `Bearer ${signToken(principal)}` };
}

/** `idem_`-prefixed, not `req_`: sharing the requestId prefix is a log-reading trap. */
export function idempotencyHeader(key?: string): Record<string, string> {
  return { 'idempotency-key': key ?? `idem_${randomUUID()}` };
}
