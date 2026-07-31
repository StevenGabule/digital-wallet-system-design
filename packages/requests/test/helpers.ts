/** Shared fixtures for 08's integration suites. */
import { newId, runWithContext, type Money } from '@app/core';
import { withTransaction } from '@app/db';
import { postEntries } from '@app/ledger';
import { authHeader, type TestDb } from '@app/test-support';

export const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

export interface User {
  userId: string;
  walletId: string;
  handle: string;
  auth: Record<string, string>;
}

let handleSeq = 0;

/** Approved user + wallet + directory-visible handle (+ funds via a real posting). */
export async function user(db: TestDb, opts: { funded?: number; approved?: boolean } = {}): Promise<User> {
  const userId = newId('usr');
  handleSeq += 1;
  const handle = `u${Date.now() % 1e7}x${handleSeq}`;
  await db.pool.query(`INSERT INTO users (id, handle) VALUES ($1, $2)`, [userId, handle]);
  if (opts.approved !== false) {
    await db.pool.query(
      `INSERT INTO kyc_profiles (subject_id, subject_type, status, decided_at, screened_list_version)
       VALUES ($1, 'user', 'approved', now(), 'v-test')`,
      [userId],
    );
  } else {
    await db.pool.query(
      `INSERT INTO kyc_profiles (subject_id, subject_type, status) VALUES ($1, 'user', 'unverified')`,
      [userId],
    );
  }
  const walletId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [walletId, userId],
  );
  if (opts.funded !== undefined && opts.funded > 0) {
    await run(() =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: walletId, direction: 'credit', amountCents: opts.funded as Money },
              { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: opts.funded as Money },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
  }
  return { userId, walletId, handle, auth: authHeader({ userId, scopes: ['wallet:read', 'wallet:write'] }) };
}

export async function balanceOf(db: TestDb, accountId: string): Promise<number> {
  const { rows } = await db.pool.query<{ balance_cents: string }>(
    `SELECT balance_cents::text AS balance_cents FROM accounts WHERE id = $1`,
    [accountId],
  );
  return Number(rows[0]?.balance_cents ?? 0);
}

export async function entryCount(db: TestDb, accountId?: string): Promise<number> {
  const { rows } = accountId === undefined
    ? await db.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ledger_entries`)
    : await db.pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ledger_entries WHERE account_id = $1`,
        [accountId],
      );
  return Number(rows[0]?.n ?? 0);
}

export async function outboxOf(db: TestDb, aggregateId: string): Promise<string[]> {
  const { rows } = await db.pool.query<{ type: string }>(
    `SELECT type FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq`,
    [aggregateId],
  );
  return rows.map((r) => r.type);
}

export const errCode = (j: Record<string, unknown>): string =>
  ((j.error as { code?: string } | undefined)?.code ?? '');
