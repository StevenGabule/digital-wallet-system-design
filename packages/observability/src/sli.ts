/**
 * Split 13 §6.6 — N5, computed rather than asserted. Per-minute buckets because a 30-day
 * 99.99% target permits 4.3 minutes of failure: an SLI stored coarser cannot represent its
 * own budget. N task instances converge on one bucket with INSERT … ON CONFLICT arithmetic.
 */
import { AppError } from '@app/core';
import { query } from '@app/db';
import { opsQuery } from './ops-db.ts';

export type Sli = 'api' | 'ledger_write';

const TARGETS: Record<Sli, number> = { api: 0.9995, ledger_write: 0.9999 };

const pending = new Map<string, { sli: Sli; minute: string; good: number; total: number }>();

/** In-process counter; flushed to ops_slo_minutes every SLO_FLUSH_MS. */
export function recordOutcome(sli: Sli, good: boolean): void {
  const minute = new Date();
  minute.setUTCSeconds(0, 0);
  const iso = minute.toISOString();
  const key = `${sli}|${iso}`;
  const bucket = pending.get(key) ?? { sli, minute: iso, good: 0, total: 0 };
  bucket.total += 1;
  if (good) bucket.good += 1;
  pending.set(key, bucket);
}

export async function flushSlo(): Promise<number> {
  if (pending.size === 0) return 0;
  const buckets = [...pending.values()];
  pending.clear();
  for (const b of buckets) {
    await query(
      `INSERT INTO ops_slo_minutes (sli, minute, good, total) VALUES ($1, date_trunc('minute', $2::timestamptz), $3, $4)
       ON CONFLICT (sli, minute) DO UPDATE
         SET good = ops_slo_minutes.good + EXCLUDED.good,
             total = ops_slo_minutes.total + EXCLUDED.total`,
      [b.sli, b.minute, b.good, b.total],
    );
  }
  return buckets.length;
}

export function startSloFlusher(intervalMs: number): () => void {
  const timer = setInterval(() => void flushSlo().catch(() => undefined), intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    void flushSlo().catch(() => undefined);
  };
}

export interface AvailabilityReport {
  readonly sli: Sli;
  readonly from: Date;
  readonly to: Date;
  readonly good: number;
  readonly total: number;
  readonly ratio: number; // good / total, or 1 when total is 0
  readonly target: number; // 0.9995 | 0.9999
  readonly errorBudgetRemainingRatio: number;
  readonly minutesMissing: number; // buckets with no row at all — §6.6
}

export function validateWindow(sli: string, fromRaw: string, toRaw: string): { sli: Sli; from: Date; to: Date } {
  if (sli !== 'api' && sli !== 'ledger_write') {
    throw new AppError({ code: 'invalid_sli', httpStatus: 400, message: 'sli must be api or ledger_write' });
  }
  const from = new Date(fromRaw);
  const to = new Date(toRaw);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to || to.getTime() > Date.now()) {
    throw new AppError({ code: 'invalid_window', httpStatus: 400, message: 'from must precede to, both parsable, to not in the future' });
  }
  if (to.getTime() - from.getTime() > 90 * 86_400_000) {
    throw new AppError({ code: 'window_too_large', httpStatus: 422, message: 'the window is capped at 90 days' });
  }
  return { sli, from, to };
}

export async function availability(sli: Sli, from: Date, to: Date): Promise<AvailabilityReport> {
  const { rows } = await opsQuery<{ good: string; total: string; buckets: string }>(
    `SELECT COALESCE(SUM(good), 0)::text AS good, COALESCE(SUM(total), 0)::text AS total,
            count(*)::text AS buckets
       FROM ops_slo_minutes
      WHERE sli = $1 AND minute >= date_trunc('minute', $2::timestamptz) AND minute < $3`,
    [sli, from, to],
  );
  const good = Number(rows[0]?.good ?? 0);
  const total = Number(rows[0]?.total ?? 0);
  const buckets = Number(rows[0]?.buckets ?? 0);
  const expectedMinutes = Math.max(0, Math.ceil((to.getTime() - from.getTime()) / 60_000));
  const ratio = total === 0 ? 1 : good / total;
  const target = TARGETS[sli];
  return {
    sli,
    from,
    to,
    good,
    total,
    ratio,
    target,
    // Negative means the budget is spent. A minute with NO data is a minute nobody was
    // serving — reported separately, never silently treated as healthy.
    errorBudgetRemainingRatio: 1 - (1 - ratio) / (1 - target),
    minutesMissing: Math.max(0, expectedMinutes - buckets),
  };
}

/** §3.2 retention sweeps, on the ops service tick. */
export async function sweepOps(spanRetentionDays: number, sloRetentionDays: number): Promise<void> {
  await opsQuery(`DELETE FROM ops_spans WHERE started_at < now() - make_interval(days => $1)`, [
    spanRetentionDays,
  ]);
  await opsQuery(`DELETE FROM ops_slo_minutes WHERE minute < now() - make_interval(days => $1)`, [
    sloRetentionDays,
  ]);
}
