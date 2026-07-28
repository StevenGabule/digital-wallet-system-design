import { randomBytes } from 'node:crypto';
import { getConfig, initConfig } from '@app/config';
import { closePool, getPool, migrate, setPoolOverride } from '@app/db';
import pg from 'pg';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll } from 'vitest';

export interface TestDb {
  readonly schema: string;
  readonly pool: Pool;
  truncateAll(): Promise<void>;
}

/**
 * A schema per suite, `TRUNCATE` between tests, and tests that COMMIT for real.
 *
 * THERE IS NO `withRollback` HELPER AND THERE WILL NOT BE ONE. An outer rolled-back
 * transaction makes concurrency tests meaningless: two connections cannot observe each
 * other's contention or committed rows inside one uncommitted transaction.
 *
 * Upgrade trigger, recorded: if per-file migration time passes ~1 s, switch to
 * `CREATE DATABASE … TEMPLATE` built once in global setup — same helper name, same semantics.
 */
export function useTestSchema(): TestDb {
  // `createdSchema` is set the instant the schema exists, so a failure later in beforeAll
  // still leaves afterAll something to DROP. `schema` is the separate "ready" signal the
  // lazy getter guards on — every failed CI run would otherwise orphan a test_xxxxxxxx
  // schema with three tables and grants, permanently.
  let createdSchema: string | undefined;
  let schema: string | undefined;
  let suitePool: Pool | undefined;
  let adminPool: Pool | undefined;

  beforeAll(async () => {
    await initConfig();
    const name = `test_${randomBytes(4).toString('hex')}`;

    // A plain admin pool (default search_path) for CREATE/DROP SCHEMA.
    adminPool = new pg.Pool({ connectionString: getConfig().databaseUrl, max: 2 });
    await adminPool.query(`CREATE SCHEMA "${name}"`);
    createdSchema = name;

    // Rebind @app/db's process pool INTO the schema, so withTransaction/query/getPool all
    // operate inside it. The search path goes through the config-object `options` field —
    // never the URL `?options=` form, which has a known URL-encoding footgun
    // (node-postgres#2629); §12.17 makes this binding.
    await closePool();
    setPoolOverride({ options: `-c search_path=${name},public` });

    await migrate({ schema: name });

    // The suite's own handle onto the same schema, independent of @app/db's pool.
    suitePool = new pg.Pool({
      connectionString: getConfig().databaseUrl,
      max: 2,
      options: `-c search_path=${name},public`,
    });

    schema = name;
  });

  afterEach(async () => {
    if (schema !== undefined) await truncate(getPool(), schema);
  });

  afterAll(async () => {
    const name = createdSchema;
    createdSchema = undefined;
    schema = undefined;

    await suitePool?.end();
    suitePool = undefined;

    // Restore @app/db's binding before dropping, so a later suite rebuilds a clean pool.
    await closePool();
    setPoolOverride(undefined);

    if (name !== undefined) await adminPool?.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    await adminPool?.end();
    adminPool = undefined;
  });

  return {
    // Lazy getters (§S23): a suite touching these at module scope must fail loudly, not
    // hand back an undefined.
    get schema(): string {
      if (schema === undefined) {
        throw new Error('useTestSchema().schema read before beforeAll ran');
      }
      return schema;
    },
    get pool(): Pool {
      if (suitePool === undefined) {
        throw new Error('useTestSchema().pool read before beforeAll ran');
      }
      return suitePool;
    },
    truncateAll: async () => {
      if (schema === undefined) {
        throw new Error('useTestSchema().truncateAll called before beforeAll ran');
      }
      await truncate(getPool(), schema);
    },
  };
}

/** Everything except schema_migrations — dropping that would re-run every migration. */
async function truncate(pool: Pool, schema: string): Promise<void> {
  const { rows } = await pool.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename <> 'schema_migrations'`,
    [schema],
  );
  if (rows.length === 0) return;
  const list = rows.map((r) => `"${schema}"."${r.tablename}"`).join(', ');
  await pool.query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}
