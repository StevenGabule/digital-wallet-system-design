/** Split 06 §6.8 — the async consumer process. Thin by mandate: wiring and the loop. */
import { disposeConfig, initConfig } from '@app/config';
import { log, startMetricsEmitter } from '@app/core';
import { closePool } from '@app/db';
import { consumeOnce, ensureRiskQueues, RulesScorer } from '@app/risk';

await initConfig();
const stopMetrics = startMetricsEmitter();
await ensureRiskQueues();

const scorer = new RulesScorer();
let running = true;

async function loop(): Promise<void> {
  while (running) {
    try {
      await consumeOnce({ scorer });
    } catch (err) {
      log.error({ err }, 'risk consumer round failed');
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

async function shutdown(signal: string): Promise<void> {
  if (!running) return;
  running = false;
  log.info({ signal }, 'risk-scorer shutting down');
  stopMetrics();
  await closePool().catch((err: unknown) => log.error({ err }, 'pool close failed'));
  await disposeConfig().catch((err: unknown) => log.error({ err }, 'config dispose failed'));
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

log.info({}, 'risk-scorer consuming');
await loop();
