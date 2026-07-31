/** Split 09 §6.3/§6.5 — the indexer loop + the statement worker loop. read_side_ro. */
import { disposeConfig, initConfig } from '@app/config';
import { log, newId, runWithContext, startMetricsEmitter } from '@app/core';
import { closePool } from '@app/db';
import { consumeIndexerOnce, ensureMonthlyIndices, ensureReadSideQueues } from '@app/history';
import { ensureStatementsBucket, runStatementJobs } from '@app/statements';

await initConfig();
const stopMetrics = startMetricsEmitter();
await ensureReadSideQueues();
await ensureMonthlyIndices();
await ensureStatementsBucket();

let running = true;
async function loop(): Promise<void> {
  let lastStatements = 0;
  while (running) {
    try {
      await runWithContext({ correlationId: newId('req'), requestId: newId('req') }, async () => {
        await consumeIndexerOnce({ waitSeconds: 5 });
        if (Date.now() - lastStatements > 5_000) {
          lastStatements = Date.now();
          await runStatementJobs().catch((err: unknown) => log.error({ err }, 'statement tick failed'));
        }
      });
    } catch (err) {
      log.error({ err }, 'indexer round failed');
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

async function shutdown(signal: string): Promise<void> {
  if (!running) return;
  running = false;
  log.info({ signal }, 'read-indexer shutting down');
  stopMetrics();
  await closePool().catch((err: unknown) => log.error({ err }, 'pool close failed'));
  await disposeConfig().catch((err: unknown) => log.error({ err }, 'config dispose failed'));
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void shutdown(signal));
}
log.info({}, 'read-indexer consuming');
await loop();
