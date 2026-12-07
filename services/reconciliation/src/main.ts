/** Split 11 — the reconciliation edge: finance-ops routes plus the cron entry points (split 15
 *  adds the card_issuing rail to the nightly ingest and the unsettled-card sweep). */
import { disposeConfig, getConfig } from '@app/config';
import { initConfig } from '@app/config';
import { log, newId, runWithContext, startMetricsEmitter } from '@app/core';
import { toBusinessDate } from '@app/rails';
import { closePool } from '@app/db';
import { buildServer } from '@app/http';
import {
  reconRoutes, runDriftCheck, runNightlyIngest, sweepAgedBreaks, sweepStalePending,
  sweepUnsettledCardTransactions,
} from '@app/reconciliation';

await initConfig();
const stopMetrics = startMetricsEmitter();

const app = buildServer({ routes: reconRoutes() });

// §6.1's cadence rides one tick: ingest the previous business date's files, sweep
// stale expectations, age the queue, then the incremental drift check. Every entry
// point is idempotent, so a missed tick heals on the next one.
let lastNightly = '';
const tick = setInterval(() => {
  void runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
    const businessDate = toBusinessDate(new Date(Date.now() - 86_400_000));
    if (businessDate !== lastNightly) {
      lastNightly = businessDate;
      await runNightlyIngest({ businessDate }).catch((err: unknown) =>
        log.error({ err, businessDate }, 'nightly ingest failed'));
      await runDriftCheck({ mode: 'incremental' }).catch((err: unknown) =>
        log.error({ err }, 'drift check failed'));
    }
    await sweepStalePending({ asOf: new Date() }).catch((err: unknown) =>
      log.error({ err }, 'stale-pending sweep failed'));
    // Split 15 §6.4: card movements the network's report has not settled in time.
    await sweepUnsettledCardTransactions({ asOf: new Date() }).catch((err: unknown) =>
      log.error({ err }, 'unsettled-card sweep failed'));
    await sweepAgedBreaks({ asOf: new Date() }).catch((err: unknown) =>
      log.error({ err }, 'aged-break sweep failed'));
  });
}, 60_000);
tick.unref();

const port = getConfig().http.port;
await app.listen({ port, host: '0.0.0.0' });
log.info({ port }, 'reconciliation service up');

const shutdown = async (): Promise<void> => {
  clearInterval(tick);
  stopMetrics();
  await app.close();
  await closePool();
  await disposeConfig();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
