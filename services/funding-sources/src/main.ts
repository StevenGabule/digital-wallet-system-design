/**
 * Split 04 §5 — the funding-sources HTTP edge, thin by mandate. Runs the simulator pump
 * when either rail is simulated (§6.3): a pump per process, coordinated by SKIP LOCKED.
 */
import { disposeConfig, getConfig, initConfig } from '@app/config';
import { log, startMetricsEmitter } from '@app/core';
import { closePool } from '@app/db';
import { buildServer } from '@app/http';
import {
  fundingSourceRoutes,
  LogBankRail,
  LogCardRail,
  SystemRailClock,
  type RailClock,
} from '@app/rails';
import { makeTestRailClock, pumpOnce, SimulatedBankRail, SimulatedCardRail } from '@app/rails/sim';

await initConfig();
const stopMetrics = startMetricsEmitter();
const cfg = getConfig().rails;

const clock: RailClock = cfg.clock === 'test' ? makeTestRailClock() : SystemRailClock;
const bank = cfg.bankRail === 'simulated' ? new SimulatedBankRail({ clock }) : new LogBankRail({ clock });
const card = cfg.cardRail === 'simulated' ? new SimulatedCardRail({ clock }) : new LogCardRail({ clock });

const app = buildServer({ routes: fundingSourceRoutes({ bank, card, clock }) });

const PUMP_INTERVAL_MS = 25;
let pump: NodeJS.Timeout | undefined;
if (cfg.bankRail === 'simulated' || cfg.cardRail === 'simulated') {
  pump = setInterval(() => {
    void pumpOnce(clock).catch((err: unknown) => log.error({ err }, 'rail pump tick failed'));
  }, PUMP_INTERVAL_MS);
  pump.unref();
}

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'funding-sources shutting down');
  if (pump !== undefined) clearInterval(pump);
  try {
    await app.close();
  } catch (err) {
    log.error({ err }, 'funding-sources close failed');
  } finally {
    stopMetrics();
    await closePool().catch((err: unknown) => log.error({ err }, 'pool close failed'));
    await disposeConfig().catch((err: unknown) => log.error({ err }, 'config dispose failed'));
  }
}

try {
  await app.listen({ port: getConfig().http.port, host: '0.0.0.0' });
} catch (err) {
  log.error({ err }, 'funding-sources failed to listen');
  if (pump !== undefined) clearInterval(pump);
  stopMetrics();
  await closePool().catch(() => undefined);
  await disposeConfig().catch(() => undefined);
  process.exit(1);
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

log.info({ port: getConfig().http.port }, 'funding-sources listening');
