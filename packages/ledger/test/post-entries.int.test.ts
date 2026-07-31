import { newId } from '@app/core';
import { query, TxRolledBack, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AccountNotActiveError,
  AccountNotFoundError,
  CurrencyMismatchError,
  DuplicateLegError,
  InsufficientFundsError,
  InvalidAmountError,
  NotInSerializableTransactionError,
  RefIdAlreadyPostedError,
  UnbalancedPostingError,
} from '../src/index.ts';
import { postEntries } from '../src/post-entries.ts';
import {
  balanceOf,
  cents,
  FEE_REVENUE,
  fundedWallet,
  openAccount,
  resum,
  wholeTableSum,
  withCtx,
} from './helpers.ts';

const db = useTestSchema();

/** Every posting runs SERIALIZABLE — that is `postEntries`' precondition, not a nicety. */
function posting<T>(fn: (tx: Parameters<typeof postEntries>[0]) => Promise<T>): Promise<T> {
  return withCtx(() => withTransaction(fn, { isolation: 'serializable' }));
}

describe('§9.2 postEntries', () => {
  let alice = '';
  let bob = '';

  beforeEach(async () => {
    alice = await fundedWallet(db.pool, 10_000);
    bob = await fundedWallet(db.pool, 10_000);
  });

  describe('shape validation — all before the first INSERT', () => {
    it('rejects fewer than two legs', async () => {
      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [{ accountId: alice, direction: 'debit', amountCents: cents(100) }],
          }),
        ),
      ).rejects.toBeInstanceOf(UnbalancedPostingError);
    });

    it('rejects legs that do not sum to zero', async () => {
      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: alice, direction: 'debit', amountCents: cents(100) },
              { accountId: bob, direction: 'credit', amountCents: cents(101) },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(UnbalancedPostingError);
    });

    it('rejects a zero or negative leg amount', async () => {
      // Money permits negatives (refund fee legs need them) — positivity is 02's own duty,
      // not something the brand gives it.
      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: alice, direction: 'debit', amountCents: cents(0) },
              { accountId: bob, direction: 'credit', amountCents: cents(0) },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(InvalidAmountError);

      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: alice, direction: 'debit', amountCents: cents(-100) },
              { accountId: bob, direction: 'credit', amountCents: cents(-100) },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(InvalidAmountError);
    });

    it('rejects a duplicate (account, direction, state) leg', async () => {
      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: alice, direction: 'debit', amountCents: cents(100) },
              { accountId: alice, direction: 'debit', amountCents: cents(100) },
              { accountId: bob, direction: 'credit', amountCents: cents(200) },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(DuplicateLegError);
    });

    it('allows one account twice when the STATE differs — the settleHold shape', async () => {
      // The duplicate rule is on (account, direction, state), not on account: settleHold
      // legitimately debits the same wallet twice, once released and once settled.
      const refId = newId('ref');
      await posting((tx) =>
        postEntries(tx, {
          refId,
          legs: [
            { accountId: alice, direction: 'credit', amountCents: cents(500), state: 'released' },
            { accountId: bob, direction: 'debit', amountCents: cents(500), state: 'released' },
            { accountId: alice, direction: 'debit', amountCents: cents(500) },
            { accountId: bob, direction: 'credit', amountCents: cents(500) },
          ],
        }),
      );
      const { rows } = await query('SELECT 1 FROM ledger_entries WHERE ref_id = $1', [refId]);
      expect(rows).toHaveLength(4);
    });
  });

  describe('assertions against the locked rows', () => {
    it('rejects an unknown account', async () => {
      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: alice, direction: 'debit', amountCents: cents(100) },
              { accountId: newId('acc'), direction: 'credit', amountCents: cents(100) },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(AccountNotFoundError);
    });

    it('frozen semantics (split 10 D2, re-pinned): plain debit rejected, credit and corrections pass', async () => {
      const frozen = await openAccount(db.pool, 'user_wallet', { status: 'frozen', balance: 10_000 });
      // A plain DEBIT from a frozen account is what a freeze exists to stop.
      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: frozen, direction: 'debit', amountCents: cents(100) },
              { accountId: alice, direction: 'credit', amountCents: cents(100) },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(AccountNotActiveError);
      // An inbound CREDIT passes — the sender's funds are not in question.
      await posting((tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: alice, direction: 'debit', amountCents: cents(100) },
            { accountId: frozen, direction: 'credit', amountCents: cents(100) },
          ],
        }),
      );
      // A correction group (reversesRefId) passes even when it debits the frozen account.
      const original = newId('ref');
      await posting((tx) =>
        postEntries(tx, {
          refId: original,
          legs: [
            { accountId: alice, direction: 'debit', amountCents: cents(50) },
            { accountId: frozen, direction: 'credit', amountCents: cents(50) },
          ],
        }),
      );
      await posting((tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          reversesRefId: original,
          legs: [
            { accountId: frozen, direction: 'debit', amountCents: cents(50) },
            { accountId: alice, direction: 'credit', amountCents: cents(50) },
          ],
        }),
      );
    });

    it('rejects a mixed-currency posting', async () => {
      // Cross-currency is REJECTED, not "unsupported" — the alternative is a silently wrong
      // exchange at 1:1.
      const eur = await openAccount(db.pool, 'user_wallet', { currency: 'EUR', balance: 10_000 });
      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: alice, direction: 'debit', amountCents: cents(100) },
              { accountId: eur, direction: 'credit', amountCents: cents(100) },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(CurrencyMismatchError);
    });

    it('rejects a duplicate refId', async () => {
      const refId = newId('ref');
      await posting((tx) =>
        postEntries(tx, {
          refId,
          legs: [
            { accountId: alice, direction: 'debit', amountCents: cents(100) },
            { accountId: bob, direction: 'credit', amountCents: cents(100) },
          ],
        }),
      );
      // A refId is a caller-chosen causality key, so a second posting of one is a caller
      // bug, not a retry. Retries are M3's job, one layer up.
      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId,
            legs: [
              { accountId: alice, direction: 'debit', amountCents: cents(100) },
              { accountId: bob, direction: 'credit', amountCents: cents(100) },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(RefIdAlreadyPostedError);
    });

    it('throws outside a serializable transaction', async () => {
      await expect(
        withCtx(() =>
          withTransaction((tx) =>
            postEntries(tx, {
              refId: newId('ref'),
              legs: [
                { accountId: alice, direction: 'debit', amountCents: cents(100) },
                { accountId: bob, direction: 'credit', amountCents: cents(100) },
              ],
            }),
          ),
        ),
      ).rejects.toBeInstanceOf(NotInSerializableTransactionError);
    });
  });

  describe('solvency', () => {
    it('asserts POST-STATE available >= 0: landing exactly on zero succeeds', async () => {
      const wallet = await fundedWallet(db.pool, 1_000);
      await posting((tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: wallet, direction: 'debit', amountCents: cents(1_000) },
            { accountId: bob, direction: 'credit', amountCents: cents(1_000) },
          ],
        }),
      );
      expect((await balanceOf(wallet)).balance).toBe(0n);
    });

    it('...and one cent more fails', async () => {
      const wallet = await fundedWallet(db.pool, 1_000);
      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: wallet, direction: 'debit', amountCents: cents(1_001) },
              { accountId: bob, direction: 'credit', amountCents: cents(1_001) },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(InsufficientFundsError);
    });

    it('counts negative pending against available', async () => {
      const wallet = await fundedWallet(db.pool, 1_000);
      await db.pool.query('UPDATE accounts SET pending_cents = -400 WHERE id = $1', [wallet]);
      // available is 600, not 1000.
      await expect(
        posting((tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: wallet, direction: 'debit', amountCents: cents(601) },
              { accountId: bob, direction: 'credit', amountCents: cents(601) },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(InsufficientFundsError);
    });

    it('lets internal accounts go negative', async () => {
      // The whole point: a negative funding_clearing is a number finance wants to see.
      // Asserted as a DELTA — the fixtures fund their wallets through this same account, so
      // an absolute expectation would silently encode how many wallets the suite opened.
      const before = (await balanceOf('acc_funding_clearing_usd')).balance;
      await posting((tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: cents(5_000) },
            { accountId: alice, direction: 'credit', amountCents: cents(5_000) },
          ],
        }),
      );
      expect((await balanceOf('acc_funding_clearing_usd')).balance).toBe(before - 5_000n);
    });
  });

  describe('the write itself', () => {
    it('posts two legs and updates both balance rows in the same transaction', async () => {
      await posting((tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: alice, direction: 'debit', amountCents: cents(2_500) },
            { accountId: bob, direction: 'credit', amountCents: cents(2_500) },
          ],
        }),
      );

      expect((await balanceOf(alice)).balance).toBe(7_500n);
      expect((await balanceOf(bob)).balance).toBe(12_500n);
      // The cache must equal the entries it caches. No window, not a microsecond. Compared
      // against the resum rather than a literal, because that IS the guarantee — a literal
      // would still pass if both drifted together.
      expect(await balanceOf(alice)).toEqual(await resum(alice));
      expect(await balanceOf(bob)).toEqual(await resum(bob));
      expect(await wholeTableSum()).toBe(0n);
    });

    it('posts three legs — 07’s payer/merchant/fee shape', async () => {
      const merchant = await openAccount(db.pool, 'merchant_payout');
      await posting((tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: alice, direction: 'debit', amountCents: cents(1_000) },
            { accountId: merchant, direction: 'credit', amountCents: cents(970) },
            { accountId: FEE_REVENUE, direction: 'credit', amountCents: cents(30) },
          ],
        }),
      );
      expect((await balanceOf(merchant)).balance).toBe(970n);
      expect((await balanceOf(FEE_REVENUE)).balance).toBe(30n);
      expect(await wholeTableSum()).toBe(0n);
    });

    it('returns post-state balances, so the caller needs no extra read', async () => {
      const result = await posting((tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: alice, direction: 'debit', amountCents: cents(1_000) },
            { accountId: bob, direction: 'credit', amountCents: cents(1_000) },
          ],
        }),
      );
      expect(result.get(alice)).toEqual({ balanceCents: 9_000n, pendingCents: 0n });
      expect(result.get(bob)).toEqual({ balanceCents: 11_000n, pendingCents: 0n });
    });

    it('writes pending legs into pending_cents, leaving balance untouched', async () => {
      await posting((tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            {
              accountId: alice,
              direction: 'debit',
              amountCents: cents(3_000),
              state: 'pending_settlement',
            },
            {
              accountId: 'acc_payout_clearing_usd',
              direction: 'credit',
              amountCents: cents(3_000),
              state: 'pending_settlement',
            },
          ],
        }),
      );
      const { balance, pending } = await balanceOf(alice);
      expect(balance).toBe(10_000n);
      expect(pending).toBe(-3_000n); // available drops to 7000
      expect(await balanceOf(alice)).toEqual(await resum(alice));
    });
  });

  describe('atomicity', () => {
    it('rolls back entries, balances AND the outbox row together', async () => {
      const refId = newId('ref');
      const before = await balanceOf(alice);

      // 01's withTransaction wraps a non-AppError in TxRolledBack — "rolled back" is the
      // load-bearing half of that name, and it is what distinguishes this from TxInDoubt.
      const thrown = await posting(async (tx) => {
        await postEntries(tx, {
          refId,
          legs: [
            { accountId: alice, direction: 'debit', amountCents: cents(100) },
            { accountId: bob, direction: 'credit', amountCents: cents(100) },
          ],
        });
        // Anything after a successful posting that fails must take the posting with it.
        throw new Error('caller failed after posting');
      }).then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(thrown).toBeInstanceOf(TxRolledBack);
      expect((thrown as { cause?: Error }).cause?.message).toBe('caller failed after posting');

      const entries = await query('SELECT 1 FROM ledger_entries WHERE ref_id = $1', [refId]);
      expect(entries.rows).toHaveLength(0);
      expect(await balanceOf(alice)).toEqual(before);

      // The outbox row is the one most likely to leak: any design that publishes outside the
      // transaction has a window here, and a window is a phantom event for a posting that
      // never happened.
      const outbox = await query(
        `SELECT 1 FROM outbox_events WHERE aggregate_id = $1 AND type = 'ledger.posted'`,
        [refId],
      );
      expect(outbox.rows).toHaveLength(0);
    });

    it('writes the ledger.posted event inside the transaction', async () => {
      const refId = newId('ref');
      await posting((tx) =>
        postEntries(tx, {
          refId,
          legs: [
            { accountId: alice, direction: 'debit', amountCents: cents(100) },
            { accountId: bob, direction: 'credit', amountCents: cents(100) },
          ],
        }),
      );

      const { rows } = await query<{ type: string; payload: Record<string, unknown> }>(
        'SELECT type, payload FROM outbox_events WHERE aggregate_id = $1',
        [refId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.type).toBe('ledger.posted');
      expect(rows[0]?.payload).toMatchObject({ refId, currency: 'USD' });
      // Integer cents only — no formatted strings, no localized text, no PII beyond ids.
      const legs = (rows[0]?.payload as { legs: { amountCents: unknown }[] }).legs;
      expect(legs).toHaveLength(2);
      for (const leg of legs) expect(Number.isInteger(leg.amountCents)).toBe(true);
    });
  });
});
