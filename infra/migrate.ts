/** Entry point for `npm run db:migrate`. */
import { disposeConfig, initConfig } from '@app/config';
import { log } from '@app/core';
import { closePool, migrate } from '@app/db';

try {
  await initConfig();
  const result = await migrate();
  log.info({ applied: result.applied, skipped: result.skipped }, 'migrations complete');
} catch (e) {
  log.error({ err: e }, 'migration failed');
  process.exitCode = 1;
} finally {
  await closePool();
  await disposeConfig();
}
