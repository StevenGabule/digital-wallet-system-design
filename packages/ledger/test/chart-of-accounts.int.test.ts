import { CHART_OF_ACCOUNTS, ensureChartOfAccounts } from '@app/ledger';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';

/**
 * `CHART_OF_ACCOUNTS` duplicates what `0005_accounts.sql` seeds. The duplication is
 * deliberate — 01's `useTestSchema` truncates seeded rows between tests, so fixtures need a
 * way to put them back — but duplication that can drift is worse than no duplication at all.
 * This is the guard.
 */
describe('chart of accounts', () => {
  const db = useTestSchema();

  it('matches exactly what the migration seeded', async () => {
    // Runs first in this suite, so the migration's own rows are still present and untouched
    // by any truncate.
    const { rows } = await db.pool.query<{ id: string; kind: string }>(
      `SELECT id, kind::text AS kind FROM accounts WHERE owner_id IS NULL ORDER BY id`,
    );
    const expected = [...CHART_OF_ACCOUNTS]
      .map(({ id, kind }) => ({ id, kind: String(kind) }))
      .sort((a, b) => a.id.localeCompare(b.id));

    expect(rows).toEqual(expected);
  });

  it('is idempotent — safe on a fresh schema, after a truncate, and twice in a row', async () => {
    await db.truncateAll();
    await ensureChartOfAccounts(db.pool);
    await ensureChartOfAccounts(db.pool);

    const { rows } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM accounts WHERE owner_id IS NULL`,
    );
    expect(rows[0]?.n).toBe(String(CHART_OF_ACCOUNTS.length));
  });

  it('is safe under CONCURRENT callers — the arbiter-less ON CONFLICT is load-bearing', async () => {
    // Fixtures reach this through Promise.all (fundedWallet in several splits). With an
    // `(id)` arbiter, one of these racers could crash on uq_accounts_singleton instead of
    // no-oping — a raw 23505 out of a helper whose whole job is "make sure it exists".
    await db.truncateAll();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => ensureChartOfAccounts(db.pool)),
    );
    expect(results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);

    const { rows } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM accounts WHERE owner_id IS NULL`,
    );
    expect(rows[0]?.n).toBe(String(CHART_OF_ACCOUNTS.length));
  });

  it('restores accounts that a truncate removed', async () => {
    await db.truncateAll();
    const before = await db.pool.query('SELECT 1 FROM accounts WHERE owner_id IS NULL');
    // The failure mode this whole helper exists for: without it, every posting touching a
    // clearing account from the second test onward dies on a foreign key.
    expect(before.rows).toHaveLength(0);

    await ensureChartOfAccounts(db.pool);
    const after = await db.pool.query('SELECT 1 FROM accounts WHERE owner_id IS NULL');
    expect(after.rows).toHaveLength(CHART_OF_ACCOUNTS.length);
  });
});
