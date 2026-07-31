/** Shared fixtures for 10's integration suites. */
import { newId, runWithContext, type Money } from '@app/core';
import type { Principal } from '@app/auth';
import { withTransaction } from '@app/db';
import { postEntries } from '@app/ledger';
import type { TestDb } from '@app/test-support';

export const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

export const agent = (scopes: string[] = ['support:reversal:request', 'support:reversal:approve', 'support:freeze:write', 'support:dispute:write', 'support:dispute:read']): Principal => ({
  userId: newId('agt'),
  scopes,
});

export interface Wallet {
  userId: string;
  walletId: string;
}

export async function wallet(db: TestDb, funded = 0, kind: 'user_wallet' | 'merchant_payout' = 'user_wallet'): Promise<Wallet> {
  const userId = newId(kind === 'user_wallet' ? 'usr' : 'mer');
  if (kind === 'user_wallet') await db.pool.query(`INSERT INTO users (id) VALUES ($1)`, [userId]);
  const walletId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, $2, $3, 'USD')`,
    [walletId, kind, userId],
  );
  if (funded > 0) {
    await run(() =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: walletId, direction: 'credit', amountCents: funded as Money },
              { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: funded as Money },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
  }
  return { userId, walletId };
}

/** A merchant-payment-shaped original: payer debit T / merchant credit net / fee credit. */
export async function originalPayment(
  db: TestDb,
  payer: Wallet,
  merchant: Wallet,
  totalCents: number,
  feeCents: number,
): Promise<{ refId: string; txnId: string }> {
  const refId = newId('ref');
  const txnId = newId('txn');
  await run(() =>
    withTransaction(
      async (tx) => {
        await postEntries(tx, {
          refId,
          legs: [
            { accountId: payer.walletId, direction: 'debit', amountCents: totalCents as Money },
            { accountId: merchant.walletId, direction: 'credit', amountCents: (totalCents - feeCents) as Money },
            ...(feeCents > 0
              ? [{ accountId: 'acc_fee_revenue_usd', direction: 'credit' as const, amountCents: feeCents as Money }]
              : []),
          ],
        });
        await tx.query(
          `INSERT INTO transactions (id, type, status, initiator_id, counterparty_id, amount_cents, currency, ref_id)
           VALUES ($1, 'merchant_payment', 'completed', $2, $3, $4, 'USD', $5)`,
          [txnId, payer.userId, merchant.userId, totalCents, refId],
        );
      },
      { isolation: 'serializable' },
    ),
  );
  return { refId, txnId };
}

export async function balanceOf(db: TestDb, accountId: string): Promise<number> {
  const { rows } = await db.pool.query<{ b: string }>(
    `SELECT balance_cents::text AS b FROM accounts WHERE id = $1`,
    [accountId],
  );
  return Number(rows[0]?.b ?? 0);
}

export async function ledgerSum(db: TestDb): Promise<number> {
  const { rows } = await db.pool.query<{ s: string }>(
    `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0)::text AS s
       FROM ledger_entries`,
  );
  return Number(rows[0]?.s ?? 0);
}

export const codeOf = (r: PromiseSettledResult<unknown>): string =>
  r.status === 'rejected' ? ((r.reason as { code?: string }).code ?? String(r.reason)) : 'ok';
