import { newId } from '@app/core';
import { getPool, query, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { SerializationFailure } from '@app/db';
import { InsufficientFundsError } from '../src/index.ts';
import { postEntries, postEntriesUnsorted } from '../src/post-entries.ts';
import { balanceOf, cents, fundedWallet, openAccount, resum, wholeTableSum, withCtx } from './helpers.ts';

/**
 * §9.3. Every claim here uses `Promise.all` with genuinely interleaved calls — sequential
 * calls in a suggestive order prove nothing, and a SERIALIZABLE deadlock tested against a
 * mock tests the mock. All of this runs against the real Compose Postgres.
 */

const db = useTestSchema();

type Poster = typeof postEntries;

function transfer(post: Poster, from: string, to: string, amount: number): Promise<unknown> {
  return withCtx(() =>
    withTransaction(
      (tx) =>
        post(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: from, direction: 'debit', amountCents: cents(amount) },
            { accountId: to, direction: 'credit', amountCents: cents(amount) },
          ],
        }),
      { isolation: 'serializable' },
    ),
  );
}

/**
 * Postgres' own deadlock counter — the only witness that does not depend on our error
 * mapping, since withTransaction retries 40P01 and a retried deadlock never reaches the
 * client at all.
 *
 * CAVEAT, and it is why the assertions below are shaped the way they are: this counter is
 * PER DATABASE, not per schema. All eight vitest workers share it, so a deadlock produced by
 * another suite would be attributed here. Today this file is the only thing in the repo that
 * can deadlock (everything else locks in sorted order through `postEntries`), so an exact
 * `toBe(before)` is sound. If a future split adds another lock-ordering path, this becomes a
 * flaky assertion and the fix is a dedicated database for the deadlock suite, not a loosened
 * comparison.
 */
async function deadlockCount(): Promise<bigint> {
  const { rows } = await getPool().query<{ deadlocks: string }>(
    'SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()',
  );
  return BigInt(rows[0]?.deadlocks ?? '0');
}

/** 40P01 that survived the retry budget and reached the caller. */
function clientVisibleDeadlocks(results: PromiseSettledResult<unknown>[]): unknown[] {
  return results
    .filter((r) => r.status === 'rejected')
    .map((r) => (r as PromiseRejectedResult).reason)
    .filter((e) => String((e as { cause?: unknown }).cause).includes('deadlock'));
}

