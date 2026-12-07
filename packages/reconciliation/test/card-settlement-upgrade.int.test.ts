/**
 * Split 15 §10 DoD 1 — 0029–0031 apply to a database that is ALREADY at 0028 and holds live
 * rows, not only to a fresh one (every other suite covers fresh). The point of the NOT VALID /
 * VALIDATE split (plan D1) is that every re-created CHECK must accept the rows already there:
 * accounts for the owner rule, and 11's files, records and breaks for the rail and has-a-side
 * rules.
 *
 * Raw CREATE SCHEMA, deliberately not useTestSchema: that helper migrates to head, and this
 * test needs to stop at 0028 first (01's migrate.int.test.ts convention).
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
const UP_TO_0028 = ALL.filter((f) => f < '0029');
const SPLIT_15 = ['0029_card_settlement_enums', '0030_card_settlement', '0031_card_settlement_validate'];

const schema = `upg_${randomBytes(4).toString('hex')}`;
const at0028 = mkdtempSync(join(tmpdir(), 'mig0028-'));
// The second step stops at this split's last migration: a later split's 0032+ would otherwise ride along and change what
// "exactly this split's migrations" means.
const through0031 = mkdtempSync(join(tmpdir(), 'mig0031-'));

beforeAll(async () => {
  await initConfig();
  for (const f of UP_TO_0028) copyFileSync(join(MIGRATIONS_DIR, f), join(at0028, f));
  for (const f of ALL.filter((x) => x < '0032')) copyFileSync(join(MIGRATIONS_DIR, f), join(through0031, f));
  await getPool().query(`CREATE SCHEMA "${schema}"`);
});

afterAll(async () => {
  await getPool().query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  rmSync(at0028, { recursive: true, force: true });
  rmSync(through0031, { recursive: true, force: true });
  await closePool();
});

describe('upgrading a live 0028 database (split 15 §10 DoD 1)', () => {
  it('0029–0031 apply over existing accounts and reconciliation rows; every re-created CHECK validates', async () => {
    const first = await migrate({ dir: at0028, schema });
    expect(first.applied.at(-1)).toMatch(/^0028_/);

    // Rows each re-created CHECK must accept: a user's wallet next to the singletons 0028
    // seeded, and one of 11's breaks with its file, run and record.
    const pool = getPool();
    const q = (sql: string): Promise<unknown> => pool.query(sql.replaceAll('S.', `"${schema}".`));
    await q(`INSERT INTO S.users (id, handle) VALUES ('usr_0123456789abcdef', 'upgrade_check15')`);
    await q(`INSERT INTO S.accounts (id, kind, owner_id, currency)
             VALUES ('acc_0123456789abcdef', 'user_wallet', 'usr_0123456789abcdef', 'USD')`);
    await q(`INSERT INTO S.recon_files (id, rail, business_date, s3_key, content_sha256, byte_size)
             VALUES ('rcf_upgrade', 'bank_ach', '2026-12-01', 'k', repeat('a', 64), 10)`);
    await q(`INSERT INTO S.recon_file_runs (id, file_id, attempt_no, trigger) VALUES ('rcr_upgrade', 'rcf_upgrade', 1, 'schedule')`);
    await q(`INSERT INTO S.recon_records (id, rail, first_file_id, record_sha256, seq_in_file, direction,
                                         gross_amount_cents, net_amount_cents, currency, effective_date, record_type, raw)
             VALUES ('rrd_upgrade', 'bank_ach', 'rcf_upgrade', repeat('b', 64), 0, 'inbound', 100, 100, 'USD', '2026-12-01', 'settlement', '{}')`);
    await q(`INSERT INTO S.recon_breaks (id, classification, rail, business_date, detected_by_run_id, record_id, amount_cents)
             VALUES ('brk_upgrade', 'unmatched_in_file', 'bank_ach', '2026-12-01', 'rcr_upgrade', 'rrd_upgrade', 100)`);
    const { rows: before } = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM "${schema}".accounts`);

    const second = await migrate({ dir: through0031, schema });
    expect(second.applied).toEqual(SPLIT_15);

    const { rows: checks } = await pool.query<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE connamespace = $1::regnamespace
          AND conname IN ('chk_accounts_owner', 'recon_files_rail_check', 'recon_records_rail_check',
                          'recon_breaks_rail_check', 'recon_breaks_has_a_side')
        ORDER BY conname`,
      [schema],
    );
    expect(checks).toEqual([
      { conname: 'chk_accounts_owner', convalidated: true },
      { conname: 'recon_breaks_has_a_side', convalidated: true },
      { conname: 'recon_breaks_rail_check', convalidated: true },
      { conname: 'recon_files_rail_check', convalidated: true },
      { conname: 'recon_records_rail_check', convalidated: true },
    ]);

    const { rows: seeded } = await pool.query(
      `SELECT id, kind, owner_id, currency FROM "${schema}".accounts WHERE kind = 'interchange_revenue'`,
    );
    expect(seeded).toEqual([{ id: 'acc_interchange_revenue_usd', kind: 'interchange_revenue', owner_id: null, currency: 'USD' }]);
    const { rows: after } = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM "${schema}".accounts`);
    expect(Number(after[0]?.n)).toBe(Number(before[0]?.n) + 1); // nothing lost, one row added

    const { rows: breaks } = await pool.query(`SELECT id, card_txn_id FROM "${schema}".recon_breaks`);
    expect(breaks).toEqual([{ id: 'brk_upgrade', card_txn_id: null }]);
    const { rows: tables } = await pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename = 'card_settlement_matches'`, [schema],
    );
    expect(tables).toHaveLength(1);
  });
});
