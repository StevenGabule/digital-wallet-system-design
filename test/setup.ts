import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Vitest setup. `npm test` runs `vitest run` without `--env-file`, so integration suites
 * would otherwise see none of the Compose stack's connection details. Services get their
 * env from `node --env-file=.env`; tests get it from here.
 *
 * Loaded ONLY by the integration project (see vitest.config.ts). A missing `.env` is a hard
 * error here rather than a silent skip: every integration suite needs the stack's
 * connection details, and `npm run infra:up` materializes `.env` from `.env.example`.
 */
// Resolved against this file, not the cwd: a worker started from a subdirectory would
// otherwise skip the load silently and fail later with a confusing "DATABASE_URL is
// required".
const envPath = fileURLToPath(new URL('../.env', import.meta.url));

if (!existsSync(envPath)) {
  throw new Error(`integration tests need ${envPath} — run \`npm run infra:up\` first`);
}
process.loadEnvFile(envPath);
