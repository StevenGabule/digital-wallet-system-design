import { enterWithContext, newId, type RequestContext } from '@app/core';
import type { FastifyPluginCallback } from 'fastify';
import fp from 'fastify-plugin';

/** §12.16 — an inbound correlation id must match this or a fresh one is minted instead. */
const CORRELATION_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const CORRELATION_HEADER = 'x-correlation-id';

/**
 * §12.10, and the entire point of this file.
 *
 * The `onRequest` hook is NON-ASYNC on purpose. An async hook scopes the AsyncLocalStorage
 * store to the hook's own promise chain, so every later hook and the handler itself see
 * `undefined`. `runWithContext` cannot span Fastify's hook chain either — only
 * `enterWith`, from a synchronous hook, survives into the rest of the request.
 *
 * `context-propagation.int.test.ts` is what catches a regression here; core's own unit tests
 * cannot see it.
 *
 * LIFETIME CAVEAT: `enterWith` mutates the async frame rooted at the connection, so on a
 * keep-alive socket the store OUTLIVES the request. Per-request correctness holds (the next
 * request overwrites it at ingress), but `currentContext()` is only meaningful INSIDE a
 * request — code running from a socket-level callback between requests would inherit a stale
 * correlationId and principalId, and a wrong audit attribution is worse than a missing one.
 */
export const requestContextPlugin: FastifyPluginCallback = fp(
  (fastify, _opts, done) => {
    fastify.addHook('onRequest', (request, reply, next) => {
      const inbound = request.headers[CORRELATION_HEADER];
      const candidate = typeof inbound === 'string' ? inbound : undefined;
      const correlationId =
        candidate !== undefined && CORRELATION_RE.test(candidate) ? candidate : newId('req');

      const ctx: RequestContext = {
        correlationId,
        // Always fresh per attempt: this is what owns the idempotency claim in section 09.
        requestId: newId('req'),
        // principalId is unset at ingress — auth has not run yet.
      };
      enterWithContext(ctx);

      // Echoed here so success and error paths both carry it with nothing else remembering.
      reply.header(CORRELATION_HEADER, correlationId);
      next();
    });
    done();
  },
  { name: 'request-context-plugin', fastify: '5.x' },
);
