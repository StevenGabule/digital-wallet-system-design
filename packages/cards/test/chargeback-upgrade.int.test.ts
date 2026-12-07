/**
 * Split 16 §10 DoD 1 — 0032–0034 apply to a database that is ALREADY at 0031 and holds live rows,
 * every re-created CHECK validates under its generated name, and 0033 refuses a database that 10's
 * reversal path has already corrupted (plan D2).
 *
 * Raw CREATE SCHEMA, deliberately not useTestSchema: that helper migrates to head, and this test
 * needs to stop at 0031 first (01's migrate.int.test.ts convention). The second step stops at 0034,
 * never "head", so a later split's migrations cannot ride along (15's V4).
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initConfig } from '@app/config';
import { closePool, getPool, migrate } from '@app/db';
import { asReplicaSession } from '@app/test-support';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../infra/migrations', import.meta.url));
const ALL = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const SPLIT_16 = ['0032_card_chargebacks_enums', '0033_card_chargebacks', '0034_card_chargebacks_validate'];
// The CHECKs 0033 re-creates or adds, under the names Postgres generated for the originals: a
// naming change fails here, not in a deploy (plan D1).
const CHECKS = [
  'card_network_events_event_type_check',
  'card_transactions_kind_check',
  'disputes_cardholder_shape',
  'recon_records_record_type_check',
];

const clean = `upg_${randomBytes(4).toString('hex')}`;
const corrupt = `upg_${randomBytes(4).toString('hex')}`;
const at0031 = mkdtempSync(join(tmpdir(), 'mig0031-'));
const through0034 = mkdtempSync(join(tmpdir(), 'mig0034-'));

beforeAll(async () => {
  await initConfig();
  for (const f of ALL.filter((x) => x < '0032')) copyFileSync(join(MIGRATIONS_DIR, f), join(at0031, f));
  for (const f of ALL.filter((x) => x < '0035')) copyFileSync(join(MIGRATIONS_DIR, f), join(through0034, f));
  await getPool().query(`CREATE SCHEMA "${clean}"`);
  await getPool().query(`CREATE SCHEMA "${corrupt}"`);
});

afterAll(async () => {
  await getPool().query(`DROP SCHEMA IF EXISTS "${clean}" CASCADE`);
  await getPool().query(`DROP SCHEMA IF EXISTS "${corrupt}" CASCADE`);
  rmSync(at0031, { recursive: true, force: true });
  rmSync(through0034, { recursive: true, force: true });
  await closePool();
});

/**
 * Live 0031 rows each re-created CHECK must accept. The replica role keeps the FK triggers out of the
 * way (13's asReplicaSession), so the movement needs no card, user or header behind it; every CHECK
 * still runs.
 */
async function plantLiveRows(schema: string, tag: 'a' | 'b'): Promise<string> {
  const refId = `ref_upg16_${tag}`;
  const pool = getPool();
  const S = (sql: string): string => sql.replaceAll('S.', `"${schema}".`);
  await asReplicaSession(
    pool,
    S(`INSERT INTO S.card_transactions (id, card_id, user_id, kind, network_txn_id, amount_cents, wallet_cents,
                                         suspense_cents, txn_id, ref_id, merchant_name, merchant_mcc)
       VALUES ('ict_0123456789abcde${tag}', 'crd_0123456789abcdef', 'usr_0123456789abcdef', 'force_capture',
               'ntx_${refId}', 1000, 1000, 0, 'txn_${refId}', '${refId}', 'Upgrade Cafe', '5812')`),
  );
  await pool.query(
    S(`INSERT INTO S.card_network_events (provider_event_id, event_type, body_sha256, outcome)
       VALUES ('evt_${refId}', 'clearing', decode(repeat('ab', 32), 'hex'), '{}')`),
  );
  await pool.query(
    S(`INSERT INTO S.disputes (id, source, claimant_user_id, subject_ref_id, subject_txn_id, subject_account_id,
                               amount_cents, reason_code)
       VALUES ('dsp_${refId}', 'customer', 'usr_0123456789abcdef', 'ref_other', 'txn_other', 'acc_other', 100, 'other')`),
  );
  await pool.query(S(`INSERT INTO S.recon_files (id, rail, business_date, s3_key, content_sha256, byte_size)
                      VALUES ('rcf_${refId}', 'bank_ach', '2026-12-01', 'k', repeat('a', 64), 10)`));
  await pool.query(
    S(`INSERT INTO S.recon_records (id, rail, first_file_id, record_sha256, seq_in_file, direction, gross_amount_cents,
                                    net_amount_cents, currency, effective_date, record_type, raw)
       VALUES ('rrd_${refId}', 'bank_ach', 'rcf_${refId}', repeat('b', 64), 0, 'inbound', 100, 100, 'USD',
               '2026-12-01', 'chargeback', '{}')`),
  );
  return refId;
}

