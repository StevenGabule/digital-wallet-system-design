/**
 * §9 `balance-cache.test.ts` — headline: the stale repopulate race never lands. The fence,
 * not the TTL, is what makes the cache safe; writers only ever INCR + DEL.
 */
import { redis, resetConfigWith } from '@app/config';
import { newId, snapshotMetrics } from '@app/core';
import { withTransaction } from '@app/db';
import { getBalance, postEntries } from '@app/ledger';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import { getBalanceCached, invalidateBalances } from '../src/balance-cache.ts';
import { postRouted } from '../src/post-routed.ts';
import { refreshHotSnapshot, routeFor } from '../src/snapshot.ts';
import {
  cents,
  drainHotQueue,
  fundedWallet,
  promoteHot,
  useHotQueues,
  withCtx,
} from './helpers.ts';

const db = useTestSchema();
useHotQueues(db);

function metric(name: string): number {
  return (snapshotMetrics() as Record<string, number>)[name] ?? 0;
}

async function transfer(from: string, to: string, amount: number): Promise<void> {
  await withCtx(() =>
    withTransaction(
      (tx) =>
        postEntries(tx, {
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

describe('the Redis balance cache (§6.7)', () => {
  it('the stale repopulate race never lands', async () => {
    const wallet = await fundedWallet(db.pool, 100_000);
    const sink = await fundedWallet(db.pool, 0);
    const r = redis();
    if (!r.isOpen) await r.connect();

    const before = metric('hot_cache_guard_rejected_total');
    for (let i = 0; i < 200; i += 1) {
      // The reader samples the version, reads Postgres, then STALLS until a write commits
      // and invalidates — the §6.7 Race A shape, forced deterministically every iteration.
      let writeDone: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        writeDone = resolve;
      });
      const reader = getBalanceCached(wallet, { beforeSet: () => gate });
      const writer = (async () => {
        await transfer(wallet, sink, 1);
        await invalidateBalances([wallet, sink]);
        writeDone();
      })();
      await Promise.all([reader, writer]);

      // Once both settle the cache must NEVER hold the pre-commit value.
      const cached = await r.get(`wal:bal:${wallet}`);
      if (cached !== null) {
        const truth = await getBalance(wallet);
        expect(BigInt((JSON.parse(cached) as { a: number }).a)).toBe(truth.availableCents);
      }
    }
    // The fence actually fired: stalled repopulates were rejected, not raced in.
    expect(metric('hot_cache_guard_rejected_total')).toBeGreaterThan(before);
  }, 120_000);

  it('read-your-write after a direct write', async () => {
    const wallet = await fundedWallet(db.pool, 5_000);
    const sink = await fundedWallet(db.pool, 0);
    await getBalanceCached(wallet); // populate
    await transfer(wallet, sink, 700);
    await invalidateBalances([wallet, sink]); // awaited before any response would be sent
    const read = await getBalanceCached(wallet);
    expect(read.availableCents).toBe(4_300n);
  });

  it('read-your-write after a queued write', async () => {
    const hot = await fundedWallet(db.pool, 0);
    const payer = await fundedWallet(db.pool, 900);
    await promoteHot(hot);
    await getBalanceCached(hot); // populate the soon-stale value
    const result = await withCtx(() =>
      postRouted({
        refId: newId('ref'),
        legs: [
          { accountId: payer, direction: 'debit', amountCents: cents(900) },
          { accountId: hot, direction: 'credit', amountCents: cents(900) },
        ],
        header: null,
        events: [],
        principalId: newId('usr'),
      }),
    );
    expect(result.outcome).toBe('queued');
    await drainHotQueue(); // the consumer invalidates after its commit
    const read = await getBalanceCached(hot);
    expect(read.availableCents).toBe(900n);
  }, 60_000);

  it('a crash between commit and invalidate is bounded by the TTL', async () => {
    await resetConfigWith({ HOT_BALANCE_TTL_MS: '400' });
    try {
      const wallet = await fundedWallet(db.pool, 1_000);
      const sink = await fundedWallet(db.pool, 0);
      await getBalanceCached(wallet); // cached: 1000
      await transfer(wallet, sink, 250); // "crash": no invalidation
      const stale = await getBalanceCached(wallet);
      expect(stale.availableCents).toBe(1_000n); // §8 #7: the bounded window, visible
      await new Promise((resolve) => setTimeout(resolve, 450));
      const fresh = await getBalanceCached(wallet);
      expect(fresh.availableCents).toBe(750n);
    } finally {
      await resetConfigWith({ HOT_BALANCE_TTL_MS: undefined });
    }
  });

  it('Redis down serves correct balances and does not misroute', async () => {
    const hot = await fundedWallet(db.pool, 4_242);
    await promoteHot(hot);
    await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: `-${db.schema.replaceAll('_', '')}`, REDIS_URL: 'redis://127.0.0.1:1' });
    try {
      const read = await getBalanceCached(hot);
      expect(read.availableCents).toBe(4_242n); // fell through to 02's primary read
      // Routing reads the Postgres-sourced snapshot, never Redis: still hot.
      await refreshHotSnapshot();
      expect(routeFor([hot])).toBe(hot);
      // Invalidation failure is counted, never thrown.
      const before = metric('hot_cache_invalidate_failed_total');
      await invalidateBalances([hot]);
      expect(metric('hot_cache_invalidate_failed_total')).toBeGreaterThan(before);
    } finally {
      await resetConfigWith({ REDIS_URL: undefined });
    }
  }, 20_000);

  it('cache and primary never disagree across 200 accounts', async () => {
    const accounts: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      accounts.push(await fundedWallet(db.pool, i % 7 === 0 ? 0 : i * 13));
    }
    for (const accountId of accounts) {
      const miss = await getBalanceCached(accountId);
      const hit = await getBalanceCached(accountId);
      const truth = await getBalance(accountId);
      expect(miss).toEqual(truth);
      expect(hit).toEqual(truth);
    }
  }, 120_000);
});
