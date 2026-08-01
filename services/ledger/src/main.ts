/**
 * Thin by mandate (§12.9): wiring and the composition root, nothing else.
 *
 * THE RISK GATE IS INJECTED HERE and only here. 02 ships `allowAllRiskGate` so the split is
 * buildable and testable with no risk service in existence; when 06 lands, it replaces this
 * one line and NOTHING inside `@app/ledger` changes — no new call site, no new import in the
 * posting path, no signature change (§4.6).
 */
import { disposeConfig, getConfig, initConfig, redis } from '@app/config';
import { log, newId, runWithContext, startMetricsEmitter } from '@app/core';
import { systemClock } from '@app/clock';
import { closePool, withTransaction } from '@app/db';
import { buildServer } from '@app/http';
import { claimExpiredHolds, ledgerRoutes, releaseHold } from '@app/ledger';
import { p2pIdentityGate, screenerFromConfig } from '@app/kyc';
import {
  ensureHotWriteQueues,
  getBalanceCached,
  invalidateBalances,
  postRouted,
  recordContention,
  routeFor,
  startHotSnapshotRefresh,
} from '@app/hot-accounts';
import {
  observabilityPlugin,
  readinessRoutes,
  startSloFlusher,
  startSpanFlusher,
} from '@app/observability';
import { createRiskGate, createRuleConfigCache } from '@app/risk';

await initConfig();
const stopMetrics = startMetricsEmitter();
// Split 12: the queue the router accepts into, and the 1 s routing snapshot. The adapter
// object is the HotRouter port — the composition-root injection 02's seam was built for.
await ensureHotWriteQueues();
const stopHotSnapshot = startHotSnapshotRefresh();

// Split 06: the real rules gate replaces 02's allow-all — the one-line swap the seam
// promised. Boot fails closed on an empty rule table (§6.7).
const ruleConfig = createRuleConfigCache();
await ruleConfig.start();
const riskGate = createRiskGate({ redis: redis(), config: ruleConfig, clock: systemClock });
// Split 03's real identity gate, replacing the allow-all it shipped against (plan D3).
const identityGate = p2pIdentityGate({ screener: screenerFromConfig(), clock: systemClock });
const stopSpanFlusher = startSpanFlusher();
const stopSloFlusher = startSloFlusher(getConfig().ops.sloFlushMs);
const app = buildServer({
  routes: async (fastify) => {
    // Split 13: edge enforcement + root span + api SLI at the composition root.
    await fastify.register(observabilityPlugin);
    await fastify.register(
      readinessRoutes({ service: 'ledger', checks: ['postgres', 'dynamodb', 'redis'] }),
    );
    await fastify.register(
      ledgerRoutes({
        riskGate,
        identityGate,
        hotRouter: { routeFor, postRouted, recordContention, invalidateBalances },
        // Split 12 §4: the cache-aside swap for GET /v1/wallets/me. 02's getBalance is unchanged.
        balanceReader: getBalanceCached,
      }),
    );
  },
});

const SWEEP_INTERVAL_MS = 30_000;

/**
 * Safe to run on every instance: `claimExpiredHolds` uses `FOR UPDATE SKIP LOCKED`, so two
 * sweepers never contend, and `releaseHold`'s own state check under the row lock is the
 * second net.
 *
 * EVERY TICK IS WRAPPED IN `runWithContext`. `releaseHold` reaches `enqueueEvent`, which
 * reads the correlation id from the ambient context and throws without one — and unlike an
 * HTTP handler, a background loop has no request to inherit it from. See `@app/ledger`'s
 * module docstring; this is the obligation split 12's queue consumer inherits too.
 */
async function sweepExpiredHolds(): Promise<void> {
  await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
    const ids = await withTransaction((tx) => claimExpiredHolds(tx), {
      isolation: 'serializable',
    });
    for (const id of ids) {
      // Each in its OWN transaction, so one poison hold cannot stall the batch behind it.
      try {
        await withTransaction((tx) => releaseHold(tx, id, 'expired'), {
          isolation: 'serializable',
        });
      } catch (err) {
        log.error({ err, holdId: id }, 'expiry sweep failed for hold');
      }
    }
    if (ids.length > 0) log.info({ released: ids.length }, 'expired holds released');
  });
}

const sweeper = setInterval(() => {
  void sweepExpiredHolds().catch((err: unknown) => log.error({ err }, 'expiry sweep tick failed'));
}, SWEEP_INTERVAL_MS);
sweeper.unref();

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'ledger shutting down');
  clearInterval(sweeper);
  stopHotSnapshot();
  stopSpanFlusher();
  stopSloFlusher();
  ruleConfig.stop();
  try {
    await app.close();
  } catch (err) {
    log.error({ err }, 'ledger close failed');
  } finally {
    stopMetrics();
    await closePool().catch((err: unknown) => log.error({ err }, 'pool close failed'));
    await disposeConfig().catch((err: unknown) => log.error({ err }, 'config dispose failed'));
  }
}

try {
  await app.listen({ port: getConfig().http.port, host: '0.0.0.0' });
} catch (err) {
  log.error({ err }, 'ledger failed to listen');
  clearInterval(sweeper);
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

log.info({ port: getConfig().http.port }, 'ledger listening');
