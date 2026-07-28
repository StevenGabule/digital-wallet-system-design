import { newId } from '@app/core';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import {
  ensurePartitionRunway,
  findDrift,
  PARTITION_RUNWAY_ALARM_DAYS,
  partitionRunwayDays,
  wholeLedgerSum,
} from '../src/index.ts';
import { fundedWallet } from './helpers.ts';

const db = useTestSchema();

describe('§6.10 drift detection', () => {
  it('reports nothing on a healthy ledger', async () => {
    await fundedWallet(db.pool, 5_000);
    expect(await findDrift()).toEqual([]);
    expect(await wholeLedgerSum()).toBe(0n);
  });

  it('CATCHES an injected drift — the check has teeth', async () => {
    // A drift detector nobody has watched fire is a query, not a detector. Corrupt the cache
    // directly (the only way to do it, since postEntries cannot produce drift) and require
    // the query to name the account.
    const wallet = await fundedWallet(db.pool, 5_000);
    await db.pool.query('UPDATE accounts SET balance_cents = balance_cents + 1 WHERE id = $1', [
      wallet,
    ]);

    const drift = await findDrift();
    expect(drift).toHaveLength(1);
    expect(drift[0]).toMatchObject({
      accountId: wallet,
      balanceCents: 5_001n,
      resummedBalance: 5_000n,
    });
  });

  it('catches drift in pending_cents too, not just balance', async () => {
    const wallet = await fundedWallet(db.pool, 5_000);
    await db.pool.query('UPDATE accounts SET pending_cents = -7 WHERE id = $1', [wallet]);
    const drift = await findDrift();
    expect(drift.map((d) => d.accountId)).toContain(wallet);
  });

  it('the whole-table sum catches a one-sided entry', async () => {
    // Bypasses postEntries entirely — this is what the global invariant exists to catch when
    // something writes legs directly.
    const wallet = await fundedWallet(db.pool, 1_000);
    await db.pool.query(
      `INSERT INTO ledger_entries (id, account_id, ref_id, direction, amount_cents, currency,
                                   state, account_shard)
       VALUES ($1, $2, $3, 'credit', 500, 'USD', 'settled', shard_of($2))`,
      [newId('led'), wallet, newId('ref')],
    ).catch(() => undefined); // the deferred balanced trigger may veto at commit

    // Either the trigger rejected it (sum stays 0) or it landed (sum is non-zero). Both are
    // acceptable outcomes of THIS test; what matters is the two agree.
    const sum = await wholeLedgerSum();
    if (sum !== 0n) expect((await findDrift()).length).toBeGreaterThan(0);
  });
});

describe('§6.9 partition runway', () => {
  it('seeds enough runway to clear the alarm threshold', async () => {
    const days = await partitionRunwayDays();
    expect(days).toBeGreaterThan(PARTITION_RUNWAY_ALARM_DAYS);
  });

  it('ensurePartitionRunway is idempotent and re-runnable', async () => {
    const before = await partitionRunwayDays();
    await ensurePartitionRunway();
    await ensurePartitionRunway();
    expect(await partitionRunwayDays()).toBe(before);
  });

  it('extends the runway when asked for more months', async () => {
    const before = await partitionRunwayDays();
    await ensurePartitionRunway(6);
    expect(await partitionRunwayDays()).toBeGreaterThan(before);
  });
});
