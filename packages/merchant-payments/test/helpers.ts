/** Shared fixtures for 07's integration suites. */
import { newId, runWithContext, type Money } from '@app/core';
import { withTransaction } from '@app/db';
import { postEntries } from '@app/ledger';
import { authHeader, type TestDb } from '@app/test-support';
import { railId } from '../../rails/src/ids.ts';

export const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

export interface Payer {
  userId: string;
  walletId: string;
  auth: Record<string, string>;
}

/** Approved user + wallet (+ funds via a real posting), like 05's `party`. */
export async function payer(db: TestDb, opts: { funded?: number; handle?: string } = {}): Promise<Payer> {
  const userId = newId('usr');
  await db.pool.query(`INSERT INTO users (id, handle) VALUES ($1, $2)`, [userId, opts.handle ?? null]);
  await db.pool.query(
    `INSERT INTO kyc_profiles (subject_id, subject_type, status, decided_at, screened_list_version)
     VALUES ($1, 'user', 'approved', now(), 'v-test')`,
    [userId],
  );
  const walletId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [walletId, userId],
  );
  if (opts.funded !== undefined && opts.funded > 0) await fund(walletId, opts.funded);
  return { userId, walletId, auth: authHeader({ userId, scopes: ['wallet:read', 'wallet:write'] }) };
}

export async function fund(walletId: string, cents: number): Promise<void> {
  await run(() =>
    withTransaction(
      (tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: walletId, direction: 'credit', amountCents: cents as Money },
            { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: cents as Money },
          ],
        }),
      { isolation: 'serializable' },
    ),
  );
}

export interface TestMerchant {
  id: string;
  ownerUserId: string;
  payoutAccountId: string;
  auth: Record<string, string>;
}

/** An ACTIVE merchant seeded directly (KYB has its own suite). */
export async function merchant(
  db: TestDb,
  opts: {
    feeBps?: number;
    feeFixedCents?: number;
    status?: string;
    minPayoutCents?: number;
    schedule?: 'daily' | 'weekly' | 'manual';
    fundingSourceId?: string | null;
  } = {},
): Promise<TestMerchant> {
  const ownerUserId = newId('usr');
  await db.pool.query(`INSERT INTO users (id) VALUES ($1)`, [ownerUserId]);
  await db.pool.query(
    `INSERT INTO kyc_profiles (subject_id, subject_type, status, decided_at, screened_list_version)
     VALUES ($1, 'user', 'approved', now(), 'v-test')`,
    [ownerUserId],
  );
  const id = newId('mer');
  const status = opts.status ?? 'active';
  const payoutAccountId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'merchant_payout', $2, 'USD')`,
    [payoutAccountId, id],
  );
  await db.pool.query(
    `INSERT INTO merchants
       (id, owner_user_id, legal_name, display_name, entity_type, mcc, status,
        payout_account_id, payout_funding_source_id, fee_bps, fee_fixed_cents,
        payout_schedule, min_payout_cents)
     VALUES ($1, $2, 'Test LLC', 'Test Shop', 'llc', '5812', $3, $4, $5, $6, $7, $8, $9)`,
    [
      id, ownerUserId, status, payoutAccountId, opts.fundingSourceId ?? null,
      opts.feeBps ?? 250, opts.feeFixedCents ?? 0, opts.schedule ?? 'daily',
      opts.minPayoutCents ?? 100,
    ],
  );
  return {
    id,
    ownerUserId,
    payoutAccountId,
    auth: authHeader({ userId: ownerUserId, scopes: ['merchant:write'] }),
  };
}

/** A verified bank funding source owned by the merchant's owner (payout destination). */
export async function bankFundingSource(db: TestDb, userId: string): Promise<string> {
  const fsId = railId('fs');
  await db.pool.query(
    `INSERT INTO funding_sources (id, user_id, kind, provider, provider_token,
       bank_account_type, institution_name, rdfi_routing, last4, status, verification_method, verified_at)
     VALUES ($1, $2, 'bank', 'aggregator', $3, 'checking', 'First Example Bank', '011000015',
             '6789', 'active', 'instant', now())`,
    [fsId, userId, `agtok_${fsId.slice(3, 27)}`],
  );
  return fsId;
}

/** Zero-sum check for one ref_id, straight off ledger_entries (§9 preamble). */
export async function refSum(db: TestDb, refId: string): Promise<number> {
  const { rows } = await db.pool.query<{ sum: string }>(
    `SELECT coalesce(sum(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0)::text AS sum
       FROM ledger_entries WHERE ref_id = $1`,
    [refId],
  );
  return Number(rows[0]?.sum ?? 0);
}

/** Re-summed (never cached) balance for an account. */
export async function summedBalance(db: TestDb, accountId: string): Promise<number> {
  const { rows } = await db.pool.query<{ sum: string }>(
    `SELECT coalesce(sum(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0)::text AS sum
       FROM ledger_entries WHERE account_id = $1 AND state = 'settled'`,
    [accountId],
  );
  return Number(rows[0]?.sum ?? 0);
}

export const errCode = (j: Record<string, unknown>): string =>
  ((j.error as { code?: string } | undefined)?.code ?? '');

export function makeCall(baseUrl: () => string) {
  return async function call(
    method: string,
    path: string,
    opts: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl()}${path}`, {
      method,
      headers:
        opts.body !== undefined
          ? { 'content-type': 'application/json', ...opts.headers }
          : { ...opts.headers },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
  };
}
