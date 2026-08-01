/**
 * M6 §6.2 — the no-PAN schema test. Walks EVERY table in the live schema, including tables
 * owned by other splits and tables that did not exist when this test was written. Prints
 * the full inventory on failure so "new column" and "new hole" are distinguishable.
 */
import { describe, expect, it } from 'vitest';
import { useTestSchema } from '@app/test-support';
import { containsLuhnValidPan, luhnValid } from '../src/pan-guard.ts';
import { PAN_ALLOWLIST } from './pan-allowlist.ts';

const db = useTestSchema();

// `pan` is token-bound: 'span_id' is a Fastify-era false positive; 'pan', 'card_pan' and
// 'pan_last4' still match. The negative control below keeps this regex honest.
const NAME_DENYLIST = /(^|_)pan(_|$)|card_?num|cc_?num|cvv|cvc|track[12]|account_?number|acct_?num/i;

interface ColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  character_maximum_length: number | null;
  domain_name: string | null;
  checks: string | null;
  is_fk: boolean;
}

async function columnInventory(): Promise<ColumnRow[]> {
  // Parallel suites DROP their schemas mid-run, and pg_get_constraintdef may be evaluated
  // before the schema filter prunes a foreign row — "could not open relation" is a benign
  // catalog race, retried; any other error propagates.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await columnInventoryOnce();
    } catch (e) {
      if (attempt < 5 && String(e).includes('could not open relation')) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      throw e;
    }
  }
}

async function columnInventoryOnce(): Promise<ColumnRow[]> {
  // Partitions are excluded: a partition clones its parent's CHECKs, so the parent row is
  // the decision and listing every monthly partition would be noise.
  const { rows } = await db.pool.query<ColumnRow>(
    // The MATERIALIZED fence: collect OUR schema's constraint OIDs before any
    // pg_get_constraintdef call, so the function never touches an OID a parallel suite's
    // DROP SCHEMA can vaporize mid-scan.
    `WITH cons AS MATERIALIZED (
       SELECT con.oid, rel.relname
         FROM pg_constraint con
         JOIN pg_class rel ON rel.oid = con.conrelid
         JOIN pg_namespace ns ON ns.oid = rel.relnamespace
        WHERE ns.nspname = current_schema() AND con.contype = 'c'
     )
     SELECT c.table_name, c.column_name, c.data_type, c.character_maximum_length, c.domain_name,
            (SELECT string_agg(pg_get_constraintdef(cons.oid), ' | ')
               FROM cons
              WHERE cons.relname = c.table_name
                AND pg_get_constraintdef(cons.oid) ILIKE '%' || c.column_name || '%') AS checks,
            EXISTS (
              SELECT 1 FROM pg_constraint fk
               JOIN pg_class rel ON rel.oid = fk.conrelid
               JOIN pg_namespace ns ON ns.oid = rel.relnamespace
               JOIN pg_attribute att ON att.attrelid = fk.conrelid AND att.attnum = ANY (fk.conkey)
              WHERE fk.contype = 'f' AND rel.relname = c.table_name
                AND ns.nspname = c.table_schema AND att.attname = c.column_name
            ) AS is_fk
       FROM information_schema.columns c
       JOIN pg_class pc ON pc.relname = c.table_name
       JOIN pg_namespace pn ON pn.oid = pc.relnamespace AND pn.nspname = c.table_schema
      WHERE c.table_schema = current_schema() AND NOT pc.relispartition
        AND pc.relkind IN ('r', 'p')
      ORDER BY c.table_name, c.column_name`,
  );
  return rows;
}

/**
 * Rule 2 — "cannot hold a PAN": numeric/boolean/temporal/uuid/bytea, short char/varchar,
 * `token_ref`, enum types, or an anchored CHECK whose literal prefix a bare digit run
 * cannot satisfy (e.g. `^usr_`, `^\+`, `^R`).
 */
