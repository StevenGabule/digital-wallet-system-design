/**
 * §9 `hot-accounts.concurrency.test.ts` — the headline claims, against the live Compose
 * stack, never a mock: a FIFO group guarantee tested against a fake tests the fake.
 */
import { newId } from '@app/core';
import { query, SerializationFailure } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import { postRouted } from '../src/post-routed.ts';
import { refreshHotSnapshot, routeFor } from '../src/snapshot.ts';
import {
  balanceOf,
  cents,
  drainHotQueue,
  fundedWallet,
  promoteHot,
  resumBalance,
  useHotQueues,
  wholeTableSum,
  withCtx,
} from './helpers.ts';

const db = useTestSchema();
useHotQueues(db);

async function creditPosting(from: string, to: string, amount: number) {
  return withCtx(() =>
    postRouted({
      refId: newId('ref'),
      legs: [
        { accountId: from, direction: 'debit', amountCents: cents(amount) },
        { accountId: to, direction: 'credit', amountCents: cents(amount) },
      ],
      header: null,
      events: [],
      principalId: newId('usr'),
    }),
  );
}

/**
 * The direct path under same-row load exhausts its five 40001 retries and 503s — the exact
 * failure §6.1 describes and the queue exists to mitigate. The 503 is declared retryable,
 * so this does what a client does: retry until landed, counting the exhaustions so the
 * control test can assert the delta the spec asks for.
 */
async function directPostAbsorbingConflicts(
  from: string,
  to: string,
  amount: number,
): Promise<{ result: Awaited<ReturnType<typeof creditPosting>>; exhausted: number }> {
  let exhausted = 0;
  for (;;) {
    try {
      return { result: await creditPosting(from, to, amount), exhausted };
    } catch (e) {
      if (e instanceof SerializationFailure) {
        exhausted += 1;
        await new Promise((resolve) => setTimeout(resolve, 25 + Math.random() * 100));
        continue;
      }
      throw e;
    }
  }
}

