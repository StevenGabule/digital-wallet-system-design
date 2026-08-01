/** §9 drift detection — the one-cent corruption, checkpoint honesty, and the
 * no-false-positives-under-load snapshot guarantee. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 90_000 });
import { resetConfigWith } from '@app/config';
import { newId, type Money } from '@app/core';
import { withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { ensureChartOfAccounts, executeP2PTransferInTx, postEntries } from '@app/ledger';
import { runDriftCheck } from '../src/drift.ts';
import { inTx, pendingTopup, run } from './helpers.ts';

const db = useTestSchema();

beforeAll(async () => {
  // 07's lesson: a deliberate hot-account pileup (15 concurrent transfers on one
  // wallet) legitimately exhausts the default 5-retry 40001 budget.
  await resetConfigWith({ DB_TX_MAX_RETRIES: '12' });
});

afterAll(async () => {
  await resetConfigWith({ DB_TX_MAX_RETRIES: undefined });
});

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

/** Real settled activity between two fresh wallets. */
async function activeWallets(): Promise<{ a: string; b: string; aUser: string; bUser: string }> {
  const a = await pendingTopup(db, { amount: 50_000 });
  const b = await pendingTopup(db, { amount: 10_000 });
  await inTx(async (tx) => {
    await postEntries(tx, {
      refId: newId('ref'),
      legs: [
        { accountId: a.walletId, direction: 'credit', amountCents: 20_000 as Money },
        { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: 20_000 as Money },
      ],
    });
  });
  return { a: a.walletId, b: b.walletId, aUser: a.userId, bUser: b.userId };
}

describe('§9 drift detection', () => {
  it('catches a deliberately corrupted materialized balance — one cent, on purpose', async () => {
    const { a } = await activeWallets();
    await db.pool.query(
      `UPDATE accounts SET balance_cents = balance_cents + 1 WHERE id = $1`, [a]);

    const result = await run(() => runDriftCheck({ mode: 'incremental', settlingLagMs: 0 }));
    expect(result.outcome).toBe('drift_detected');
    const finding = result.findings.find((f) => f.accountId === a);
    expect(result.findings).toHaveLength(1);
    expect(finding).toMatchObject({
      cachedBalanceCents: 20_001,
      resummedBalanceCents: 20_000,
    });
    const { rows: evt } = await db.pool.query(
      `SELECT 1 FROM outbox_events WHERE type = 'recon.drift.detected' AND aggregate_id = $1`,
      [result.runId]);
    expect(evt).toHaveLength(1);

    // Re-detected tomorrow: the drifted checkpoint was NOT advanced.
    const again = await run(() => runDriftCheck({ mode: 'incremental', settlingLagMs: 0 }));
    expect(again.findings.map((f) => f.accountId)).toEqual([a]);
    const { rows: cp } = await db.pool.query(
      `SELECT 1 FROM recon_drift_checkpoints WHERE account_id = $1`, [a]);
    expect(cp).toHaveLength(0);

    // The operator's repair (§6.6 step 3a: cache wrong, entries right) — and the suite's
    // later runs must not keep re-detecting a corruption this test planted.
    await db.pool.query(`UPDATE accounts SET balance_cents = balance_cents - 1 WHERE id = $1`, [a]);
    expect((await run(() => runDriftCheck({ mode: 'incremental', settlingLagMs: 0 }))).outcome).toBe('clean');
  });

  it('a clean ledger is clean, incremental and full agree, and checkpoints make it incremental', async () => {
    await activeWallets();
    const inc = await run(() => runDriftCheck({ mode: 'incremental', settlingLagMs: 0 }));
    expect(inc.outcome).toBe('clean');
    expect(inc.entriesScanned).toBeGreaterThan(0);
    const { rows: evt } = await db.pool.query(
      `SELECT 1 FROM outbox_events WHERE type = 'recon.drift.clean' AND aggregate_id = $1`, [inc.runId]);
    expect(evt).toHaveLength(1);

    // Second incremental: checkpoints carry the sums; only new entries are scanned.
    const idle = await run(() => runDriftCheck({ mode: 'incremental', settlingLagMs: 0 }));
    expect(idle.outcome).toBe('clean');
    expect(idle.entriesScanned).toBe(0);

    const full = await run(() => runDriftCheck({ mode: 'full', settlingLagMs: 0 }));
    expect(full.outcome).toBe('clean');
    expect(full.driftCount).toBe(inc.driftCount); // identical findings: none
  });

  it('concurrent writes during a drift run produce no false positives (Promise.all)', async () => {
    const { aUser, bUser } = await activeWallets();
    const transfers = Array.from({ length: 15 }, (_, i) =>
      run(() => withTransaction(
        (tx) => executeP2PTransferInTx(tx, {
          initiatorId: aUser,
          fromUserId: aUser,
          toUserId: bUser,
          amountCents: (10 + i) as Money,
          currency: 'USD',
        }),
        { isolation: 'serializable' },
      )));
    const [driftResult] = await Promise.all([
      run(() => runDriftCheck({ mode: 'incremental', settlingLagMs: 0, chunkSize: 2 })),
      ...transfers,
    ]);
    // The per-chunk snapshot guarantee: an account mid-write is either seen consistently
    // or skipped as non-quiescent — never reported.
    expect(driftResult.outcome).toBe('clean');

    // And once the dust settles, a full pass over the same accounts is also clean.
    const after = await run(() => runDriftCheck({ mode: 'full', settlingLagMs: 0 }));
    expect(after.outcome).toBe('clean');
  });

  it('a zero-delta finding cannot be written — the checker cannot lie', async () => {
    await db.pool.query(`INSERT INTO recon_drift_runs (id, mode) VALUES ($1, 'incremental')`, [newId('drf')]);
    const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM recon_drift_runs LIMIT 1`);
    await expect(db.pool.query(
      `INSERT INTO recon_drift_findings
         (id, run_id, account_id, cached_balance_cents, resummed_balance_cents,
          cached_pending_cents, resummed_pending_cents, snapshot_through)
       VALUES ($1, $2, 'acc_x', 100, 100, 5, 5, now())`,
      [newId('dfn'), rows[0]?.id],
    )).rejects.toMatchObject({ constraint: 'recon_drift_findings_actually_drifted' });
  });
});
