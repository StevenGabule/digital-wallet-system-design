import type { Principal } from './jwt.ts';

export type { Principal } from './jwt.ts';
export { AUTH_FAILURE_MESSAGE, signToken, verifyToken } from './jwt.ts';
export { type Scope, requireScopes, SCOPES } from './scopes.ts';
export { authPlugin, requireAuth } from './plugin.ts';

declare module 'fastify' {
  interface FastifyRequest {
    // §12.8: `Principal | null`, not `principal?: Principal` — Fastify v5 decorates null.
    principal: Principal | null;
  }
}