describe('hot-account concurrency (§9)', () => {
  it('N concurrent credits to one hot account produce the correct final balance with no deadlock', async () => {
    const N = 200;
    const merchantPayout = await fundedWallet(db.pool, 0);
    const wallets: string[] = [];
    for (let i = 0; i < N; i += 1) wallets.push(await fundedWallet(db.pool, 7));
    await promoteHot(merchantPayout);

    // `pg_stat_database.deadlocks` is database-global and 02's negative control DELIBERATELY
    // deadlocks in a parallel worker, so the claim is asserted on these operations: every
    // posting must settle without a 40P01 surfacing anywhere (Promise.all rejects on one).
    const results = await Promise.all(wallets.map((w) => creditPosting(w, merchantPayout, 7)));
    expect(results.every((r) => r.outcome === 'queued')).toBe(true);

    await drainHotQueue();

    const { rows: states } = await query<{ state: string; n: string }>(
      `SELECT state::text AS state, count(*)::text AS n FROM hot_writes GROUP BY state`,
    );
    expect(states).toEqual([{ state: 'posted', n: String(N) }]);

    expect(await balanceOf(merchantPayout)).toBe(BigInt(7 * N));
    expect(await resumBalance(merchantPayout)).toBe(BigInt(7 * N));
    const { rows: entries } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ledger_entries WHERE account_id = $1`,
      [merchantPayout],
    );
    expect(Number(entries[0]?.n)).toBe(N);
    expect(await wholeTableSum()).toBe(0n);
  }, 120_000);

  it('the same load without promotion is also correct (control)', async () => {
    const N = 200;
    const merchantPayout = await fundedWallet(db.pool, 0);
    const wallets: string[] = [];
    for (let i = 0; i < N; i += 1) wallets.push(await fundedWallet(db.pool, 7));
    await refreshHotSnapshot(); // cold: every posting goes direct

    const settled = await Promise.all(
      wallets.map((w) => directPostAbsorbingConflicts(w, merchantPayout, 7)),
    );
    // The queue is a mitigation, not a correctness mechanism: identical final state.
    expect(settled.every(({ result }) => result.outcome === 'posted')).toBe(true);
    expect(await balanceOf(merchantPayout)).toBe(BigInt(7 * N));
    expect(await resumBalance(merchantPayout)).toBe(BigInt(7 * N));
    const { rows } = await query<{ n: string }>(`SELECT count(*)::text AS n FROM hot_writes`);
    expect(Number(rows[0]?.n)).toBe(0);
    // The delta the spec asks the control to show: the direct path really did contend —
    // client-visible 503s the queued run cannot produce (its accepts never touch the row).
    const exhaustions = settled.reduce((sum, { exhausted }) => sum + exhausted, 0);
    expect(exhaustions).toBeGreaterThan(0);
  }, 120_000);

  it('hot↔cold transfer in both directions is correct and always serializes behind the hot account', async () => {
    const hot = await fundedWallet(db.pool, 10_000);
    const cold = await fundedWallet(db.pool, 10_000);
    await promoteHot(hot);

    const results = await Promise.all([
      ...Array.from({ length: 50 }, () => creditPosting(hot, cold, 3)),
      ...Array.from({ length: 50 }, () => creditPosting(cold, hot, 5)),
    ]);
    expect(results.every((r) => r.outcome === 'queued')).toBe(true);
    await drainHotQueue();

    const { rows: groups } = await query<{ message_group_id: string }>(
      `SELECT DISTINCT message_group_id FROM hot_writes`,
    );
    expect(groups).toEqual([{ message_group_id: hot }]);

    expect(await balanceOf(hot)).toBe(BigInt(10_000 - 50 * 3 + 50 * 5));
    expect(await balanceOf(cold)).toBe(BigInt(10_000 + 50 * 3 - 50 * 5));
    expect(await resumBalance(hot)).toBe(await balanceOf(hot));
    expect(await resumBalance(cold)).toBe(await balanceOf(cold));
    expect(await wholeTableSum()).toBe(0n);
  }, 120_000);

  it('two hot accounts in one posting serialize behind the lexicographically smallest', async () => {
    const h1 = await fundedWallet(db.pool, 10_000);
    const h2 = await fundedWallet(db.pool, 10_000);
    await promoteHot(h1);
    await promoteHot(h2);
    const smallest = [h1, h2].sort()[0] as string;
    expect(routeFor([h1, h2])).toBe(smallest);

    const results = await Promise.all(
      Array.from({ length: 30 }, () => creditPosting(h1, h2, 11)),
    );
    expect(results.every((r) => r.outcome === 'queued')).toBe(true);
    await drainHotQueue();

    const { rows: groups } = await query<{ g: string; n: string }>(
      `SELECT message_group_id AS g, count(*)::text AS n FROM hot_writes GROUP BY 1`,
    );
    expect(groups).toEqual([{ g: smallest, n: '30' }]);
    expect(await balanceOf(h1)).toBe(BigInt(10_000 - 30 * 11));
    expect(await balanceOf(h2)).toBe(BigInt(10_000 + 30 * 11));
    expect(await wholeTableSum()).toBe(0n);
  }, 60_000);

  it('routing flips mid-flight: both paths taken, final balance exact either way', async () => {
    const target = await fundedWallet(db.pool, 0);
    const wallets: string[] = [];
    for (let i = 0; i < 60; i += 1) wallets.push(await fundedWallet(db.pool, 2));
    await refreshHotSnapshot(); // cold at the start

    const firstWave = Promise.all(
      wallets.slice(0, 30).map((w) => directPostAbsorbingConflicts(w, target, 2)),
    );
    await firstWave;
    await promoteHot(target); // refreshes the snapshot
    const secondWave = await Promise.all(
      wallets.slice(30).map((w) => creditPosting(w, target, 2)),
    );

    const direct = (await firstWave).filter(({ result }) => result.outcome === 'posted').length;
    const queued = secondWave.filter((r) => r.outcome === 'queued').length;
    expect(direct).toBeGreaterThan(0);
    expect(queued).toBeGreaterThan(0);
    await drainHotQueue();

    expect(await balanceOf(target)).toBe(BigInt(2 * 60));
    expect(await resumBalance(target)).toBe(BigInt(2 * 60));
  }, 60_000);
});
