import type { AccountKind } from './types.ts';

/**
 * §3.4's chart of accounts — the four internal singletons, with deterministic ids so
 * migrations, tests and support tooling reference them without a lookup.
 *
 * WHY THIS EXISTS AS CODE AS WELL AS SQL. `0005_accounts.sql` seeds these rows, but 01's
 * `useTestSchema` TRUNCATEs every table except `schema_migrations` between tests — so
 * migration-seeded reference data is gone by the second test in any suite. Every split that
 * posts to a clearing account (02, 05, 07, 10, 11) would otherwise hit a foreign-key
 * violation that looks like a bug in the posting code rather than in the fixture.
 *
 * `chart-of-accounts.int.test.ts` asserts this list and the migration's INSERT agree, so the
 * duplication cannot drift silently.
 */
export const CHART_OF_ACCOUNTS: readonly {
  readonly id: string;
  readonly kind: AccountKind;
}[] = [
  { id: 'acc_funding_clearing_usd', kind: 'funding_clearing' },
  { id: 'acc_payout_clearing_usd', kind: 'payout_clearing' },
  { id: 'acc_fee_revenue_usd', kind: 'fee_revenue' },
  { id: 'acc_suspense_usd', kind: 'suspense' },
];

/** The narrowest shape both `pg.Pool` and `@app/db`'s `Tx` satisfy. */
export interface Queryable {
  query(text: string, params?: readonly unknown[]): Promise<unknown>;
}

/**
 * Idempotent: safe to call on a fresh schema, after a truncate, or twice in a row.
 *
 * Deliberately NOT called from library code on a hot path — the migration seeds production.
 * This is for test fixtures and for a bootstrap that has just truncated.
 */
export async function ensureChartOfAccounts(q: Queryable): Promise<void> {
  for (const { id, kind } of CHART_OF_ACCOUNTS) {
    await q.query(
      `INSERT INTO accounts (id, kind, owner_id, currency)
       VALUES ($1, $2::account_kind, NULL, 'USD')
       ON CONFLICT (id) DO NOTHING`,
      [id, kind],
    );
  }
}
