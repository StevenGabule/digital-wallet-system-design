import { gauge, log } from '@app/core';
import { query, withTransaction } from '@app/db';

/**
 * §6.10. Entries are the source of truth; `accounts` is a cache with a strong guarantee, and
 * the guarantee is VERIFIED rather than assumed.
 *
 * Any row returned here, or any non-zero from `wholeLedgerSum`, is an INCIDENT, not a metric
 * (N1). There is no tolerance band because there is no rounding — every value is an integer
 * number of cents. 11 runs these nightly; 02 ships them and tests against them.
 */
export interface DriftRow {
  accountId: string;
  balanceCents: bigint;
  resummedBalance: bigint;
  pendingCents: bigint;
  resummedPending: bigint;
}

export async function findDrift(): Promise<DriftRow[]> {
  const { rows } = await query<{
    id: string;
    balance_cents: string;
    pending_cents: string;
    resummed_balance: string;
    resummed_pending: string;
  }>(
    `SELECT a.id, a.balance_cents::text, a.pending_cents::text,
            COALESCE(SUM(e.signed_amount_cents)
                     FILTER (WHERE e.state = 'settled'), 0)::text AS resummed_balance,
            COALESCE(SUM(e.signed_amount_cents)
                     FILTER (WHERE e.state IN ('pending_settlement','released')), 0)::text
              AS resummed_pending
       FROM accounts a
       LEFT JOIN ledger_entries e ON e.account_id = a.id
      GROUP BY a.id, a.balance_cents, a.pending_cents
     HAVING a.balance_cents <> COALESCE(SUM(e.signed_amount_cents)
                                        FILTER (WHERE e.state = 'settled'), 0)
         OR a.pending_cents <> COALESCE(SUM(e.signed_amount_cents)
                                        FILTER (WHERE e.state IN ('pending_settlement','released')), 0)`,
  );

  return rows.map((r) => ({
    accountId: r.id,
    balanceCents: BigInt(r.balance_cents),
    resummedBalance: BigInt(r.resummed_balance),
    pendingCents: BigInt(r.pending_cents),
    resummedPending: BigInt(r.resummed_pending),
  }));
}

/** The global invariant. Must be exactly 0, always, with no WHERE clause. */
export async function wholeLedgerSum(): Promise<bigint> {
  const { rows } = await query<{ total: string }>(
    'SELECT COALESCE(SUM(signed_amount_cents), 0)::text AS total FROM ledger_entries',
  );
  return BigInt(rows[0]?.total ?? '0');
}

/**
 * §6.9. Idempotent and re-runnable — `create_ledger_partition` is `CREATE TABLE IF NOT
 * EXISTS` plus a guarded constraint trigger, so the monthly job can be dumb.
 *
 * Running out of partitions must be a page BEFORE it is an outage, and an outage before it
 * is silent misfiling — which is why there is no DEFAULT partition to absorb the mistake.
 */
export async function ensurePartitionRunway(months = 3): Promise<void> {
  await withTransaction(async (tx) => {
    for (let n = 0; n <= months; n += 1) {
      await tx.query(
        `SELECT create_ledger_partition(
           (date_trunc('month', now())::date + ($1 || ' month')::interval)::date)`,
        [String(n)],
      );
    }
  });
}

/** Days until the newest partition's upper bound. Alarmed below 14 (§6.9). */
export async function partitionRunwayDays(): Promise<number> {
  const { rows } = await query<{ days: string | null }>(
    `SELECT EXTRACT(DAY FROM MAX(
              (regexp_replace(pg_get_expr(c.relpartbound, c.oid),
                              '.*TO \\(''([^'']+)''\\).*', '\\1'))::timestamptz
            ) - now())::text AS days
       FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = 'ledger_entries'`,
  );
  return Number(rows[0]?.days ?? 0);
}

export const PARTITION_RUNWAY_ALARM_DAYS = 14;

/** Emitted for 13 to scrape; the alarm lives there, the measurement lives here. */
export async function reportPartitionRunway(): Promise<number> {
  const days = await partitionRunwayDays();
  gauge('ledger_partition_runway_days').set(days);
  if (days < PARTITION_RUNWAY_ALARM_DAYS) {
    log.warn({ days }, 'ledger partition runway is short — extend it before it runs out');
  }
  return days;
}