describe('§9.3 concurrency', () => {
  let a = '';
  let b = '';

  beforeEach(async () => {
    a = await fundedWallet(db.pool, 10_000);
    b = await fundedWallet(db.pool, 10_000);
  });

  it('opposite-direction transfers on the same pair never deadlock', async () => {
    const before = await deadlockCount();

    // Interleaved, not two sequential batches: the whole point is that A→B and B→A are in
    // flight at the same instant on the same pair of rows.
    const work: Promise<unknown>[] = [];
    for (let i = 0; i < 50; i += 1) {
      work.push(transfer(postEntries, a, b, 1));
      work.push(transfer(postEntries, b, a, 1));
    }
    const results = await Promise.allSettled(work);

    // VACUITY GUARD, first. Every assertion below is satisfied trivially if nothing ran:
    // zero deadlocks, no unexpected rejections, and conservation all hold when no money
    // moved at all. Without this line the test would stay green if postEntries started
    // rejecting everything.
    const succeeded = results.filter((r) => r.status === 'fulfilled').length;
    expect(succeeded, 'no transfer succeeded — the rest of this test proves nothing').toBeGreaterThan(
      50,
    );

    // THE claim under test, and it is exact: sorted locking means no cycle EXISTS to detect,
    // so any deadlock at all falsifies the mechanism. Not "few" — zero.
    expect(await deadlockCount()).toBe(before);
    expect(clientVisibleDeadlocks(results)).toEqual([]);

    /**
     * 40001 is a DIFFERENT phenomenon and sorted locking neither prevents nor claims to.
     * Under SERIALIZABLE, `SELECT … FOR UPDATE` on a row another transaction just updated
     * raises "could not serialize access due to concurrent update" by the first-updater-wins
     * rule. At 100-way contention on ONE row pair, some transactions exhaust the five-retry
     * budget — measured at roughly 2-20 of 100.
     *
     * That is the documented, safe outcome: `503 ledger_unavailable`, retryable with the
     * same idempotency key, nothing committed. §9.3's "all 200 succeed" conflates the two
     * failure modes; what must be true is that the ONLY failures are this one, and that no
     * money moved incorrectly for the ones that did fail.
     */
    for (const r of results.filter((x) => x.status === 'rejected')) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(SerializationFailure);
    }

    // Conservation holds regardless of how many succeeded — that is the real invariant.
    const balA = await balanceOf(a);
    const balB = await balanceOf(b);
    expect(balA.balance + balB.balance).toBe(20_000n);
    expect(await balanceOf(a)).toEqual(await resum(a));
    expect(await balanceOf(b)).toEqual(await resum(b));
    expect(await wholeTableSum()).toBe(0n);
  }, 120_000);

  it('NEGATIVE CONTROL: caller-order locking demonstrably deadlocks', async () => {
    // Without this, the test above proves nothing: it would pass just as well if deadlocks
    // were impossible here for some reason unrelated to sorting.
    const before = await deadlockCount();

    const work: Promise<unknown>[] = [];
    for (let i = 0; i < 50; i += 1) {
      work.push(transfer(postEntriesUnsorted, a, b, 1));
      work.push(transfer(postEntriesUnsorted, b, a, 1));
    }
    await Promise.allSettled(work);

    // Postgres detects the cycle after deadlock_timeout and kills one side with 40P01.
    // 01's withTransaction retries 40P01, so callers may still succeed — the proof is the
    // database's counter, not the client's error.
    expect(await deadlockCount()).toBeGreaterThan(before);
  }, 120_000);

  it('exactly one of ten concurrent debits against a one-payment balance succeeds', async () => {
    const sender = await fundedWallet(db.pool, 1_000);
    const recipients = await Promise.all(
      Array.from({ length: 10 }, () => openAccount(db.pool, 'user_wallet')),
    );

    const results = await Promise.allSettled(
      recipients.map((to) => transfer(postEntries, sender, to, 1_000)),
    );

    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(9);
    for (const f of failed) {
      expect((f as PromiseRejectedResult).reason).toBeInstanceOf(InsufficientFundsError);
    }

    // Never negative, not even transiently — the DB constraint would have caught that, but
    // the balance landing on exactly zero is the assertion that matters.
    expect((await balanceOf(sender)).balance).toBe(0n);

    // Exactly two legs touched the sender: the funding credit that opened it, and ONE debit.
    // Nine handlers reached the solvency assertion and none of them wrote. (Counting rows
    // across the whole table would also count the fixtures' own funding postings — which is
    // the correct behaviour of a helper that funds through the ledger rather than by
    // conjuring a balance.)
    const legs = await query<{ direction: string; amount_cents: string }>(
      'SELECT direction, amount_cents::text FROM ledger_entries WHERE account_id = $1',
      [sender],
    );
    expect(legs.rows).toHaveLength(2);
    expect(legs.rows.filter((r) => r.direction === 'debit')).toHaveLength(1);
    expect(await wholeTableSum()).toBe(0n);
  }, 60_000);

  it('concurrent credits to one hot account lose nothing', async () => {
    const merchant = await openAccount(db.pool, 'merchant_payout');
    const funder = await fundedWallet(db.pool, 100_000);

    const results = await Promise.allSettled(
      Array.from({ length: 100 }, () => transfer(postEntries, funder, merchant, 7)),
    );
    const succeeded = results.filter((r) => r.status === 'fulfilled').length;

    // NOT LOST, which is the claim — every transfer that reported success moved exactly 7c
    // and none of them overwrote another. Asserting a flat 700n would instead be asserting
    // that no transaction ever exhausts its retry budget, which is a different (and false)
    // claim about contention, not about lost updates.
    expect(succeeded).toBeGreaterThan(0);
    expect((await balanceOf(merchant)).balance).toBe(BigInt(succeeded) * 7n);
    expect(await balanceOf(merchant)).toEqual(await resum(merchant));
    expect(await wholeTableSum()).toBe(0n);
  }, 120_000);

  it('materialized balances never drift from the entry sum under mixed load', async () => {
    // SEQUENTIAL on purpose. Funding is fixture, not the claim under test — the claim is the
    // 200 mixed ops below. Promise.all here made eight concurrent postings contend on the
    // one funding_clearing row (each UPDATE also advances 13's audit chain head), and under
    // full-suite load that exhausted the 40001 retry budget INSIDE THE FIXTURE, failing the
    // test before it tested anything. A fixture that spends the retry budget manufacturing
    // contention the test is not about is a flake generator, not a harder test. (It is also
    // the test-scale echo of the real hot-row problem split 12 exists for.)
    const accounts: string[] = [];
    for (let i = 0; i < 8; i += 1) accounts.push(await fundedWallet(db.pool, 50_000));

    const work: Promise<unknown>[] = [];
    for (let i = 0; i < 200; i += 1) {
      const from = accounts[i % accounts.length] ?? '';
      const to = accounts[(i + 3) % accounts.length] ?? '';
      if (from !== to) work.push(transfer(postEntries, from, to, (i % 9) + 1));
    }
    await Promise.allSettled(work);

    // Per-account: the cache IS the entries. No tolerance band, because there is no
    // rounding — every value is an integer number of cents.
    for (const id of accounts) {
      expect(await balanceOf(id), `account ${id}`).toEqual(await resum(id));
    }
    // And the global invariant, with no WHERE clause.
    expect(await wholeTableSum()).toBe(0n);
  }, 180_000);

  it('concurrent postings sharing a refId: exactly one lands, even on disjoint accounts', async () => {
    // `ledger_entries.ref_id` cannot be UNIQUE — a refId spans two to four legs — so the
    // duplicate guard is the pre-check plus SSI. On SHARED accounts the row locks serialize
    // the two attempts and the guard is uninteresting. DISJOINT accounts are the real test:
    // no lock is common to both, and SERIALIZABLE's predicate lock on the ref_id index range
    // is the only thing standing between one causal event and two postings of it.
    const [w, x, y, z] = await Promise.all([
      fundedWallet(db.pool, 5_000),
      openAccount(db.pool, 'user_wallet'),
      fundedWallet(db.pool, 5_000),
      openAccount(db.pool, 'user_wallet'),
    ]);
    const sharedRef = newId('ref');

    const post = (from: string, to: string): Promise<unknown> =>
      withCtx(() =>
        withTransaction(
          (tx) =>
            postEntries(tx, {
              refId: sharedRef,
              legs: [
                { accountId: from, direction: 'debit', amountCents: cents(100) },
                { accountId: to, direction: 'credit', amountCents: cents(100) },
              ],
            }),
          { isolation: 'serializable' },
        ),
      );

    const results = await Promise.allSettled([post(w ?? '', x ?? ''), post(y ?? '', z ?? '')]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok).toHaveLength(1);

    // And the loser must have written nothing: two legs under this refId, not four.
    const legs = await query('SELECT 1 FROM ledger_entries WHERE ref_id = $1', [sharedRef]);
    expect(legs.rows).toHaveLength(2);
    expect(await wholeTableSum()).toBe(0n);
  }, 60_000);

  it('explain-lock-order: LockRows sits above the sort', async () => {
    // §6.4's tripwire. If a future planner emits LockRows BELOW the sort, rows stop being
    // locked in emitted order and the deadlock guarantee silently evaporates — the fallback
    // is one locking SELECT per id in a TS loop, at the cost of N-1 round trips.
    const { rows } = await getPool().query<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT id, kind, currency, status, balance_cents, pending_cents
                 FROM accounts
                WHERE id = ANY($1::text[])
                ORDER BY id
                  FOR UPDATE`,
      [[a, b]],
    );
    const plan = rows.map((r) => r['QUERY PLAN']);
    const lockRows = plan.findIndex((l) => l.includes('LockRows'));
    const ordering = plan.findIndex((l) => /Sort|Index Scan using accounts_pkey/.test(l));

    expect(lockRows, `no LockRows in plan:\n${plan.join('\n')}`).toBeGreaterThanOrEqual(0);
    expect(ordering, `no ordering step in plan:\n${plan.join('\n')}`).toBeGreaterThanOrEqual(0);
    // EXPLAIN output is outermost-first, so "above" means a LOWER index.
    expect(lockRows, `LockRows must be above the sort:\n${plan.join('\n')}`).toBeLessThan(
      ordering,
    );
  });

  it('retries 40001 invisibly: the caller never sees a serialization failure', async () => {
    // Two transactions reading each other's rows then writing is the classic SSI conflict.
    // The client contract is that this surfaces as success-after-retry, never as 40001.
    const results = await Promise.allSettled([
      transfer(postEntries, a, b, 100),
      transfer(postEntries, b, a, 100),
    ]);

    for (const r of results) {
      expect(r.status, r.status === 'rejected' ? String(r.reason) : '').toBe('fulfilled');
    }
    expect(await wholeTableSum()).toBe(0n);
  }, 60_000);
});
