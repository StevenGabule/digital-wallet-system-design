import { configDefaults, defineConfig } from 'vitest/config';

// Connection budget (§ section-01 deliverable 6):
//   8 workers x DB_POOL_MAX=5 = 40 Postgres connections
//   + outbox-publisher process (~5) + psql/pgAdmin headroom
//   = well under compose's max_connections=200.
// Later sections rely on this budget holding. Change both numbers together.
// VITEST_MAX_WORKERS lowers this for a smaller machine (CI runners are 4 vCPU, where 8
// workers oversubscribe the cores and provoke the two documented flake classes). Lowering
// only shrinks the connection budget, so that direction is always safe; raising it means
// revisiting DB_POOL_MAX with it. `|| 8` so an empty or malformed value falls back rather
// than resolving to maxWorkers: 0.
const MAX_WORKERS = Number(process.env.VITEST_MAX_WORKERS) || 8;
const TEST_DB_POOL_MAX = '5';

// Integration suites need the live Compose stack; they are named *.int.test.ts.
// Everything else is a unit test. Both projects collect `*.test.ts` anywhere under a
// workspace package, so a test placed next to its source is never silently skipped
// (passWithNoTests would report that as green).
const INTEGRATION_GLOB = '**/*.int.test.ts';
// The root `test/` entry carries the same weight as the other two: without it a root-level
// unit test would match NEITHER project and passWithNoTests would report it green — the
// exact silent-skip this split is designed to prevent. (Today the only root test is the
// section-10 DoD 12 fixture, which is integration; the entry is here so that stays true by
// construction rather than by luck.)
const ALL_TESTS = ['packages/*/**/*.test.ts', 'services/*/**/*.test.ts', 'test/**/*.test.ts'];

export default defineConfig({
  test: {
    passWithNoTests: true,
    maxWorkers: MAX_WORKERS,
    // Hooks registered in the same suite run in registration order, not concurrently.
    // Helpers like useTestDynamoTable re-point config in their own beforeAll; the default
    // ('parallel') would let a consumer's sibling beforeAll read config before that lands
    // and silently bind to the shared table.
    sequence: { hooks: 'list' },
    // useTestDynamoTable's beforeAll does CreateTable + waitUntilTableExists + TTL + a config
    // reset; the 10 s default would intermittently fail the M3 gate for reasons unrelated
    // to M3 during its 50 consecutive invocations.
    hookTimeout: 60_000,
    // Vitest applies test.env to process.env BEFORE setup files import, and Node's
    // loadEnvFile does not overwrite already-set variables — so this pins the test
    // profile's pool size regardless of what .env says.
    env: { DB_POOL_MAX: TEST_DB_POOL_MAX },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ALL_TESTS,
          exclude: [...configDefaults.exclude, INTEGRATION_GLOB],
          // Deliberately NO setupFiles: the unit project must not see .env. Otherwise its
          // result depends on whether `infra:up` has run, and an initConfig() that should
          // throw would quietly succeed against the live stack.
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          // The root `test/` entry is for the DoD 12 fixture (section 10): it must live
          // outside packages/ and services/ to prove a downstream split composes 01's
          // primitives through their published surfaces alone.
          include: [
            `packages/*/**/${INTEGRATION_GLOB}`,
            `services/*/**/${INTEGRATION_GLOB}`,
            `test/${INTEGRATION_GLOB}`,
          ],
          // Integration suites need the Compose stack's connection details; services get
          // the same values via `node --env-file=.env`.
          setupFiles: ['./test/setup.ts'],
        },
      },
    ],
  },
});
