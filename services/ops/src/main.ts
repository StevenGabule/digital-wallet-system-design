/**
 * Split 13 — the /ops router, /livez, /readyz, the SLO roller, the trace-anchor consumer,
 * the nightly chain verifier. On the wallet_ops role for everything but the audit reads,
 * which ride wallet_audit_reader. Holds no ledger grant and sits on no write path.
 */
import { disposeConfig, getConfig, initConfig } from '@app/config';
import { log, newId, runWithContext, startMetricsEmitter } from '@app/core';
import { closePool, withTransaction } from '@app/db';
import { buildServer } from '@app/http';
import { ensureAuditExportBucket } from '@app/support-ops';
import {
  consumeObservabilityOnce,
  ensureOpsQueue,
  evaluateMetricAlarms,
  exportLedgerMutationsHour,
  observabilityPlugin,
  opsRoutes,
  raiseAlarm,
  readinessRoutes,
  startSloFlusher,
  startSpanFlusher,
  sweepOps,
  verifyAllLedgerAuditChains,
  verifyAuditCompleteness,
} from '@app/observability';
import { enqueueEvent } from '@app/outbox';

await initConfig();
const stopMetrics = startMetricsEmitter();
await ensureOpsQueue();
await ensureAuditExportBucket(); // 10's Object-Locked bucket; 13 adds a second prefix
const stopSpans = startSpanFlusher();
const stopSlo = startSloFlusher(getConfig().ops.sloFlushMs);

const app = buildServer({
  routes: async (fastify) => {
    await fastify.register(observabilityPlugin);
    await fastify.register(readinessRoutes({ service: 'ops', checks: ['postgres'] }));
    await fastify.register(opsRoutes);
  },
});

let running = true;

/** §4.4 — every chain, nightly; ops.audit_chain_broken on the first failure. */
async function nightlyVerify(): Promise<void> {
  const chains = await verifyAllLedgerAuditChains();
  if (!chains.ok) {
    for (const b of chains.broken) {
      await raiseAlarm('audit_chain_broken', { chainKey: b.chainKey, brokenAtSeq: String(b.seq) });
      await withTransaction((tx) =>
        enqueueEvent(tx, {
          type: 'ops.audit_chain_broken',
          aggregateId: b.chainKey,
          payload: { store: 'ledger_mutations', chainKey: b.chainKey, brokenAtSeq: String(b.seq), checked: chains.chains },
        }),
      );
    }
  }
  const completeness = await verifyAuditCompleteness(new Date(Date.now() - 86_400_000), new Date());
  if (completeness.unattributed > 0 || completeness.entries !== completeness.audited) {
    await raiseAlarm('audit_unattributed', {
      entries: completeness.entries,
      audited: completeness.audited,
      unattributed: completeness.unattributed,
    });
  }
}

const VERIFY_INTERVAL_MS = 6 * 3_600_000;
const verifier = setInterval(() => {
  void runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
    nightlyVerify().catch((err: unknown) => log.error({ err }, 'audit verify tick failed')),
  );
}, VERIFY_INTERVAL_MS);
verifier.unref();

const ALARM_EVAL_INTERVAL_MS = 60_000;
const alarmEvaluator = setInterval(() => {
  void runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
    evaluateMetricAlarms().catch((err: unknown) => log.error({ err }, 'alarm evaluation failed')),
  );
}, ALARM_EVAL_INTERVAL_MS);
alarmEvaluator.unref();

const EXPORT_INTERVAL_MS = 3_600_000;
const exporter = setInterval(() => {
  // The PREVIOUS clock hour, now complete.
  void exportLedgerMutationsHour(new Date(Date.now() - 3_600_000)).catch((err: unknown) =>
    log.error({ err }, 'ledger-mutation export failed'),
  );
}, EXPORT_INTERVAL_MS);
exporter.unref();

const SWEEP_INTERVAL_MS = 3_600_000;
const sweeper = setInterval(() => {
  const { spanRetentionDays, sloRetentionDays } = getConfig().ops;
  void sweepOps(spanRetentionDays, sloRetentionDays).catch((err: unknown) =>
    log.error({ err }, 'ops sweep failed'),
  );
}, SWEEP_INTERVAL_MS);
sweeper.unref();

async function loop(): Promise<void> {
  while (running) {
    try {
      await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
        await consumeObservabilityOnce({ waitSeconds: 5 });
      });
    } catch (err) {
      log.error({ err }, 'ops consumer round failed');
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  running = false;
  log.info({ signal }, 'ops shutting down');
  clearInterval(verifier);
  clearInterval(alarmEvaluator);
  clearInterval(exporter);
  clearInterval(sweeper);
  stopSpans();
  stopSlo();
  try {
    await app.close();
  } catch (err) {
    log.error({ err }, 'ops close failed');
  } finally {
    stopMetrics();
    await closePool().catch((err: unknown) => log.error({ err }, 'pool close failed'));
    await disposeConfig().catch((err: unknown) => log.error({ err }, 'config dispose failed'));
  }
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void shutdown(signal));
}

try {
  await app.listen({ port: getConfig().http.port, host: '0.0.0.0' });
} catch (err) {
  log.error({ err }, 'ops failed to listen');
  stopMetrics();
  await closePool().catch(() => undefined);
  await disposeConfig().catch(() => undefined);
  process.exit(1);
}
log.info({}, 'ops serving');
await loop();
