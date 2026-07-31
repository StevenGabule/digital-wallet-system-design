/** §9.8 — the by-construction claim. Proof, not configuration review. Split 13 re-runs this. */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { useTestSchema } from '@app/test-support';

const db = useTestSchema();

const LEDGER_TABLES = ['ledger_entries', 'accounts', 'transactions', 'holds'];
const PRIVS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'];

describe('§9.8 the grant matrix', () => {
  it('notifier_rw has NO privilege of any kind on any ledger table', async () => {
    for (const table of LEDGER_TABLES) {
      for (const priv of PRIVS) {
        const { rows } = await db.pool.query<{ ok: boolean }>(
          `SELECT has_table_privilege('notifier_rw', format('%I.%I', current_schema, $1::text), $2) AS ok`,
          [table, priv],
        );
        expect(rows[0]?.ok, `${table} ${priv}`).toBe(false);
      }
    }
  });

  it('read_side_ro can SELECT the ledger and never write it', async () => {
    for (const table of LEDGER_TABLES.filter((t) => t !== 'holds')) {
      const { rows: sel } = await db.pool.query<{ ok: boolean }>(
        `SELECT has_table_privilege('read_side_ro', format('%I.%I', current_schema, $1::text), 'SELECT') AS ok`,
        [table],
      );
      expect(sel[0]?.ok, `${table} SELECT`).toBe(true);
      for (const priv of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
        const { rows } = await db.pool.query<{ ok: boolean }>(
          `SELECT has_table_privilege('read_side_ro', format('%I.%I', current_schema, $1::text), $2) AS ok`,
          [table, priv],
        );
        expect(rows[0]?.ok, `${table} ${priv}`).toBe(false);
      }
    }
  });

  it('an actual ledger INSERT as notifier_rw raises 42501 — proof, not review', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE notifier_rw');
      await expect(
        client.query(
          `INSERT INTO ledger_entries (id, ref_id, account_id, direction, amount_cents, currency, state)
           VALUES ('led_x', 'ref_x', 'acc_x', 'credit', 1, 'USD', 'settled')`,
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('the import fence exists and holds: the notifications tier never imports @app/ledger', () => {
    const eslintConfig = execFileSync('cat', ['eslint.config.js'], {
      cwd: new URL('../../..', import.meta.url).pathname,
      encoding: 'utf8',
    });
    expect(eslintConfig).toContain("files: ['packages/notifications/src/**/*.ts', 'services/notifier/src/**/*.ts']");
    expect(eslintConfig).toContain('the notifications tier is ledger-blind');

    let hits = '';
    try {
      hits = execFileSync(
        'grep',
        ['-rn', '@app/ledger', 'packages/notifications/src', 'services/notifier/src'],
        { cwd: new URL('../../..', import.meta.url).pathname, encoding: 'utf8' },
      );
    } catch {
      /* grep exit 1 = no matches — the pass case */
    }
    expect(hits.trim()).toBe('');
  });
});
