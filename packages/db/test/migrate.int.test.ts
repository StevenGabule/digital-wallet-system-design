import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig, initConfig } from '@app/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool, MigrationChecksumMismatch, migrate } from '../src/index.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../infra/migrations', import.meta.url));

/**
 * DERIVED FROM THE DIRECTORY, never hard-coded. These tests are about the runner's
 * behaviour — numeric ordering, no-op re-runs, checksum recording — not about which
 * migrations happen to exist today. A literal list turns every later split's first migration
 * into a spurious failure in 01's suite, which trains people to edit assertions to make
 * builds pass.
 */
const STEMS = readdirSync(MIGRATIONS_DIR)
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .sort()
  .map((f) => f.replace(/\.sql$/, ''));

/**
 * Raw CREATE SCHEMA fixture, deliberately NOT useTestSchema: that helper is built ON the
 * runner these tests prove, so it cannot be used to test it.
 */
function freshSchemaName(): string {
  return `mig_${randomBytes(4).toString('hex')}`;
}

async function createSchema(name: string): Promise<void> {
  await getPool().query(`CREATE SCHEMA "${name}"`);
}
async function dropSchema(name: string): Promise<void> {
  await getPool().query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
}

beforeAll(async () => {
  await initConfig();
});

afterAll(async () => {
  await closePool();
});

describe('migrate() into a fresh schema', () => {
  const schema = freshSchemaName();
  beforeAll(() => createSchema(schema));
  afterAll(() => dropSchema(schema));

  it('applies every migration in numeric order and reports them', async () => {
    const result = await migrate({ schema });
    expect(result.applied).toEqual(STEMS);
    expect(result.skipped).toEqual([]);
  });

  it('is a no-op on a second run', async () => {
    const result = await migrate({ schema });
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual(STEMS);
  });

  it('created the outbox_events and users tables in THAT schema', async () => {
    const { rows } = await getPool().query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1`,
      [schema],
    );
    const names = rows.map((r) => r.table_name);
    expect(names).toContain('outbox_events');
    expect(names).toContain('users');
    expect(names).toContain('schema_migrations');
  });

  it('created the 0003 roles (cluster-global)', async () => {
    const { rows } = await getPool().query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname = ANY($1)`,
      [['app_rw', 'read_side_ro', 'notifier_rw', 'wallet_audit_reader', 'wallet_ops', 'wallet_recon']],
    );
    expect(rows.map((r) => r.rolname).sort()).toEqual(
      ['app_rw', 'notifier_rw', 'read_side_ro', 'wallet_audit_reader', 'wallet_ops', 'wallet_recon'],
    );
  });

  it('records a checksum and a duration per applied migration', async () => {
    const { rows } = await getPool().query<{ version: string; checksum: string; duration_ms: number }>(
      `SELECT version, checksum, duration_ms FROM "${schema}".schema_migrations ORDER BY version`,
    );
    expect(rows.map((r) => r.version)).toEqual(STEMS);
    for (const r of rows) {
      expect(r.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(r.duration_ms).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('migrate() rejects an edited applied migration', () => {
  const schema = freshSchemaName();
  let dir = '';

  beforeAll(async () => {
    await createSchema(schema);
    dir = mkdtempSync(join(tmpdir(), 'wallet-mig-'));
    for (const f of readdirSync(MIGRATIONS_DIR)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    await migrate({ schema, dir });
  });

  afterAll(async () => {
    await dropSchema(schema);
    rmSync(dir, { recursive: true, force: true });
  });

  it('throws MigrationChecksumMismatch naming the file', async () => {
    writeFileSync(join(dir, '0002_users.sql'), '-- tampered\nSELECT 1;\n');
    await expect(migrate({ schema, dir })).rejects.toBeInstanceOf(MigrationChecksumMismatch);
    await expect(migrate({ schema, dir })).rejects.toThrow(/0002_users/);
  });

  it('never re-applies or auto-repairs: the stored checksum is the ORIGINAL file digest', async () => {
    const original = createHash('sha256')
      .update(readFileSync(join(MIGRATIONS_DIR, '0002_users.sql')))
      .digest('hex');
    const tampered = createHash('sha256').update('-- tampered\nSELECT 1;\n').digest('hex');
    expect(original).not.toBe(tampered);

    const { rows } = await getPool().query<{ checksum: string }>(
      `SELECT checksum FROM "${schema}".schema_migrations WHERE version = '0002_users'`,
    );
    expect(rows).toHaveLength(1);
    // An auto-repair would have written the tampered digest here; a hex-shape assertion
    // would not have noticed.
    expect(rows[0]?.checksum).toBe(original);
  });
});

describe('a failing migration is atomic', () => {
  const schema = freshSchemaName();
  let dir = '';

  beforeAll(async () => {
    await createSchema(schema);
    dir = mkdtempSync(join(tmpdir(), 'wallet-mig-bad-'));
    copyFileSync(join(MIGRATIONS_DIR, '0001_outbox_events.sql'), join(dir, '0001_outbox_events.sql'));
    // Creates a table, then fails — Postgres DDL is transactional, so neither must survive.
    writeFileSync(
      join(dir, '0002_broken.sql'),
      'CREATE TABLE half_applied (id INT);\nSELECT 1/0;\n',
    );
  });

  afterAll(async () => {
    await dropSchema(schema);
    rmSync(dir, { recursive: true, force: true });
  });

  it('leaves neither the schema nor schema_migrations touched', async () => {
    await expect(migrate({ schema, dir })).rejects.toThrow();

    const tables = await getPool().query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1`,
      [schema],
    );
    expect(tables.rows.map((r) => r.table_name)).not.toContain('half_applied');

    const versions = await getPool().query<{ version: string }>(
      `SELECT version FROM "${schema}".schema_migrations ORDER BY version`,
    );
    // 0001 committed on its own; 0002 left no trace.
    expect(versions.rows.map((r) => r.version)).toEqual(['0001_outbox_events']);
  });
});

describe('migrate() does not poison the pooled connection it borrows', () => {
  const schema = freshSchemaName();
  beforeAll(() => createSchema(schema));
  afterAll(() => dropSchema(schema));

  it('restores statement_timeout and search_path on release', async () => {
    // `SET` is session-scoped and the connection goes back to the pool. Leaking
    // `statement_timeout = 0` would silently disable every later query's timeout —
    // including withTransaction's — and a leaked search_path would send later unqualified
    // writes into the migration's schema.
    await migrate({ schema });
    const { rows } = await getPool().query<{ st: string; sp: string }>(
      `SELECT current_setting('statement_timeout') AS st, current_setting('search_path') AS sp`,
    );
    expect(rows).toHaveLength(1);
    // The exact configured value, not `not.toBe('0')` — that would pass for '0s' and, under
    // noUncheckedIndexedAccess, for undefined.
    expect(rows[0]?.st).toBe(`${getConfig().db.statementTimeoutMs / 1000}s`);
    expect(rows[0]?.sp).not.toContain(schema);
  });
});
