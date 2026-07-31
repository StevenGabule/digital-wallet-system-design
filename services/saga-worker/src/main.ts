/** Split 05 §6.1 — the saga worker: runDueSagas + webhook drain on a 250 ms tick. */
import { disposeConfig, getConfig, initConfig } from '@app/config';
import { log, startMetricsEmitter } from '@app/core';
import { closePool } from '@app/db';
import { drainWebhookEvents, runDueSagas } from '@app/money-movement';
import { LogBankRail, LogCardRail, SystemRailClock, type RailClock } from '@app/rails';
import { makeTestRailClock, SimulatedBankRail, SimulatedCardRail } from '@app/rails/sim';

await initConfig();
const stopMetrics = startMetricsEmitter();
const cfg = getConfig().rails;

const clock: RailClock = cfg.clock === 'test' ? makeTestRailClock() : SystemRailClock;
const deps = {
  bank: cfg.bankRail === 'simulated' ? new SimulatedBankRail({ clock }) : new LogBankRail({ clock }),
  card: cfg.cardRail === 'simulated' ? new SimulatedCardRail({ clock }) : new LogCardRail({ clock }),
};

const TICK_MS = 250;
let running = true;

async function loop(): Promise<void> {
  while (running) {
    try {
      await drainWebhookEvents();
      await runDueSagas(deps);
    } catch (err) {
      log.error({ err }, 'saga worker tick failed');
    }
    await new Promise((resolve) => setTimeout(resolve, TICK_MS));
  }
}

async function shutdown(signal: string): Promise<void> {
  if (!running) return;
  running = false;
  log.info({ signal }, 'saga-worker shutting down');
  stopMetrics();
  await closePool().catch((err: unknown) => log.error({ err }, 'pool close failed'));
  await disposeConfig().catch((err: unknown) => log.error({ err }, 'config dispose failed'));
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

log.info({}, 'saga-worker ticking');
await loop();
