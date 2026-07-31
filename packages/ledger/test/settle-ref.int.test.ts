/**
 * R1's helpers, landed with split 05: settlement and never-settled markers are APPENDED
 * postings under derived refs — entries stay INSERT-immutable in every column.
 */
import { describe, expect, it } from 'vitest';
import { newId, runWithContext, type Money } from '@app/core';
import { withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { ensureChartOfAccounts } from '../src/chart-of-accounts.ts';
import { postEntries } from '../src/post-entries.ts';
import { releasePendingRef, settleRef } from '../src/settle-ref.ts';

const db = useTestSchema();

const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

async function wallet(): Promise<string> {
  const id = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [id, newId('usr')],
  );
  return id;
}

async function pendingPair(walletId: string, amount: number): Promise<string> {
  await ensureChartOfAccounts(db.pool);
  const refId = newId('ref');
  await run(() =>
    withTransaction(
      (tx) =>
        postEntries(tx, {
          refId,
          legs: [
            { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: amount as Money, state: 'pending_settlement' },
            { accountId: walletId, direction: 'credit', amountCents: amount as Money, state: 'pending_settlement' },
          ],
        }),
      { isolation: 'serializable' },
    ),
  );
  return refId;
}

async function walletState(id: string): Promise<{ balance: number; pending: number }> {
  const { rows } = await db.pool.query<{ b: string; p: string }>(
    `SELECT balance_cents::text AS b, pending_cents::text AS p FROM accounts WHERE id = $1`,
    [id],
  );
  return { balance: Number(rows[0]?.b), pending: Number(rows[0]?.p) };
}

describe('settleRef', () => {
  it('advances a pending pair to settled by APPENDING; idempotent on the second call', async () => {
    const w = await wallet();
    const refId = await pendingPair(w, 5_000);
    expect(await walletState(w)).toEqual({ balance: 0, pending: 5_000 });

    const first = await run(() =>
      withTransaction((tx) => settleRef(tx, refId), { isolation: 'serializable' }),
    );
    expect(first).toBe(true);
    expect(await walletState(w)).toEqual({ balance: 5_000, pending: 0 });

    const second = await run(() =>
      withTransaction((tx) => settleRef(tx, refId), { isolation: 'serializable' }),
    );
    expect(second).toBe(false); // nothing open — a re-run is a no-op
    expect(await walletState(w)).toEqual({ balance: 5_000, pending: 0 });

    // Money never changed by edit: the original pending legs are byte-identical.
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM ledger_entries WHERE ref_id = $1 AND state = 'pending_settlement'`,
      [refId],
    );
    expect(rows[0]).toMatchObject({ n: 2 });
  });

  it('releasePendingRef marks never-settled; settleRef afterwards is a no-op', async () => {
    const w = await wallet();
    const refId = await pendingPair(w, 3_000);
    expect(
      await run(() => withTransaction((tx) => releasePendingRef(tx, refId), { isolation: 'serializable' })),
    ).toBe(true);
    expect(await walletState(w)).toEqual({ balance: 0, pending: 0 });
    expect(
      await run(() => withTransaction((tx) => settleRef(tx, refId), { isolation: 'serializable' })),
    ).toBe(false); // the family nets closed: no double-settle after a release
    expect(await walletState(w)).toEqual({ balance: 0, pending: 0 });
  });

  it('reversesRefId is stamped on every leg of a compensating posting', async () => {
    const w = await wallet();
    const refId = await pendingPair(w, 2_000);
    await run(() => withTransaction((tx) => settleRef(tx, refId), { isolation: 'serializable' }));
    const reversal = newId('ref');
    await run(() =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: reversal,
            reversesRefId: refId,
            legs: [
              { accountId: w, direction: 'debit', amountCents: 2_000 as Money },
              { accountId: 'acc_funding_clearing_usd', direction: 'credit', amountCents: 2_000 as Money },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM ledger_entries WHERE ref_id = $1 AND reverses_ref_id = $2`,
      [reversal, refId],
    );
    expect(rows[0]).toMatchObject({ n: 2 });
  });
});
