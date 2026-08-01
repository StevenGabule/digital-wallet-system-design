/**
 * Split 13 — the one plugin a service composition root registers: the HTTP root span
 * (§6.2's `<method> <route>`), the `api` SLI counter (§6.6, one onResponse line, no
 * per-route work), and the degradation ladder's edge enforcement (§6.4). Instrumentation
 * lands at composition roots only — no split's source gains an import from this package.
 */
import fp from 'fastify-plugin';
import type { FastifyPluginAsync } from 'fastify';
import { classifyRoute, currentMode, degradationPlugin } from './mode.ts';
import { recordOutcome } from './sli.ts';
import { startLinkedTrace, type Span } from './tracing.ts';

declare module 'fastify' {
  interface FastifyRequest {
    opsSpan?: Span;
  }
}

export const observabilityPlugin: FastifyPluginAsync = fp(async (fastify) => {
  await fastify.register(degradationPlugin);

  fastify.addHook('onRequest', (request, _reply, done) => {
    // A new root per synchronous request; requestContextPlugin has already established the
    // correlation id this span will carry.
    request.opsSpan = startLinkedTrace(`${request.method} ${request.url.split('?')[0] ?? ''}`, []);
    done();
  });

  fastify.addHook('onResponse', (request, reply, done) => {
    const span = request.opsSpan;
    if (span !== undefined) {
      span.setAttribute('http.status', reply.statusCode);
      if (reply.statusCode >= 500) span.setError(new Error(`http ${reply.statusCode}`));
      span.end();
    }
    // §6.6: a 4xx is a correct answer to a wrong request and counts as GOOD; a 503
    // attributable to a DECLARED degradation mode also counts good — the system did
    // exactly what the operator told it to.
    const declared =
      reply.statusCode === 503 &&
      currentMode() !== 'full' &&
      classifyRoute(request.method, request.url).cls !== 'correction';
    recordOutcome('api', reply.statusCode < 500 || declared);
    done();
  });
}, { name: 'observability-plugin' });
