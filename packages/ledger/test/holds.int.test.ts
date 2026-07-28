import { newId } from '@app/core';
import { query, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claimExpiredHolds,
  HoldExpiredError,
  HoldNotPendingError,
  placeHold,
  RefIdAlreadyPostedError,
  releaseHold,
  settleHold,
} from '../src/index.ts';
import { postEntries } from '../src/post-entries.ts';
import {
  balanceOf,
  cents,
  fundedWallet,
  openAccount,
  PAYOUT_CLEARING,
  resum,
  wholeTableSum,
  withCtx,
} from './helpers.ts';

const db = useTestSchema();

function tx<T>(fn: (t: Parameters<typeof placeHold>[0]) => Promise<T>): Promise<T> {
  return withCtx(() => withTransaction(fn, { isolation: 'serializable' }));
}

const inAnHour = (): Date => new Date(Date.now() + 3_600_000);

describe('§9.4 holds', () => {
  let wallet = '';
  let merchant = '';

  beforeEach(async () => {
    wallet = await fundedWallet(db.pool, 10_000);
    merchant = await openAccount(db.pool, 'merchant_payout');
  });

  describe('placeHold', () => {
    it('reduces available immediately and leaves balance untouched', async () => {
      await tx((t) =>
        placeHold(t, {
          accountId: wallet,
          amountCents: cents(3_000),
          sagaId: newId('sag'),
          expiresAt: inAnHour(),
        }),
      );

      const { balance, pending } = await balanceOf(wallet);
      expect(balance).toBe(10_000n); // untouched — the money has not moved yet
      expect(pending).toBe(-3_000n); // available is now 7000
      expect(await balanceOf(wallet)).toEqual(await resum(wallet));
      expect(await wholeTableSum()).toBe(0n);
    });

    it('refuses a hold the wallet cannot afford', async () => {
      await expect(
        tx((t) =>
          placeHold(t, {
            accountId: wallet,
            amountCents: cents(10_001),
            sagaId: newId('sag'),
            expiresAt: inAnHour(),
          }),
        ),
      ).rejects.toMatchObject({ code: 'insufficient_funds' });

      // And no orphan holds row pointing at legs that were never written.
      const holds = await query('SELECT 1 FROM holds');
      expect(holds.rows).toHaveLength(0);
    });

    it('is idempotent on sagaId — a retry reserves once, not twice', async () => {
      const sagaId = newId('sag');
      const first = await tx((t) =>
        placeHold(t, {
          accountId: wallet,
          amountCents: cents(2_000),
          sagaId,
          expiresAt: inAnHour(),
        }),
      );
      const second = await tx((t) =>
        placeHold(t, {
          accountId: wallet,
          amountCents: cents(2_000),
          sagaId,
          expiresAt: inAnHour(),
        }),
      );

      expect(second.id).toBe(first.id);
      // 05 retries after timeouts it cannot distinguish from failures; a second reservation
      // of the same money is the bug uq_holds_saga exists to prevent.
      expect((await balanceOf(wallet)).pending).toBe(-2_000n);
      const holds = await query('SELECT 1 FROM holds');
      expect(holds.rows).toHaveLength(1);
    });

    it('rejects expiresAt in the past or beyond 7 days', async () => {
      await expect(
        tx((t) =>
          placeHold(t, {
            accountId: wallet,
            amountCents: cents(100),
            sagaId: newId('sag'),
            expiresAt: new Date(Date.now() - 1_000),
          }),
        ),
      ).rejects.toBeInstanceOf(HoldExpiredError);

      await expect(
        tx((t) =>
          placeHold(t, {
            accountId: wallet,
            amountCents: cents(100),
            sagaId: newId('sag'),
            expiresAt: new Date(Date.now() + 8 * 24 * 3_600_000),
          }),
        ),
      ).rejects.toBeInstanceOf(HoldExpiredError);
    });
  });

  describe('settleHold', () => {
    async function held(amount = 3_000): Promise<string> {
      const hold = await tx((t) =>
        placeHold(t, {
          accountId: wallet,
          amountCents: cents(amount),
          sagaId: newId('sag'),
          expiresAt: inAnHour(),
        }),
      );
      return hold.id;
    }

    it('posts four balanced legs and zeroes pending', async () => {
      const holdId = await held();
      await tx((t) => settleHold(t, holdId, { counterpartyAccountId: merchant }));

      const { balance, pending } = await balanceOf(wallet);
      expect(balance).toBe(7_000n); // the money actually moved
      expect(pending).toBe(0n); // pending returns to zero with no sweep, no mutation
      expect((await balanceOf(merchant)).balance).toBe(3_000n);

      const legs = await query(`SELECT 1 FROM ledger_entries WHERE ref_id = $1`, [
        `ref_${holdId}_settle`,
      ]);
      expect(legs.rows).toHaveLength(4);
      expect(await balanceOf(wallet)).toEqual(await resum(wallet));
      expect(await wholeTableSum()).toBe(0n);
    });

    it('writes four legs even when the counterparty IS payout_clearing', async () => {
      // No short-circuit, deliberately: a special case in the settle path is the kind of
      // clever that costs a cent.
      const holdId = await held();
      await tx((t) => settleHold(t, holdId, { counterpartyAccountId: PAYOUT_CLEARING }));
      const legs = await query('SELECT 1 FROM ledger_entries WHERE ref_id = $1', [
        `ref_${holdId}_settle`,
      ]);
      expect(legs.rows).toHaveLength(4);
      expect(await wholeTableSum()).toBe(0n);
    });

    it('is a no-op on an already-settled hold', async () => {
      const holdId = await held();
      await tx((t) => settleHold(t, holdId, { counterpartyAccountId: merchant }));
      const after = await balanceOf(wallet);

      await tx((t) => settleHold(t, holdId, { counterpartyAccountId: merchant }));
      expect(await balanceOf(wallet)).toEqual(after);
    });

    it("throws HoldNotPendingError('released') on a released hold", async () => {
      const holdId = await held();
      await tx((t) => releaseHold(t, holdId, 'changed_mind'));

      // Not an idempotency failure — a real state conflict 05 must branch on. A hold that
      // expired out from under a saga is a compensation trigger, not a retry.
      await expect(
        tx((t) => settleHold(t, holdId, { counterpartyAccountId: merchant })),
      ).rejects.toMatchObject({ code: 'hold_not_pending', details: { state: 'released' } });
    });
  });

  describe('releaseHold', () => {
    async function held(): Promise<string> {
      const hold = await tx((t) =>
        placeHold(t, {
          accountId: wallet,
          amountCents: cents(4_000),
          sagaId: newId('sag'),
          expiresAt: inAnHour(),
        }),
      );
      return hold.id;
    }

    it('restores available and leaves balance untouched', async () => {
      const holdId = await held();
      await tx((t) => releaseHold(t, holdId, 'cancelled'));

      const { balance, pending } = await balanceOf(wallet);
      expect(balance).toBe(10_000n); // never moved
      expect(pending).toBe(0n);
      expect(await balanceOf(wallet)).toEqual(await resum(wallet));
      expect(await wholeTableSum()).toBe(0n);
    });

    it('is a no-op on an already-released hold', async () => {
      const holdId = await held();
      await tx((t) => releaseHold(t, holdId, 'cancelled'));
      await tx((t) => releaseHold(t, holdId, 'cancelled again'));

      const legs = await query('SELECT 1 FROM ledger_entries WHERE ref_id = $1', [
        `ref_${holdId}_release`,
      ]);
      expect(legs.rows).toHaveLength(2);
    });

    it("throws HoldNotPendingError('settled') on a settled hold", async () => {
      const holdId = await held();
      await tx((t) => settleHold(t, holdId, { counterpartyAccountId: merchant }));
      await expect(tx((t) => releaseHold(t, holdId, 'too late'))).rejects.toBeInstanceOf(
        HoldNotPendingError,
      );
    });

    it('cannot be resolved twice through a hand-crafted refId', async () => {
      // The resolving refId is DERIVED, so even a caller that has lost its bookkeeping and
      // reconstructs the posting by hand trips the duplicate guard under the row lock.
      const holdId = await held();
      await tx((t) => releaseHold(t, holdId, 'cancelled'));

      await expect(
        tx((t) =>
          postEntries(t, {
            refId: `ref_${holdId}_release`,
            legs: [
              { accountId: wallet, direction: 'credit', amountCents: cents(4_000), state: 'released' },
              {
                accountId: PAYOUT_CLEARING,
                direction: 'debit',
                amountCents: cents(4_000),
                state: 'released',
              },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(RefIdAlreadyPostedError);
    });
  });

  describe('expiry sweeping', () => {
    async function expiredHold(): Promise<string> {
      const hold = await tx((t) =>
        placeHold(t, {
          accountId: wallet,
          amountCents: cents(1_500),
          sagaId: newId('sag'),
          expiresAt: new Date(Date.now() + 60_000),
        }),
      );
      // Backdate through the DB rather than by placing an already-expired hold, which
      // placeHold correctly refuses.
      await db.pool.query(`UPDATE holds SET expires_at = now() - interval '1 minute' WHERE id = $1`, [
        hold.id,
      ]);
      return hold.id;
    }

    it('releases expired pending holds with reason "expired"', async () => {
      const holdId = await expiredHold();

      const claimed = await tx((t) => claimExpiredHolds(t));
      expect(claimed).toContain(holdId);
      // Each id is released in its OWN transaction, so one poison hold cannot stall a batch.
      for (const id of claimed) await tx((t) => releaseHold(t, id, 'expired'));

      const { rows } = await query<{ state: string; release_reason: string }>(
        'SELECT state::text, release_reason FROM holds WHERE id = $1',
        [holdId],
      );
      expect(rows[0]).toEqual({ state: 'released', release_reason: 'expired' });
      expect((await balanceOf(wallet)).pending).toBe(0n);
    });

    it('ignores unexpired holds', async () => {
      const hold = await tx((t) =>
        placeHold(t, {
          accountId: wallet,
          amountCents: cents(500),
          sagaId: newId('sag'),
          expiresAt: inAnHour(),
        }),
      );
      expect(await tx((t) => claimExpiredHolds(t))).not.toContain(hold.id);
    });

    it('uses the DATABASE clock — an hour of app-clock skew changes nothing', async () => {
      // A hold expiry compared against an app clock is a cross-host skew bug that presents
      // as money. Skewing the process clock forward must NOT expire a live hold.
      const hold = await tx((t) =>
        placeHold(t, {
          accountId: wallet,
          amountCents: cents(500),
          sagaId: newId('sag'),
          expiresAt: new Date(Date.now() + 600_000), // 10 minutes out
        }),
      );

      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(Date.now() + 3_600_000)); // app thinks an hour passed
        expect(await tx((t) => claimExpiredHolds(t))).not.toContain(hold.id);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a concurrent settle and sweep resolve the hold exactly once', async () => {
      const holdId = await expiredHold();

      const results = await Promise.allSettled([
        tx((t) => settleHold(t, holdId, { counterpartyAccountId: merchant })),
        tx(async (t) => {
          const ids = await claimExpiredHolds(t);
          for (const id of ids) await releaseHold(t, id, 'expired');
        }),
      ]);
      // SKIP LOCKED means the loser does not see the row this tick; releaseHold's own state
      // check under FOR UPDATE is the second net. Either order is legal — what must not
      // happen is both resolutions landing.
      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);

      const { rows } = await query<{ state: string; n: string }>(
        `SELECT state::text, (SELECT count(*)::text FROM ledger_entries
                               WHERE ref_id IN ($2, $3)) AS n
           FROM holds WHERE id = $1`,
        [holdId, `ref_${holdId}_settle`, `ref_${holdId}_release`],
      );
      expect(['settled', 'released']).toContain(rows[0]?.state);
      // Exactly ONE resolution posted: 4 legs if settled, 2 if released — never 6.
      expect(['2', '4']).toContain(rows[0]?.n);
      expect((await balanceOf(wallet)).pending).toBe(0n);
      expect(await wholeTableSum()).toBe(0n);
    }, 60_000);
  });
});
