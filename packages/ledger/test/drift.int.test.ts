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
    // An unbalanced leg cannot get PAST trg_balanced honestly — that veto is proven in
    // ledger.schema.int.test.ts. The scenario THIS invariant exists for is the trigger being
    // ABSENT (a partition created outside create_ledger_partition), so the injection
    // disables it for one insert, exactly as that misconfiguration would. The previous form
    // of this test inserted with the trigger live, swallowed the veto, and asserted inside
    // an `if` — it could not fail, which is to say it was not a test.
    const wallet = await fundedWallet(db.pool, 1_000);
    const { rows } = await db.pool.query<{ part: string }>(
      `SELECT format('ledger_entries_%s', to_char(now(), 'YYYYMM')) AS part`,
    );
    const part = rows[0]?.part ?? '';
    expect(part).toMatch(/^ledger_entries_\d{6}$/);

    await db.pool.query(`ALTER TABLE "${part}" DISABLE TRIGGER trg_balanced`);
    try {
      await db.pool.query(
        `INSERT INTO ledger_entries (id, account_id, ref_id, direction, amount_cents,
                                     currency, state, account_shard)
         VALUES ($1, $2, $3, 'credit', 500, 'USD', 'settled', shard_of($2))`,
        [newId('led'), wallet, newId('ref')],
      );
    } finally {
      await db.pool.query(`ALTER TABLE "${part}" ENABLE TRIGGER trg_balanced`);
    }

    // BOTH detectors must name the corruption: the global sum moves off zero by exactly the
    // injected leg, and the per-account drift flags the wallet whose cache no longer matches.
    expect(await wholeLedgerSum()).toBe(500n);
    expect((await findDrift()).map((d) => d.accountId)).toContain(wallet);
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