function cannotHoldPan(col: ColumnRow): boolean {
  const safeTypes = new Set([
    'bigint', 'integer', 'smallint', 'numeric', 'boolean', 'bytea', 'date',
    'timestamp with time zone', 'timestamp without time zone', 'uuid', 'USER-DEFINED',
  ]);
  if (safeTypes.has(col.data_type)) return true;
  if (col.domain_name === 'token_ref') return true;
  if (
    (col.data_type === 'character' || col.data_type === 'character varying') &&
    col.character_maximum_length !== null &&
    col.character_maximum_length <= 12
  ) {
    return true;
  }
  // A foreign key can only hold values that exist in its target — which carries its own
  // classification. An FK to a prefix-CHECKed id cannot hold a PAN.
  if (col.is_fk) return true;
  const checks = col.checks ?? '';
  // Enum-style CHECK: value must be one of a fixed word list.
  if (new RegExp(`${col.column_name}[^|]*= ANY \\(ARRAY\\[`).test(checks)) return true;
  // Anchored regex with a non-digit literal prefix: '^usr_', '^\+', '^R', '^[a-z]…'.
  const anchored = checks.match(new RegExp(`${col.column_name}[^|]*~ '(\\^[^']{1,20})'?`));
  if (anchored !== null) {
    const prefix = anchored[1] ?? '';
    if (/^\^(\\?\+|[A-Za-z]|\[a-z)/.test(prefix)) return true;
  }
  // LIKE 'prefix\_%' (pg renders ~~): a non-digit literal prefix a bare PAN cannot carry.
  const like = checks.match(new RegExp(`${col.column_name}[^|]*~~ '([^']{1,20})'`));
  if (like !== null && /^[A-Za-z]/.test(like[1] ?? '')) return true;
  return false;
}

describe('the no-PAN schema walk (M6)', () => {
  it('the name denylist catches real PAN names and not span ids (regex control)', () => {
    for (const bad of ['pan', 'card_pan', 'pan_last4', 'cardnum', 'cvv2']) {
      expect(NAME_DENYLIST.test(bad), bad).toBe(true);
    }
    for (const fine of ['span_id', 'parent_span_id', 'expander', 'panel_id']) {
      expect(NAME_DENYLIST.test(fine), fine).toBe(false);
    }
  });

  it('no column in the live schema can hold a PAN', async () => {
    const inventory = await columnInventory();
    expect(inventory.length).toBeGreaterThan(100); // vacuity guard: the walk saw the schema

    const denied: string[] = [];
    const unlisted: string[] = [];
    for (const col of inventory) {
      const key = `${col.table_name}.${col.column_name}`;
      if (NAME_DENYLIST.test(col.column_name)) {
        denied.push(key); // immediate fail, no allow-list escape
        continue;
      }
      if (cannotHoldPan(col)) continue;
      if (!['text', 'character varying', 'jsonb'].includes(col.data_type)) continue;
      const entry = PAN_ALLOWLIST.find(
        (e) => e.table === col.table_name && e.column === col.column_name,
      );
      if (entry === undefined) {
        unlisted.push(`${key} (${col.data_type})`);
        continue;
      }
      // jsonb additionally requires a contains_pan_like CHECK or an explicit panGuard.
      if (col.data_type === 'jsonb' && !entry.guardedBy.includes('panGuard')) {
        if (!(col.checks ?? '').includes('contains_pan_like')) {
          unlisted.push(`${key} (jsonb without contains_pan_like or panGuard)`);
        }
      }
    }
    expect(denied, `columns with PAN-suggesting names:\n${denied.join('\n')}`).toHaveLength(0);
    expect(
      unlisted,
      `columns that could hold a PAN and are not allow-listed:\n${unlisted.join('\n')}`,
    ).toHaveLength(0);
  });

  it('pan allow-list entries all carry a written reason and a named guard', () => {
    for (const entry of PAN_ALLOWLIST) {
      expect(entry.reason.trim().length, `${entry.table}.${entry.column}`).toBeGreaterThan(10);
      expect(entry.guardedBy.trim().length, `${entry.table}.${entry.column}`).toBeGreaterThan(2);
    }
  });

  it('adding an unconstrained text column fails the walk (the test CAN fail)', async () => {
    await db.pool.query(`CREATE TABLE pan_probe (v text)`);
    try {
      const inventory = await columnInventory();
      const probe = inventory.find((c) => c.table_name === 'pan_probe');
      expect(probe).toBeDefined();
      expect(cannotHoldPan(probe as ColumnRow)).toBe(false);
      expect(
        PAN_ALLOWLIST.some((e) => e.table === 'pan_probe'),
      ).toBe(false);
    } finally {
      await db.pool.query(`DROP TABLE pan_probe`);
    }
  });

  it('token_ref rejects a bare PAN; roe_no_pan rejects a PAN in payload but not a trace number', async () => {
    await expect(
      db.pool.query(`SELECT '4111111111111111'::token_ref`),
    ).rejects.toThrow(/token_ref_shape/);
    await expect(db.pool.query(`SELECT 'agtok_abc12345'::token_ref`)).resolves.toBeDefined();

    // A 16-digit PAN in a non-excluded payload key violates the CHECK…
    const insert = (payload: Record<string, unknown>) =>
      db.pool.query(
        `INSERT INTO rail_operation_events (rail_op_id, provider_event_id, event_type, occurred_at, payload)
         SELECT o.id, 'evt_probe_' || floor(random() * 1e9)::text, 'probe', now(), $1
           FROM rail_operations o LIMIT 1`,
        [JSON.stringify(payload)],
      );
    // Need one rail op to attach to; fabricate the minimum legal row.
    await db.pool.query(
      `INSERT INTO funding_sources (id, user_id, kind, provider, provider_token, card_brand,
         last4, exp_month, exp_year, status, verification_method, verified_at)
       VALUES ('fs_00000000000000000000000000', 'usr_x', 'card', 'card_processor',
               'cptok_probe0001', 'visa', '4242', 1, 2030, 'active', 'none', now())`,
    );
    await db.pool.query(
      `INSERT INTO rail_operations (id, rail, kind, funding_source_id, user_id,
         rail_idempotency_key, amount_cents, status, token_ref, last4, network_reference_id)
       VALUES ('rop_00000000000000000000000000', 'card', 'card_auth',
               'fs_00000000000000000000000000', 'usr_x', 'probe', 100, 'authorized',
               'cptok_probe0001', '4242', 'nriprobe0001')`,
    );
    await expect(insert({ memo: '4111111111111111' })).rejects.toThrow(/roe_no_pan/);
    // …while a 15-digit trace number in an excluded key inserts fine.
    await expect(insert({ traceNumber: '021000029999999' })).resolves.toBeDefined();
  });

  it('the Luhn helpers agree with the sweep contract', () => {
    expect(luhnValid('4111111111111111')).toBe(true);
    expect(luhnValid('4111111111111112')).toBe(false);
    expect(containsLuhnValidPan('pay 4111-1111-1111-1111 please')).toBe(true);
    expect(containsLuhnValidPan('trace 4111111111111112x')).toBe(false); // not Luhn-valid
  });

  it('live-data sweep: no row in any text column contains a Luhn-valid 13-19 digit run', async () => {
    const inventory = (await columnInventory()).filter((c) =>
      ['text', 'character varying', 'jsonb'].includes(c.data_type),
    );
    // Machine-written hash hex is the one legitimate source of long digit runs: a sha256
    // can embed a Luhn-valid 13–19 digit substring by chance (first observed on a
    // migration checksum). Never client-supplied, never a PAN.
    const HASH_HEX_COLUMNS = new Set(['schema_migrations.checksum']);
    const hits: string[] = [];
    for (const col of inventory) {
      if (HASH_HEX_COLUMNS.has(`${col.table_name}.${col.column_name}`)) continue;
      const { rows } = await db.pool.query<{ v: string | null }>(
        `SELECT "${col.column_name}"::text AS v FROM "${col.table_name}"
          WHERE "${col.column_name}" IS NOT NULL LIMIT 500`,
      );
      for (const row of rows) {
        if (row.v !== null && containsLuhnValidPan(row.v)) {
          hits.push(`${col.table_name}.${col.column_name}`);
          break;
        }
      }
    }
    expect(hits, `Luhn-valid runs found in: ${hits.join(', ')}`).toHaveLength(0);
  });
});
