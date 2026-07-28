import { log } from '@app/core';
import { getPool } from '@app/db';
import type { FastifyPluginAsync } from 'fastify';

/** §12.11 — explicitly NOT the pool's default statement_timeout. */
const HEALTH_QUERY_TIMEOUT_MS = 1_000;

/** The one route 01 owns (spec §5). No auth; config + db only. */
export const healthzRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/healthz', async (_request, reply) => {
    try {
      const timer = new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), HEALTH_QUERY_TIMEOUT_MS).unref(),
      );
      // getPool() is INSIDE the try: an uninitialized config or a malformed connection
      // string is still "degraded", not a 500 through the error handler.
      // NOTE: this deadline abandons the query, it does not cancel it — a saturated pool
      // therefore reports degraded even when Postgres itself is healthy. Acceptable for a
      // readiness gate; a liveness probe wired to this would restart-loop under load.
      const probe = getPool()
        .query('SELECT 1')
        .then(() => 'ok' as const);
      // The loser must not surface as an unhandled rejection.
      probe.catch(() => undefined);

      const outcome = await Promise.race([probe, timer]);
      if (outcome === 'ok') return await reply.code(200).send({ status: 'ok' });
    } catch (err) {
      log.warn({ err }, 'healthz probe failed');
    }
    return reply.code(503).send({ status: 'degraded' });
  });
};
