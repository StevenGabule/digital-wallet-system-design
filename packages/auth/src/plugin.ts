import { UnauthenticatedError } from '@app/core';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { Principal } from './jwt.ts';
import { AUTH_FAILURE_MESSAGE, verifyToken } from './jwt.ts';

/** RFC 7235: the auth-scheme token is case-INSENSITIVE. */
const BEARER_RE = /^Bearer +(?<token>\S+)$/i;

/**
 * Decorates `request.principal`. Wrapped in `fastify-plugin` so the decoration escapes
 * encapsulation when section-08's `buildServer` registers it.
 *
 * §5.3's chain: requestContextPlugin → authPlugin → requireScopes(…) → idempotent() → handler.
 */
export const authPlugin: FastifyPluginAsync = fp(
  async (fastify) => {
    // Fastify v5 forbids reference-type defaults on decorateRequest; decorate null and
    // assign per request (§12.8).
    fastify.decorateRequest('principal', null);

    fastify.addHook('onRequest', async (request) => {
      const header = request.headers.authorization;
      // No header ⇒ leave principal null and continue: public routes exist (/healthz).
      // Rejection is requireAuth/requireScopes' job at the route.
      if (header === undefined) return;
      const token = BEARER_RE.exec(header)?.groups?.token;
      if (token === undefined) throw new UnauthenticatedError(AUTH_FAILURE_MESSAGE);
      request.principal = verifyToken(token);
    });
  },
  { name: 'auth-plugin', fastify: '5.x' },
);

/** Narrows: callers get `Principal`, not `Principal | null`. */
export function requireAuth(req: FastifyRequest): Principal {
  const principal = req.principal;
  // `== null`, not `=== null` — see the note in scopes.ts: an unregistered plugin leaves
  // this `undefined`, and the gate must deny rather than crash past.
  if (principal == null) throw new UnauthenticatedError(AUTH_FAILURE_MESSAGE);
  return principal;
}
