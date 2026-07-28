import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getConfig } from '@app/config';
import { getPool, query } from '@app/db';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { useTestSchema } from '../src/index.ts';

const USER = (n: string) => `usr_${n.padStart(16, '0')}`;

let firstSchema = '';

describe('useTestSchema', () => {
  const db = useTestSchema();

  it('records its schema for the cross-suite isolation checks below', () => {
    firstSchema = db.schema;
  });

  it('yields a migrated, empty schema', async () => {
    expect(db.schema).toMatch(/^test_[0-9a-f]{8}$/);
    const { rows } = await query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1`,
      [db.schema],
    );
    const names = rows.map((r) => r.table_name);
    expect(names).toContain('outbox_events');
    expect(names).toContain('users');
    expect(names).toContain('schema_migrations');
    const { rows: users } = await query('SELECT * FROM users');
    expect(users).toHaveLength(0);
  });

  it('binds @app/db INTO the schema (unqualified writes land there)', async () => {
    await query('INSERT INTO users (id, handle) VALUES ($1, $2)', [USER('a'), 'alice']);
    const { rows } = await db.pool.query<{ id: string }>(
      `SELECT id FROM "${db.schema}".users`,
    );
    expect(rows.map((r) => r.id)).toEqual([USER('a')]);
  });

  it('a row committed inside the suite is visible from an INDEPENDENTLY opened pool', async () => {
    // The assertion that proves tests are not running inside a rolled-back outer
    // transaction — without it, every concurrency test in the repo would be meaningless.
    await query('INSERT INTO users (id, handle) VALUES ($1, $2)', [USER('b'), 'bob']);
    const outside = new pg.Pool({
      connectionString: getConfig().databaseUrl,
      max: 1,
      options: `-c search_path=${db.schema},public`,
    });
    try {
      const { rows } = await outside.query<{ id: string }>('SELECT id FROM users');
      expect(rows.map((r) => r.id)).toEqual([USER('b')]);
    } finally {
      await outside.end();
    }
  });

  it('truncateAll empties every table but preserves schema_migrations', async () => {
    await query('INSERT INTO users (id, handle) VALUES ($1, $2)', [USER('c'), 'carol']);
    await query(
      `INSERT INTO outbox_events (type, aggregate_id, payload, correlation_id)
       VALUES ('wallet.created', 'wal_1', '{}'::jsonb, 'cor_1')`,
    );
    await db.truncateAll();

    expect((await query('SELECT * FROM users')).rows).toHaveLength(0);
    expect((await query('SELECT * FROM outbox_events')).rows).toHaveLength(0);
    const migrations = await query<{ version: string }>('SELECT version FROM schema_migrations');
    // Derived: this test is about truncateAll PRESERVING schema_migrations, not about how
    // many migrations exist. A literal count makes every later split's first migration a
    // spurious failure here.
    const expected = readdirSync(
      fileURLToPath(new URL('../../../infra/migrations', import.meta.url)),
    ).filter((f) => /^\d{4}_.+\.sql$/.test(f)).length;
    expect(migrations.rows).toHaveLength(expected);
  });

  it('afterEach truncation means the previous test left nothing behind', async () => {
    const { rows } = await query('SELECT * FROM users');
    expect(rows).toHaveLength(0);
  });

  it('getPool() is bound to THIS schema, not public', async () => {
    const { rows } = await getPool().query<{ sp: string }>(
      `SELECT current_setting('search_path') AS sp`,
    );
    expect(rows[0]?.sp).toContain(db.schema);
    const { rows: cur } = await getPool().query<{ s: string }>('SELECT current_schema() AS s');
    expect(cur[0]?.s).toBe(db.schema);
  });
});

describe('a second suite gets its OWN schema and cannot see the first suite\'s rows', () => {
  const other = useTestSchema();

  it('has a different schema name', () => {
    expect(other.schema).not.toBe(firstSchema);
    expect(firstSchema).not.toBe('');
  });

  it('sees none of the rows the first suite committed', async () => {
    // Isolation comes from a schema per suite. The first suite committed for real (proved
    // above from an independent pool), so anything visible here would be cross-suite leakage.
    const { rows } = await query('SELECT * FROM users');
    expect(rows).toHaveLength(0);
  });

  it('the first suite\'s schema is gone once its afterAll ran', async () => {
    const { rows } = await other.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM information_schema.schemata WHERE schema_name = $1`,
      [firstSchema],
    );
    expect(rows[0]?.n).toBe('0');
  });
});

describe('the TestDb handle is lazy (§S23)', () => {
  const pending = useTestSchema();

  // The describe body runs during collection, strictly before any beforeAll.
  let schemaRead: unknown;
  let poolRead: unknown;
  try {
    void pending.schema;
  } catch (e) {
    schemaRead = e;
  }
  try {
    void pending.pool;
  } catch (e) {
    poolRead = e;
  }

  it('throws if schema or pool is read before beforeAll has run', () => {
    expect(String(schemaRead)).toMatch(/beforeAll/);
    expect(String(poolRead)).toMatch(/beforeAll/);
  });
});
