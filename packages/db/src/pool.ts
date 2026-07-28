import { getConfig } from '@app/config';
import { log } from '@app/core';
import pg from 'pg';
import type { Pool, PoolConfig, QueryResult, QueryResultRow } from 'pg';

const BIGINT_OID = 20;

/**
 * Money is integer cents. A BIGINT that does not fit a JS safe integer must THROW rather
 * than silently lose precision at the driver boundary — this is where non-negotiable 1 is
 * enforced. NUMERIC (OID 1700) is deliberately left as a string.
 */
function parseBigInt(value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new RangeError(`BIGINT ${value} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return n;
}

/**
 * Per-pool, via the Pool's `types` option — never `pg.types.setTypeParser`, which mutates the
 * shared module instance for every consumer in the monorepo.
 */
const types = {
  getTypeParser: ((oid: number, format?: unknown) =>
    oid === BIGINT_OID
      ? parseBigInt
      : (pg.types.getTypeParser as (o: number, f?: unknown) => unknown)(oid, format)) as never,
};

/**
 * Test-support's `useTestSchema` injects `options: '-c search_path=…'` here so the process
 * pool operates inside a suite's schema. Lint-fenced: only test-support may import it —
 * production package sources and services may not.
 */
type PoolOverride = Pick<PoolConfig, 'options'>;

let overrides: PoolOverride | undefined;

export function setPoolOverride(next: PoolOverride | undefined): void {
  // Process-global state, and useTestSchema is per-describe: two suites binding at once
  // would silently share one schema and truncate each other's rows mid-test.
  if (next !== undefined && overrides !== undefined) {
    throw new Error('a pool override is already installed; clear it before installing another');
  }
  overrides = next;
}

let pool: Pool | undefined;

export function getPool(): Pool {
  if (pool !== undefined) return pool;
  const { db, databaseUrl } = getConfig();
  const created = new pg.Pool({
    connectionString: databaseUrl,
    max: db.poolMax,
    idleTimeoutMillis: db.idleTimeoutMs,
    // First-class Pool options (pg >= 8.20), NOT a `connect`-event SET — §12.17 supersedes
    // the §6.1 table on this.
    statement_timeout: db.statementTimeoutMs,
    idle_in_transaction_session_timeout: db.idleInTxTimeoutMs,
    // Spread BEFORE the pinned settings so the test seam cannot clobber `max`, the timeouts,
    // or the BIGINT safety parser.
    ...overrides,
    types,
  });
  // Mandatory: an idle-client error with no listener crashes the process.
  created.on('error', (err) => {
    log.error({ err }, 'idle postgres client error');
  });
  pool = created;
  return created;
}

/** Autocommit, for read paths. Writes belong in `withTransaction`. */
export async function query<R extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: readonly unknown[],
): Promise<QueryResult<R>> {
  return getPool().query<R>(text, params as unknown[] | undefined);
}

/** Ends the pool and clears the memo so `getPool()` rebuilds from current config. */
export async function closePool(): Promise<void> {
  const p = pool;
  pool = undefined;
  if (p !== undefined) await p.end();
}