async function checks(schema: string): Promise<Array<{ conname: string; convalidated: boolean }>> {
  const { rows } = await getPool().query<{ conname: string; convalidated: boolean }>(
    `SELECT conname, convalidated FROM pg_constraint
      WHERE connamespace = $1::regnamespace AND conname = ANY($2::text[])
      ORDER BY conname`,
    [schema, CHECKS],
  );
  return rows;
}

async function tableExists(schema: string, table: string): Promise<boolean> {
  const { rows } = await getPool().query(`SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2`, [schema, table]);
  return rows.length === 1;
}

describe('upgrading a live 0031 database (split 16 §10 DoD 1)', () => {
  it('0032–0034 apply over live card, dispute and reconciliation rows; every re-created CHECK validates', async () => {
    const first = await migrate({ dir: at0031, schema: clean });
    expect(first.applied.at(-1)).toMatch(/^0031_/);
    await plantLiveRows(clean, 'a');

    const second = await migrate({ dir: through0034, schema: clean });
    expect(second.applied).toEqual(SPLIT_16);
    expect(await checks(clean)).toEqual(CHECKS.map((conname) => ({ conname, convalidated: true })));
    expect(await tableExists(clean, 'card_chargebacks')).toBe(true);

    // The planted rows survived, and the widened CHECK admits the new kind.
    const { rows } = await getPool().query(`SELECT kind FROM "${clean}".card_transactions`);
    expect(rows).toEqual([{ kind: 'force_capture' }]);
    const { rows: markers } = await getPool().query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'disputes' AND column_name IN ('deadline_warned_at', 'window_missed_at')
        ORDER BY 1`,
      [clean],
    );
    expect(markers.map((m) => m.column_name)).toEqual(['deadline_warned_at', 'window_missed_at']);
  });

  it('0033 refuses a database where 10 already reversed a card movement, and leaves it at 0032', async () => {
    await migrate({ dir: at0031, schema: corrupt });
    const refId = await plantLiveRows(corrupt, 'b');
    await asReplicaSession(
      getPool(),
      `INSERT INTO "${corrupt}".reversal_requests
         (id, shape, status, original_ref_id, amount_cents, requires_approval, requested_by_agent_id,
          requested_by_scopes, executed_ref_id, executed_at, expires_at, reason_code)
       VALUES ('rvr_upg16corrupt', 'full_reversal', 'executed', $1, 1000, false, 'agt_0123456789abcdef',
               '{support:reversal:request}', 'ref_upg16reversal', now(), now() + interval '1 day', 'goodwill')`,
      [refId],
    );

    await expect(migrate({ dir: through0034, schema: corrupt })).rejects.toThrow(/0033.*executed reversal rvr_upg16corrupt/s);

    // 0033 ran in one transaction: none of its objects exist and the old CHECK stands.
    const { rows: versions } = await getPool().query<{ version: string }>(
      `SELECT version FROM "${corrupt}".schema_migrations ORDER BY version DESC LIMIT 1`,
    );
    expect(versions[0]?.version).toMatch(/^0032_/);
    expect(await tableExists(corrupt, 'card_chargebacks')).toBe(false);
    const { rows } = await getPool().query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE connamespace = $1::regnamespace AND conname = 'card_transactions_kind_check'`,
      [corrupt],
    );
    expect(rows[0]?.def).not.toContain('chargeback');
  });
});
