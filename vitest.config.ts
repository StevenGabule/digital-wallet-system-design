import { configDefaults, defineConfig } from 'vitest/config';

// Connection budget (§ section-01 deliverable 6):
//   8 workers x DB_POOL_MAX=5 = 40 Postgres connections
//   + outbox-publisher process (~5) + psql/pgAdmin headroom
//   = well under compose's max_connections=200.
// Later sections rely on this budget holding. Change both numbers together.
const MAX_WORKERS = 8;
const TEST_DB_POOL_MAX = '5';

// Integration suites need the live Compose stack; they are named *.int.test.ts.
// Everything else is a unit test. Both projects collect `*.test.ts` anywhere under a
// workspace package, so a test placed next to its source is never silently skipped
// (passWithNoTests would report that as green).
const INTEGRATION_GLOB = '**/*.int.test.ts';
const ALL_TESTS = ['packages/*/**/*.test.ts', 'services/*/**/*.test.ts'];

export default defineConfig({
  test: {
    passWithNoTests: true,
    maxWorkers: MAX_WORKERS,
    env: { DB_POOL_MAX: TEST_DB_POOL_MAX },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ALL_TESTS,
          exclude: [...configDefaults.exclude, INTEGRATION_GLOB],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: [`packages/*/**/${INTEGRATION_GLOB}`, `services/*/**/${INTEGRATION_GLOB}`],
        },
      },
    ],
  },
});
