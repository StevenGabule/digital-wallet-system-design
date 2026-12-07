/**
 * Split 14 §10 DoD 1 — 0025–0028 apply to a database that is ALREADY at 0024 and holds
 * live rows, not only to a fresh one (every other suite covers fresh). The point of the
 * NOT VALID / VALIDATE split (plan D3) is that the re-created owner CHECK must accept the
 * accounts that were there before it.
 *
 * Raw CREATE SCHEMA, deliberately not useTestSchema: that helper migrates to head, and this
 * test needs to stop at 0024 first (01's migrate.int.test.ts convention).
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initConfig } from '@app/config';
import { closePool, getPool, migrate } from '@app/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../infra/migrations', import.meta.url));
const ALL = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const UP_TO_0024 = ALL.filter((f) => f < '0025');
const SPLIT_14 = [
  '0025_card_issuing_enums',
  '0026_card_issuing',
  '0027_card_issuing_validate',
  '0028_coverage_split_shape',
];

const schema = `upg_${randomBytes(4).toString('hex')}`;
const at0024 = mkdtempSync(join(tmpdir(), 'mig0024-'));
// The second step stops at this split's last migration: split 15's 0029+ would otherwise ride along and change what
// "exactly this split's migrations" means.
const through0028 = mkdtempSync(join(tmpdir(), 'mig0028-'));

beforeAll(async () => {
  await initConfig();
  for (const f of UP_TO_0024) copyFileSync(join(MIGRATIONS_DIR, f), join(at0024, f));
  for (const f of ALL.filter((x) => x < '0029')) copyFileSync(join(MIGRATIONS_DIR, f), join(through0028, f));
  await getPool().query(`CREATE SCHEMA "${schema}"`);
});

afterAll(async () => {
  await getPool().query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  rmSync(at0024, { recursive: true, force: true });
  rmSync(through0028, { recursive: true, force: true });
  await closePool();
});

describe('upgrading a live 0024 database (§10 DoD 1)', () => {
  it('0025–0028 apply over existing accounts; the owner CHECK validates and the settlement singleton is seeded', async () => {
    const first = await migrate({ dir: at0024, schema });
    expect(first.applied.at(-1)).toMatch(/^0024_/);

    // Rows the re-created chk_accounts_owner must accept: a user's wallet, plus the internal
    // singletons 0024 already seeded.
    const pool = getPool();
    await pool.query(`INSERT INTO "${schema}".users (id, handle) VALUES ('usr_0123456789abcdef', 'upgrade_check')`);
    await pool.query(
      `INSERT INTO "${schema}".accounts (id, kind, owner_id, currency)
       VALUES ('acc_0123456789abcdef', 'user_wallet', 'usr_0123456789abcdef', 'USD')`,
    );
    const { rows: before } = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM "${schema}".accounts`);

    const second = await migrate({ dir: through0028, schema });
    expect(second.applied).toEqual(SPLIT_14);

    const { rows: check } = await pool.query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint
        WHERE conname = 'chk_accounts_owner' AND connamespace = $1::regnamespace`,
      [schema],
    );
    expect(check).toEqual([{ convalidated: true }]);

    const { rows: settlement } = await pool.query(
      `SELECT id, kind, owner_id, currency FROM "${schema}".accounts WHERE kind = 'card_settlement'`,
    );
    expect(settlement).toEqual([{ id: 'acc_card_settlement_usd', kind: 'card_settlement', owner_id: null, currency: 'USD' }]);
    const { rows: after } = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM "${schema}".accounts`);
    expect(Number(after[0]?.n)).toBe(Number(before[0]?.n) + 1); // nothing lost, one row added

    const { rows: tables } = await pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename LIKE 'card%' ORDER BY 1`,
      [schema],
    );
    expect(tables.map((t) => t.tablename)).toEqual(['card_authorizations', 'card_network_events', 'card_transactions', 'cards']);

    // 0028: the GLOBAL coverage table admits a split past 13 by shape (membership is the manifest's).
    const { rows: shape } = await pool.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'audit.requirement_claims'::regclass AND conname LIKE 'requirement_claims_split%'`,
    );
    expect(shape).toEqual([{ conname: 'requirement_claims_split_shape' }]);
  });
});
