import { newId } from '@app/core';
import { getPool, query, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';

export interface DriftFinding {
  accountId: string;
  cachedBalanceCents: number;
  resummedBalanceCents: number;
  cachedPendingCents: number;
  resummedPendingCents: number;
}

export interface DriftCheckResult {
  runId: string;
  outcome: 'clean' | 'drift_detected' | 'failed';
  accountsChecked: number;
  entriesScanned: number;
  driftCount: number;
  findings: DriftFinding[];
}

interface ChunkRow {
  id: string;
  balance_cents: string;
  pending_cents: string;
  base_settled: string;
  base_pending: string;
  checked_through: Date | null;
  delta_settled: string;
  delta_pending: string;
  entries: string;
  recent: boolean;
}

/**
 * §6.6 with plan D5 applied: runs on the PRIMARY (no replica in Compose; the spec
 * blesses this for v1) in REPEATABLE READ chunks — accounts and entries read from ONE
 * MVCC snapshot, which is what keeps a concurrent transfer from producing a phantom
 * mismatch. Sums mirror resumAccount exactly (pending includes 'released' mirrors);
 * the tolerance is zero because there is no rounding to tolerate.
 *
 * A drifted account's checkpoint is NOT advanced: tomorrow re-detects it instead of
 * quietly adopting the wrong number as the baseline.
 */
export async function runDriftCheck(
  args: { mode: 'incremental' | 'full'; settlingLagMs?: number | undefined; chunkSize?: number | undefined },
): Promise<DriftCheckResult> {
  const settlingLagMs = args.settlingLagMs ?? 3_600_000;
  const chunkSize = args.chunkSize ?? 5_000;
  const runId = newId('drf');
  await withTransaction(async (tx) => {
    await tx.query(`INSERT INTO recon_drift_runs (id, mode) VALUES ($1, $2)`, [runId, args.mode]);
  });

  const findings: DriftFinding[] = [];
  let accountsChecked = 0;
  let entriesScanned = 0;
  try {
    const { rows: ids } = await query<{ id: string }>(`SELECT id FROM accounts ORDER BY id`);
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize).map((r) => r.id);
      const rows = await readChunkSnapshot(chunk, args.mode, settlingLagMs);
      for (const a of rows) {
        // An account with entries INSIDE the settling lag cannot be compared against its
        // live cache — the sum is older than the cache by construction. It is skipped
        // (checkpoint untouched) and checked on the next quiet night; a checker that
        // cries wolf gets ignored, which is worse than not having one.
        if (a.recent) continue;
        accountsChecked += 1;
        entriesScanned += Number(a.entries);
        const settled = Number(a.base_settled) + Number(a.delta_settled);
        const pending = Number(a.base_pending) + Number(a.delta_pending);
        const cachedBalance = Number(a.balance_cents);
        const cachedPending = Number(a.pending_cents);
        if (settled !== cachedBalance || pending !== cachedPending) {
          findings.push({
            accountId: a.id,
            cachedBalanceCents: cachedBalance,
            resummedBalanceCents: settled,
            cachedPendingCents: cachedPending,
            resummedPendingCents: pending,
          });
        } else {
          await withTransaction(async (tx) => {
            await tx.query(
              `INSERT INTO recon_drift_checkpoints
                 (account_id, checked_through, settled_sum_cents, pending_sum_cents, last_full_resum_at, updated_at)
               VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() END, now())
               ON CONFLICT (account_id) DO UPDATE SET
                 checked_through = EXCLUDED.checked_through,
                 settled_sum_cents = EXCLUDED.settled_sum_cents,
                 pending_sum_cents = EXCLUDED.pending_sum_cents,
                 last_full_resum_at = COALESCE(EXCLUDED.last_full_resum_at, recon_drift_checkpoints.last_full_resum_at),
                 updated_at = now()`,
              [a.id, a.checked_through, settled, pending, args.mode === 'full'],
            );
          });
        }
      }
    }
  } catch (e) {
    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE recon_drift_runs
            SET finished_at = now(), outcome = 'failed', accounts_checked = $2,
                entries_scanned = $3, error_detail = $4
          WHERE id = $1`,
        [runId, accountsChecked, entriesScanned, (e as Error).message],
      );
    });
    throw e;
  }

  const outcome = findings.length > 0 ? 'drift_detected' : 'clean';
  await withTransaction(async (tx) => {
    for (const f of findings) {
      await tx.query(
        `INSERT INTO recon_drift_findings
           (id, run_id, account_id, cached_balance_cents, resummed_balance_cents,
            cached_pending_cents, resummed_pending_cents, snapshot_through)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() - ($8 || ' milliseconds')::interval)`,
        [newId('dfn'), runId, f.accountId, f.cachedBalanceCents, f.resummedBalanceCents,
         f.cachedPendingCents, f.resummedPendingCents, String(settlingLagMs)],
      );
    }
    await tx.query(
      `UPDATE recon_drift_runs
          SET finished_at = now(), outcome = $2, accounts_checked = $3,
              entries_scanned = $4, drift_count = $5
        WHERE id = $1`,
      [runId, outcome, accountsChecked, entriesScanned, findings.length],
    );
    await enqueueEvent(tx, {
      type: outcome === 'clean' ? 'recon.drift.clean' : 'recon.drift.detected',
      aggregateId: runId,
      payload: outcome === 'clean'
        ? { runId, mode: args.mode, accountsChecked, entriesScanned }
        : { runId, mode: args.mode, driftCount: findings.length, findings },
    });
  });
  return { runId, outcome, accountsChecked, entriesScanned, driftCount: findings.length, findings };
}

/**
 * One chunk, one snapshot. REPEATABLE READ and read-only: on the primary this can
 * neither abort a writer nor be aborted by one, and both the cache row and the entry
 * sums come from the same instant. The snapshot boundary is the DB clock (the Docker
 * lesson: never compare a DB timestamp with the host's).
 */
async function readChunkSnapshot(
  chunk: string[], mode: 'incremental' | 'full', settlingLagMs: number,
): Promise<ChunkRow[]> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows } = await client.query<ChunkRow>(
      `WITH snapshot AS (SELECT now() - ($2 || ' milliseconds')::interval AS through),
       base AS (
         SELECT a.id, a.balance_cents, a.pending_cents,
                CASE WHEN $3 THEN 0 ELSE COALESCE(c.settled_sum_cents, 0) END AS base_settled,
                CASE WHEN $3 THEN 0 ELSE COALESCE(c.pending_sum_cents, 0) END AS base_pending,
                CASE WHEN $3 THEN NULL ELSE c.checked_through END AS from_ts
           FROM accounts a
           LEFT JOIN recon_drift_checkpoints c ON c.account_id = a.id
          WHERE a.id = ANY($1)
       )
       SELECT b.id, b.balance_cents::text AS balance_cents, b.pending_cents::text AS pending_cents,
              b.base_settled::text AS base_settled, b.base_pending::text AS base_pending,
              (SELECT through FROM snapshot) AS checked_through,
              COALESCE(SUM(e.signed_amount_cents) FILTER (WHERE e.state = 'settled'), 0)::text AS delta_settled,
              COALESCE(SUM(e.signed_amount_cents)
                       FILTER (WHERE e.state IN ('pending_settlement','released')), 0)::text AS delta_pending,
              COUNT(e.id)::text AS entries,
              EXISTS (SELECT 1 FROM ledger_entries r
                       WHERE r.account_id = b.id
                         AND r.created_at > (SELECT through FROM snapshot)) AS recent
         FROM base b
         LEFT JOIN ledger_entries e
           ON e.account_id = b.id
          AND (b.from_ts IS NULL OR e.created_at > b.from_ts)
          AND e.created_at <= (SELECT through FROM snapshot)
        GROUP BY b.id, b.balance_cents, b.pending_cents, b.base_settled, b.base_pending`,
      [chunk, String(settlingLagMs), mode === 'full'],
    );
    await client.query('COMMIT');
    return rows;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
