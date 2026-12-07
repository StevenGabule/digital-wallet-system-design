/** Thin by mandate (§12.9): nothing but wiring. */
import { disposeConfig, getConfig, initConfig } from '@app/config';
import { log, newId, runWithContext, startMetricsEmitter } from '@app/core';
import { systemClock } from '@app/clock';
import { closePool } from '@app/db';
import { buildServer } from '@app/http';
import {
  createVerdictPoller,
  kycRoutes,
  p2pIdentityGate,
  providerFromConfig,
  screenerFromConfig,
  sweepAbandonedUploads,
  type KycDeps,
} from '@app/kyc';
import { createRiskGate, createRuleConfigCache } from '@app/risk';
import { moneyMovementRoutes } from '@app/money-movement';
import {
  expireStale,
  merchantPaymentRoutes,
  runBatch,
  syncMerchantKybStatus,
  syncPayoutStates,
} from '@app/merchant-payments';
import { requestRoutes, sweepExpiredRequests } from '@app/requests';
import {
  ensureHotWriteQueues,
  hotAccountRoutes,
  registerPostingFinalizer,
  startHotSnapshotRefresh,
} from '@app/hot-accounts';
import {
  observabilityPlugin,
  readinessRoutes,
  startSloFlusher,
  startSpanFlusher,
} from '@app/observability';
import { finalizeQueuedCapture } from '@app/merchant-payments';
import { cardProcessorFromConfig, cardRoutes, expireCardAuthorizations } from '@app/cards';
import { redis } from '@app/config';

await initConfig();
const stopMetrics = startMetricsEmitter();
// Split 12: 07's capture call site routes through the FIFO queue when a participant is hot.
// The finalizer registration is the composition-root move 12's plan D6 documents.
await ensureHotWriteQueues();
registerPostingFinalizer('merchant_capture', finalizeQueuedCapture);
const stopHotSnapshot = startHotSnapshotRefresh();
// Split 03 (plan D4): KYC mounts in the combined API service; the poll and document
// sweepers run here too. Provider/screener selection is config, bound once.
const kycDeps: KycDeps = {
  provider: providerFromConfig(),
  screener: screenerFromConfig(),
  clock: systemClock,
};
// Split 05: money movement rides the same API edge; its gate is 06's real one.
const ruleConfig = createRuleConfigCache();
await ruleConfig.start();
const riskGate = createRiskGate({ redis: redis(), config: ruleConfig, clock: systemClock });
// Split 13: the edge enforcement + root span + api SLI, at the composition root — the
// documented extension point (01 §2), no signature and no per-route change.
const stopSpanFlusher = startSpanFlusher();
const stopSloFlusher = startSloFlusher(getConfig().ops.sloFlushMs);
const app = buildServer({
  routes: async (fastify) => {
    await fastify.register(observabilityPlugin);
    await fastify.register(readinessRoutes({ service: 'api', checks: ['postgres', 'dynamodb'] }));
    await fastify.register(kycRoutes(kycDeps));
    await fastify.register(moneyMovementRoutes({ riskGate }));
    // Split 07: merchant payments ride the same edge; same gate, same KYB pipeline.
    await fastify.register(merchantPaymentRoutes({ riskGate, kyc: kycDeps }));
    // Split 08: requests & split bill — acceptance runs 02's transfer with 03+06's gates.
    await fastify.register(
      requestRoutes({
        riskGate,
        identityGate: p2pIdentityGate({ screener: kycDeps.screener, clock: systemClock }),
      }),
    );
    // Split 12 §5: the queued-write status poll and the operator designation surface.
    await fastify.register(hotAccountRoutes);
    // Split 14 (plan D8): card issuing — cardholder routes plus the processor's webhook,
    // whose authorization decisions run 06's real gate under the cardholder.
    await fastify.register(cardRoutes({ processor: cardProcessorFromConfig(), riskGate }));
  },
});

const poller = createVerdictPoller(kycDeps);
const KYC_SWEEP_INTERVAL_MS = 5_000;
const kycSweeper = setInterval(() => {
  // Both sweepers reach enqueueEvent/history writes, which need ambient RequestContext —
  // the same obligation services/ledger's hold sweeper documents.
  void runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
    await poller.tick().catch((err: unknown) => log.error({ err }, 'kyc verdict poll failed'));
    await sweepAbandonedUploads(systemClock).catch((err: unknown) =>
      log.error({ err }, 'kyc document sweep failed'),
    );
    // Split 07's projections and sweeps ride the same tick (tests call them directly).
    await syncMerchantKybStatus().catch((err: unknown) => log.error({ err }, 'merchant kyb sync failed'));
    await expireStale().catch((err: unknown) => log.error({ err }, 'intent expiry sweep failed'));
    await syncPayoutStates().catch((err: unknown) => log.error({ err }, 'payout state sync failed'));
    // Split 08 §6.5: the expiry materializer — never a gate.
    await sweepExpiredRequests().catch((err: unknown) => log.error({ err }, 'request expiry sweep failed'));
    // Split 14 §6.6: authorizations the network never cleared or reversed close here.
    await expireCardAuthorizations().catch((err: unknown) =>
      log.error({ err }, 'card authorization expiry failed'),
    );
  });
}, KYC_SWEEP_INTERVAL_MS);
kycSweeper.unref();

// §6.7: the daily payout batch. A real deployment runs this on a scheduler; here a slow
// tick with the (merchant, batch_date) unique row as the only guard is enough.
const PAYOUT_BATCH_INTERVAL_MS = 60_000;
const payoutBatch = setInterval(() => {
  void runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
    await runBatch(new Date()).catch((err: unknown) => log.error({ err }, 'payout batch failed'));
  });
}, PAYOUT_BATCH_INTERVAL_MS);
payoutBatch.unref();

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  // k8s sends more than one SIGTERM; running the teardown twice concurrently would double
  // close the pool and reject.
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'api shutting down');
  clearInterval(kycSweeper);
  clearInterval(payoutBatch);
  stopHotSnapshot();
  stopSpanFlusher();
  stopSloFlusher();
  ruleConfig.stop();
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
