/**
 * Split 12 §4 — consumer loop, designation evaluator, sweepers, one process. N identical
 * replicas, no coordination, no account affinity: group serialization belongs to the broker
 * (§6.3), so a restart, a deploy or a scale-out rebalances nothing.
 */
import { disposeConfig, getConfig, initConfig } from '@app/config';
import { log, newId, runWithContext, startMetricsEmitter } from '@app/core';
import { closePool } from '@app/db';
import {
  consumeHotWritesOnce,
  ensureHotWriteQueues,
  evaluateContention,
  evaluateDemotions,
  registerPostingFinalizer,
  startHotSnapshotRefresh,
  sweepTerminalHotWrites,
  sweepUnsentHotWrites,
  updateHotGauges,
} from '@app/hot-accounts';
import { finalizeQueuedCapture } from '@app/merchant-payments';

await initConfig();
const stopMetrics = startMetricsEmitter();
await ensureHotWriteQueues();
// Plan D6: 07's queued-capture finalizer, wired at the composition root — the package
// imports nothing from 07.
registerPostingFinalizer('merchant_capture', finalizeQueuedCapture);
const stopSnapshot = startHotSnapshotRefresh();

const EVALUATOR_INTERVAL_MS = 30_000;
const RETENTION_INTERVAL_MS = 3_600_000;

let running = true;

const evaluator = setInterval(() => {
  void runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
    await evaluateContention().catch((err: unknown) => log.error({ err }, 'contention eval failed'));
    await evaluateDemotions().catch((err: unknown) => log.error({ err }, 'demotion eval failed'));
    await updateHotGauges().catch((err: unknown) => log.error({ err }, 'gauge update failed'));
  });
}, EVALUATOR_INTERVAL_MS);
evaluator.unref();

const enqueueRecovery = setInterval(() => {
  void runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
    await sweepUnsentHotWrites().catch((err: unknown) => log.error({ err }, 'enqueue recovery failed'));
  });
}, getConfig().hot.enqueueRecoveryMs);
enqueueRecovery.unref();

const retention = setInterval(() => {
  void runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
    await sweepTerminalHotWrites().catch((err: unknown) => log.error({ err }, 'retention sweep failed'));
  });
}, RETENTION_INTERVAL_MS);
retention.unref();

async function loop(): Promise<void> {
  while (running) {
    try {
      // Long poll; each message re-enters its own accepting request's context inside.
      await consumeHotWritesOnce({ waitSeconds: 20 });
    } catch (err) {
      log.error({ err }, 'hot-write consumer round failed');
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

async function shutdown(signal: string): Promise<void> {
  if (!running) return;
  running = false;
  log.info({ signal }, 'hot-accounts shutting down');
  clearInterval(evaluator);
  clearInterval(enqueueRecovery);
  clearInterval(retention);
  stopSnapshot();
  stopMetrics();
  await closePool().catch((err: unknown) => log.error({ err }, 'pool close failed'));
  await disposeConfig().catch((err: unknown) => log.error({ err }, 'config dispose failed'));
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void shutdown(signal));
}
log.info({}, 'hot-accounts consuming');
await loop();
