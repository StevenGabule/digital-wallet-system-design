/**
 * Split 09 §4 — the read edge. OpenSearch deps live HERE and nowhere near the money edge
 * (§8.1: the blast radius of a search outage stays inside search). Connects as
 * read_side_ro in a deployed environment (plan D7 records the NOLOGIN dev shape).
 */
import { disposeConfig, getConfig, initConfig } from '@app/config';
import { log, startMetricsEmitter } from '@app/core';
import { closePool } from '@app/db';
import { buildServer } from '@app/http';
import { ensureMonthlyIndices, historyRoutes } from '@app/history';
import { notificationRoutes } from '@app/notifications';
import { statementRoutes } from '@app/statements';

await initConfig();
const stopMetrics = startMetricsEmitter();
await ensureMonthlyIndices();

const app = buildServer({
  routes: async (fastify) => {
    await fastify.register(historyRoutes());
    await fastify.register(notificationRoutes());
    await fastify.register(statementRoutes());
  },
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'read-api shutting down');
  try {
    await app.close();
  } finally {
    stopMetrics();
    await closePool().catch((err: unknown) => log.error({ err }, 'pool close failed'));
    await disposeConfig().catch((err: unknown) => log.error({ err }, 'config dispose failed'));
  }
}

try {
  await app.listen({ port: getConfig().http.port, host: '0.0.0.0' });
} catch (err) {
  log.error({ err }, 'read-api failed to listen');
  stopMetrics();
  await closePool().catch(() => undefined);
  await disposeConfig().catch(() => undefined);
  process.exit(1);
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void shutdown(signal));
}
log.info({ port: getConfig().http.port }, 'read-api listening');
