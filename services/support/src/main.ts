/** Split 10 — the support edge: both routers, the sweepers, the chargeback consumer. */
import { disposeConfig, getConfig, initConfig } from '@app/config';
import { log, newId, runWithContext, startMetricsEmitter } from '@app/core';
import { closePool } from '@app/db';
import { buildServer } from '@app/http';
import { listActiveSagasForAccount } from '@app/money-movement';
import {
  consumeChargebacksOnce,
  ensureSupportQueues,
  registerSagaSnapshot,
  supportRoutes,
  sweepDisputeDeadlines,
  sweepReversalApprovals,
  ensureAuditExportBucket,
  exportAuditHour,
} from '@app/support-ops';

await initConfig();
const stopMetrics = startMetricsEmitter();
await ensureSupportQueues();
await ensureAuditExportBucket();
// §6.7: the freeze snapshots what escaped — 05's saga table, injected here.
registerSagaSnapshot(listActiveSagasForAccount);

const app = buildServer({ routes: supportRoutes() });

const tick = setInterval(() => {
  void runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
    await consumeChargebacksOnce({ waitSeconds: 0 }).catch((err: unknown) =>
      log.error({ err }, 'chargeback consume failed'),
    );
    await sweepDisputeDeadlines().catch((err: unknown) => log.error({ err }, 'deadline sweep failed'));
    await sweepReversalApprovals().catch((err: unknown) => log.error({ err }, 'approval sweep failed'));
  });
}, 5_000);
tick.unref();

const hourly = setInterval(() => {
  void runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
    await exportAuditHour(new Date(Date.now() - 3_600_000)).catch((err: unknown) =>
      log.error({ err }, 'audit export failed'),
    );
  });
}, 3_600_000);
hourly.unref();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'support shutting down');
  clearInterval(tick);
  clearInterval(hourly);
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
  log.error({ err }, 'support failed to listen');
  stopMetrics();
  await closePool().catch(() => undefined);
  await disposeConfig().catch(() => undefined);
  process.exit(1);
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void shutdown(signal));
}
log.info({ port: getConfig().http.port }, 'support listening');
