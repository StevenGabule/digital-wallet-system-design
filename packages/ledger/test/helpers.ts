import { Money, newId, runWithContext } from '@app/core';
import { query, SerializationFailure, withTransaction } from '@app/db';
import { ensureChartOfAccounts } from '@app/ledger';
import type { Pool } from 'pg';
import { postEntries } from '../src/post-entries.ts';

export const PAYOUT_CLEARING = 'acc_payout_clearing_usd';
export const FEE_REVENUE = 'acc_fee_revenue_usd';
export const FUNDING_CLEARING = 'acc_funding_clearing_usd';

/**
 * Every direct `postEntries` call needs an ambient RequestContext, because `enqueueEvent`
 * reads the correlation id from it and `outbox_events.correlation_id` is NOT NULL. Under
 * HTTP this is free; in a test it is not, and forgetting it produces a ValidationError that
 * looks nothing like the real cause. See `@app/ledger`'s module docstring.
 */
export async function withCtx<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);
}

export const cents = (n: number): Money => Money.fromCents(n);

/**
 * One bounded re-attempt on retry-budget exhaustion, for SINGLE-TRANSACTION operations
 * ONLY. Exhaustion from one `withTransaction` call means nothing committed, which is what
 * makes a second attempt honest. Wrapping a MULTI-transaction pipeline here is unsound —
 * its earlier transactions survive the later failure, and the re-run collides with its own
 * half-done work (this exact bug shipped briefly: a blanket retry on 11's `run()` re-ran
 * `ingestSettlementFile`, whose committed run-row then raised RunInProgress).
 */
export async function onceMoreOnExhaustion<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof SerializationFailure)) throw e;
    return fn();
  }
}


/**
 * A wallet funded THROUGH THE LEDGER, not by writing a balance directly.
 *
 * The obvious shortcut — `INSERT INTO accounts (..., balance_cents) VALUES (..., 50000)` —
 * creates a balance with no entries behind it, which silently breaks every drift assertion
 * that follows: `balance_cents` is 50000 while the resum is 0, and the test either fails for
 * the wrong reason or, worse, is written to expect the discrepancy. Funding is a real
 * posting from `funding_clearing`, exactly as a top-up would be, so `accounts` and
 * `ledger_entries` agree from the first cent.
 */
export async function fundedWallet(pool: Pool, balance: number): Promise<string> {
  await ensureChartOfAccounts(pool);
  const id = newId('acc');
  await pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency)
     VALUES ($1, 'user_wallet', $2, 'USD')`,
    [id, newId('usr')],
  );

  if (balance > 0) {
    await onceMoreOnExhaustion(() =>
      withCtx(() =>
        withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: FUNDING_CLEARING, direction: 'debit', amountCents: cents(balance) },
              { accountId: id, direction: 'credit', amountCents: cents(balance) },
            ],
          }),
          { isolation: 'serializable' },
        ),
      ),
    );
  }
  return id;
}

export async function openAccount(
  pool: Pool,
  kind: string,
  opts: { balance?: number; status?: string; currency?: string } = {},
): Promise<string> {
  const id = newId('acc');
  await pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency, balance_cents, status)
     VALUES ($1, $2::account_kind, $3, $4, $5, COALESCE($6,'active')::account_status)`,
    [id, kind, newId('usr'), opts.currency ?? 'USD', opts.balance ?? 0, opts.status ?? null],
  );
  return id;
}

export async function balanceOf(accountId: string): Promise<{ balance: bigint; pending: bigint }> {
  const { rows } = await query<{ balance_cents: string; pending_cents: string }>(
    'SELECT balance_cents::text, pending_cents::text FROM accounts WHERE id = $1',
    [accountId],
  );
  return {
    balance: BigInt(rows[0]?.balance_cents ?? '0'),
    pending: BigInt(rows[0]?.pending_cents ?? '0'),
  };
}

/** Ground truth: the entries themselves, which `accounts` is only a cache of. */
export async function resum(accountId: string): Promise<{ balance: bigint; pending: bigint }> {
  const { rows } = await query<{ settled: string; pending: string }>(
    `SELECT COALESCE(SUM(signed_amount_cents) FILTER (WHERE state = 'settled'), 0)::text
              AS settled,
            COALESCE(SUM(signed_amount_cents)
                     FILTER (WHERE state IN ('pending_settlement','released')), 0)::text
              AS pending
       FROM ledger_entries WHERE account_id = $1`,
    [accountId],
  );
  return {
    balance: BigInt(rows[0]?.settled ?? '0'),
    pending: BigInt(rows[0]?.pending ?? '0'),
  };
}

/** The global invariant. Must be exactly 0, always, with no WHERE clause and no tolerance. */
export async function wholeTableSum(): Promise<bigint> {
  const { rows } = await query<{ total: string }>(
    'SELECT COALESCE(SUM(signed_amount_cents), 0)::text AS total FROM ledger_entries',
  );
  return BigInt(rows[0]?.total ?? '0');
}
