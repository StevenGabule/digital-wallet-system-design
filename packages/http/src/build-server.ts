import { getConfig } from '@app/config';
import { authPlugin } from '@app/auth';
import { currentContext, enterWithContext } from '@app/core';
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from 'fastify';
import { errorHandler, notFoundHandler } from './error-handler.ts';
import { healthzRoutes } from './healthz.ts';
import { requestContextPlugin } from './request-context.ts';

/**
 * The server envelope every route in the system runs inside (§12.9).
 *
 * `@app/http` is its own package precisely so `useTestServer` and `services/api` call THIS
 * factory: tests assert against the production envelope by construction, never by imitation.
 *
 * Called AFTER `initConfig` by both callers; config is read here, at call time, so
 * `resetConfig` takes effect in tests.
 *
 * NOTE for route authors on keyed routes: never `reply.hijack()` or write `reply.raw` — both
 * bypass `onSend`, which section 09's idempotency completion depends on (§12.7).
 */
export function buildServer(opts?: { routes?: FastifyPluginAsync }): FastifyInstance {
  const app = Fastify({
    bodyLimit: getConfig().http.bodyLimitBytes,
    // Fastify's own logger stays off: all logging goes through @app/core's `log`, which owns
    // the §6.5 redact list and the context mixin.
    logger: false,
  });

  // §5.3's chain: requestContextPlugin → authPlugin → requireScopes(…) → idempotent() →
  // handler. Context must be first — everything downstream reads it.
  void app.register(requestContextPlugin);
  void app.register(authPlugin);

  // Once auth has run, fold the principal into the ambient context so withTransaction's
  // `set_config('wallet.principal_id', …)` and the log mixin both see it.
  app.addHook('preHandler', (request, _reply, next) => {
    const principal = request.principal;
    const ctx = currentContext();
    if (principal != null && ctx !== undefined) {
      enterWithContext({ ...ctx, principalId: principal.userId });
    }
    next();
  });

  void app.register(healthzRoutes);
  if (opts?.routes !== undefined) void app.register(opts.routes);

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);
  return app;
}
