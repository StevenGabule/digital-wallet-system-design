/** Thin by mandate (§12.9): nothing but wiring. */
import { disposeConfig, getConfig, initConfig } from '@app/config';
import { log, startMetricsEmitter } from '@app/core';
import { closePool } from '@app/db';
import { buildServer } from '@app/http';

await initConfig();
const stopMetrics = startMetricsEmitter();
// 01 ships no routes beyond /healthz; later splits pass their own.
const app = buildServer();

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  // k8s sends more than one SIGTERM; running the teardown twice concurrently would double
  // close the pool and reject.
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'api shutting down');
  try {
    await app.close();
  } catch (err) {
    log.error({ err }, 'api close failed');
  } finally {
    stopMetrics();
    // These can reject on a busy shutdown; an unhandled rejection here would abort the
    // process mid-drain, killing the very requests it is draining.
    await closePool().catch((err: unknown) => log.error({ err }, 'pool close failed'));
    await disposeConfig().catch((err: unknown) => log.error({ err }, 'config dispose failed'));
  }
}

try {
  await app.listen({ port: getConfig().http.port, host: '0.0.0.0' });
} catch (err) {
  // EADDRINUSE and friends: a structured line and a non-zero exit, not a bare stack trace.
  log.error({ err }, 'api failed to listen');
  stopMetrics();
  await closePool().catch(() => undefined);
  await disposeConfig().catch(() => undefined);
  process.exit(1);
}

// Registered only AFTER listen resolves: a signal arriving earlier would close a
// not-yet-listening instance and make listen() reject with FST_ERR_REOPENED_CLOSE_SERVER.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

log.info({ port: getConfig().http.port }, 'api listening');
