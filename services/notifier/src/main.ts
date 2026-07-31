/**
 * Split 09 §6.6 — its own process PRECISELY so its role can be ledger-blind (§3.3):
 * notifier_rw holds no grant on any ledger table, and nothing imported here can post.
 */
import { disposeConfig, initConfig } from '@app/config';
import { log, newId, runWithContext, startMetricsEmitter } from '@app/core';
import { closePool } from '@app/db';
import { consumeNotifierOnce, LogNotificationProvider, sweepDueNotifications } from '@app/notifications';

await initConfig();
const stopMetrics = startMetricsEmitter();
const provider = new LogNotificationProvider();

let running = true;
async function loop(): Promise<void> {
  let lastSweep = 0;
  while (running) {
    try {
      await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
        await consumeNotifierOnce(provider, { waitSeconds: 5 });
        if (Date.now() - lastSweep > 10_000) {
          lastSweep = Date.now();
          await sweepDueNotifications(provider).catch((err: unknown) =>
            log.error({ err }, 'notification sweep failed'),
          );
        }
      });
    } catch (err) {
      log.error({ err }, 'notifier round failed');
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

async function shutdown(signal: string): Promise<void> {
  if (!running) return;
  running = false;
  log.info({ signal }, 'notifier shutting down');
  stopMetrics();
  await closePool().catch((err: unknown) => log.error({ err }, 'pool close failed'));
  await disposeConfig().catch((err: unknown) => log.error({ err }, 'config dispose failed'));
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void shutdown(signal));
}
log.info({}, 'notifier consuming');
await loop();
