import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { initConfig } from '@app/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool, migrate } from '../src/index.ts';

// Eight, not three: GRANT-class DDL in the migration files updates SHARED catalog tuples,
// and the cross-schema race surfaces as "tuple concurrently updated" — the runner now
// retries exactly that (bounded, jittered). Higher fan-out is the provocation pressure;
// at three schemas the collision was rare enough to hide for eleven splits.
const schemas = Array.from({ length: 8 }, () => `migc_${randomBytes(4).toString('hex')}`);
const sameSchema = `migs_${randomBytes(4).toString('hex')}`;

/** Derived, not hard-coded — see the note in migrate.int.test.ts. */
const ALL = readdirSync(fileURLToPath(new URL('../../../infra/migrations', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .sort()
  .map((f) => f.replace(/\.sql$/, ''));

beforeAll(async () => {
  await initConfig();
  for (const s of [...schemas, sameSchema]) await getPool().query(`CREATE SCHEMA "${s}"`);
});

afterAll(async () => {
  for (const s of [...schemas, sameSchema]) {
    await getPool().query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
  }
  await closePool();
});

describe('concurrent migrate() across DIFFERENT schemas', () => {
  it('survives the cross-schema CREATE ROLE race with no duplicate_object and no 57014', async () => {
    // DIFFERENT schemas on purpose: the advisory lock is keyed on the schema, so same-schema
    // calls serialize completely and only one of them ever runs 0003. The 23505 race that
    // required `OR unique_violation` in the role guard only happens across schemas.
    // `SET statement_timeout = 0` on the migration connection is what keeps a run that waits
    // on the lock from being killed as 57014.
    const results = await Promise.all(schemas.map((schema) => migrate({ schema })));

    for (const r of results) {
      expect(r.applied).toEqual(ALL);
      expect(r.skipped).toEqual([]);
    }

    const { rows } = await getPool().query<{ rolname: string; n: string }>(
      `SELECT rolname, count(*)::text AS n FROM pg_roles
        WHERE rolname = ANY($1) GROUP BY rolname`,
      [['app_rw', 'read_side_ro', 'notifier_rw', 'wallet_audit_reader', 'wallet_ops', 'wallet_recon']],
    );
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.n === '1')).toBe(true);
  }, 30_000);
});

describe('concurrent migrate() against ONE schema', () => {
  it('applies every migration exactly once', async () => {
    const results = await Promise.all([
      migrate({ schema: sameSchema }),
      migrate({ schema: sameSchema }),
      migrate({ schema: sameSchema }),
    ]);
    expect(results.flatMap((r) => r.applied).sort()).toEqual(ALL);

    const { rows } = await getPool().query<{ version: string; n: string }>(
      `SELECT version, count(*)::text AS n FROM "${sameSchema}".schema_migrations
        GROUP BY version ORDER BY version`,
    );
    expect(rows.map((r) => r.version)).toEqual(ALL);
    expect(rows.every((r) => r.n === '1')).toBe(true);
  }, 30_000);
});
