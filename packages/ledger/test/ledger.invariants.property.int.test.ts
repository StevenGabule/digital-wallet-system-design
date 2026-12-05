import { newId } from '@app/core';
import { query, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import {
  findDrift,
  placeHold,
  releaseHold,
  settleHold,
  wholeLedgerSum,
} from '../src/index.ts';
import { postEntries } from '../src/post-entries.ts';
import { cents, fundedWallet, openAccount, PAYOUT_CLEARING, withCtx } from './helpers.ts';

/**
 * §9.8. A random sequence of VALID operations, then the five invariants that must hold no
 * matter what order they landed in.
 *
 * Deterministic by construction: a seeded LCG rather than Math.random, so a failure is
 * reproducible from the seed printed in the assertion message. A property test you cannot
 * replay is a rumour.
 */
const SEED = 0x5eed_1234;

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    // Numerical Recipes LCG. Not cryptographic — it only has to be reproducible.
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

const db = useTestSchema();

function tx<T>(fn: (t: Parameters<typeof postEntries>[0]) => Promise<T>): Promise<T> {
  return withCtx(() => withTransaction(fn, { isolation: 'serializable' }));
}

describe('§9.8 ledger invariants under a random operation sequence', () => {
  it('holds all five invariants after 500 mixed operations', async () => {
    const rng = makeRng(SEED);
    const pick = <T>(xs: T[]): T => xs[Math.floor(rng() * xs.length)] as T;

    const wallets: string[] = [];
    for (let i = 0; i < 6; i += 1) wallets.push(await fundedWallet(db.pool, 100_000));
    const merchants: string[] = [];
    for (let i = 0; i < 2; i += 1) merchants.push(await openAccount(db.pool, 'merchant_payout'));

    const openHolds: string[] = [];
    let applied = 0;
    // Exact leg accounting per applied op, so invariant 5 below can assert EQUALITY.
    let expectedLegs = 0;

    for (let step = 0; step < 500; step += 1) {
      const amount = Math.floor(rng() * 200) + 1;
      const roll = rng();
      let legsThisOp = 0;

      try {
        if (roll < 0.45) {
          // transfer
          const from = pick(wallets);
          const to = pick([...wallets, ...merchants]);
          if (from === to) continue;
          await tx((t) =>
            postEntries(t, {
              refId: newId('ref'),
              legs: [
                { accountId: from, direction: 'debit', amountCents: cents(amount) },
                { accountId: to, direction: 'credit', amountCents: cents(amount) },
              ],
            }),
          );
          legsThisOp = 2;
        } else if (roll < 0.6) {
          // three-leg fee posting — 07's shape
          const from = pick(wallets);
          const merchant = pick(merchants);
          const fee = Math.max(1, Math.floor(amount / 10));
          await tx((t) =>
            postEntries(t, {
              refId: newId('ref'),
              legs: [
                { accountId: from, direction: 'debit', amountCents: cents(amount + fee) },
                { accountId: merchant, direction: 'credit', amountCents: cents(amount) },
                { accountId: 'acc_fee_revenue_usd', direction: 'credit', amountCents: cents(fee) },
              ],
            }),
          );
          legsThisOp = 3;
        } else if (roll < 0.8) {
          const hold = await tx((t) =>
            placeHold(t, {
              accountId: pick(wallets),
              amountCents: cents(amount),
              sagaId: newId('sag'),
              expiresAt: new Date(Date.now() + 3_600_000),
            }),
          );
          openHolds.push(hold.id);
          legsThisOp = 2;
        } else if (openHolds.length > 0 && roll < 0.9) {
          const id = openHolds.splice(Math.floor(rng() * openHolds.length), 1)[0] ?? '';
          await tx((t) => settleHold(t, id, { counterpartyAccountId: pick(merchants) }));
          legsThisOp = 4;
        } else if (openHolds.length > 0) {
          const id = openHolds.splice(Math.floor(rng() * openHolds.length), 1)[0] ?? '';
          await tx((t) => releaseHold(t, id, 'property-test'));
          legsThisOp = 2;
        } else {
          continue;
        }
        applied += 1;
        expectedLegs += legsThisOp;
      } catch (e) {
        // Insufficient funds is a legal outcome of a random sequence; anything else is not.
        const code = (e as { code?: string }).code;
        if (code !== 'insufficient_funds') throw e;
      }
    }

    // The sequence must have actually done something, or every invariant below is vacuous.
    expect(applied, `seed ${SEED} applied too few operations`).toBeGreaterThan(200);

    // 1. The whole table sums to exactly zero. No WHERE clause, no tolerance.
    expect(await wholeLedgerSum(), `seed ${SEED}`).toBe(0n);

    // 2. Every account's materialized pair equals its resum.
    expect(await findDrift(), `seed ${SEED}`).toEqual([]);

    // 3. No user_wallet or merchant_payout ever went negative — verified by REPLAYING the
    //    entries in COMMIT order, not by trusting the final balance. A final balance of
    //    zero is consistent with having dipped negative and recovered.
    //    A posting is ATOMIC: its legs commit together, so the invariant only exists at
    //    posting BOUNDARIES. Replaying leg by leg with random `led_` ids as the tiebreak
    //    would interleave a group's own legs (a settle debit before its pending-release
    //    mirror) and flag a mid-transaction state no reader can ever observe.
    //    Order by the writing transaction's id (xmin), not created_at: created_at is now(),
    //    the transaction's START read off the wall clock, and a clock step backwards between
    //    two of the strictly sequential operations above replays a debit before the credit
    //    that funded it — a false "went negative". xmin is one value per posting (one
    //    multi-row INSERT) and, for transactions run one after another, rises in commit order.
    //    ponytail: xmin is 32-bit, so a run straddling xid wraparound would misorder. Upgrade
    //    trigger: a test database whose xid counter nears 2^32.
    const { rows: replay } = await query<{
      account_id: string;
      signed_amount_cents: string;
      state: string;
      txn: string;
    }>(
      `SELECT e.account_id, e.signed_amount_cents::text, e.state::text, e.xmin::text AS txn
         FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
        WHERE a.kind IN ('user_wallet', 'merchant_payout')
        ORDER BY e.xmin::text::bigint, e.id`,
    );
    const settled = new Map<string, bigint>();
    const pending = new Map<string, bigint>();
    const touched = new Set<string>();
    const assertNonNegative = (): void => {
      for (const accountId of touched) {
        const b = settled.get(accountId) ?? 0n;
        const p = pending.get(accountId) ?? 0n;
        expect(b, `seed ${SEED}: ${accountId} went negative mid-sequence`).toBeGreaterThanOrEqual(
          0n,
        );
        expect(b + (p < 0n ? p : 0n), `seed ${SEED}: ${accountId} available went negative`)
          .toBeGreaterThanOrEqual(0n);
      }
      touched.clear();
    };
    let group: string | undefined;
    for (const r of replay) {
      if (group !== undefined && r.txn !== group) assertNonNegative();
      group = r.txn;
      const amount = BigInt(r.signed_amount_cents);
      if (r.state === 'settled') {
        settled.set(r.account_id, (settled.get(r.account_id) ?? 0n) + amount);
      } else {
        pending.set(r.account_id, (pending.get(r.account_id) ?? 0n) + amount);
      }
      touched.add(r.account_id);
    }
    assertNonNegative();

    // 4. Every ref_id group sums to zero.
    const { rows: unbalanced } = await query<{ ref_id: string }>(
      `SELECT ref_id FROM ledger_entries
        GROUP BY ref_id HAVING SUM(signed_amount_cents) <> 0`,
    );
    expect(unbalanced, `seed ${SEED}`).toEqual([]);

    // 5. Entry count is EXACTLY the funding legs plus every applied operation's legs —
    //    nothing mutated, removed, or half-written. The previous form (`count > applied`)
    //    was so slack it survived deletions, which is precisely what its comment claimed it
    //    caught; exact accounting is the assertion the comment promised.
    const FUNDING_LEGS = 12; // 6 wallets × one 2-leg funding posting; merchants get none
    const { rows: counts } = await query<{ n: string }>(
      'SELECT count(*)::text AS n FROM ledger_entries',
    );
    expect(Number(counts[0]?.n ?? 0), `seed ${SEED}`).toBe(FUNDING_LEGS + expectedLegs);

    // Every pending leg that was resolved has its mirror, so open holds are the only
    // remaining negative pending.
    const { rows: stranded } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM accounts a
        WHERE a.pending_cents <> 0
          AND NOT EXISTS (SELECT 1 FROM holds h
                           WHERE h.account_id = a.id AND h.state = 'pending')
          AND a.id <> $1`,
      [PAYOUT_CLEARING],
    );
    expect(stranded[0]?.n, `seed ${SEED}: pending without an open hold`).toBe('0');
  }, 300_000);
});
