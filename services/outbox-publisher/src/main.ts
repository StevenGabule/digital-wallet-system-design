/** Thin main: no logic lives in services. */
import { disposeConfig, initConfig } from '@app/config';
import { log, startMetricsEmitter } from '@app/core';
import { closePool } from '@app/db';
import { runPublisher } from '@app/outbox';

await initConfig();
const stopMetrics = startMetricsEmitter();
const controller = new AbortController();

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log.info({ signal }, 'outbox publisher draining');
    controller.abort();
  });
}

try {
  // On abort the in-flight batch finishes claim→publish→mark, then this resolves.
  await runPublisher({ signal: controller.signal });
} finally {
  stopMetrics();
  await closePool();
  await disposeConfig();
}
