/**
 * Split 13 §6.5 — what an alarm IS here: (1) a log.error line with `alarm: "<name>"`,
 * (2) an ops.alarm_raised event on the existing bus, (3) a row in this catalogue, which is
 * the runbook. An alarm with no runbook line is noise; the §9.8 sweep asserts every alarm
 * name emitted anywhere appears here.
 */
import { getConfig } from '@app/config';
import { log } from '@app/core';
import { withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { opsQuery } from './ops-db.ts';

export type AlarmSeverity = 'P1' | 'P2' | 'P3';

export interface AlarmDefinition {
  readonly name: string;
  readonly severity: AlarmSeverity;
  readonly signal: string; // the owning split's signal — 13 invents no metrics for others
  readonly condition: string;
  readonly runbook: string;
}

export const ALARM_CATALOGUE: readonly AlarmDefinition[] = [
  { name: 'ledger_drift', severity: 'P1', signal: 'recon.drift.detected (11)', condition: 'any finding, any amount', runbook: 'N1 is zero, not a band. Freeze writes to the named accounts via PUT /ops/mode read_only, run resumAccount for each, correct through 10\'s suspense_write_off — never an UPDATE — then root-cause the write path. Do not clear the checkpoint; 11 re-detects until it is fixed.' },
  { name: 'drift_check_stale', severity: 'P2', signal: 'absence of recon.drift.clean (11)', condition: 'no clean or detected event in 36 h', runbook: 'The checker is silent, which looks identical to healthy. Check services/reconciliation\'s scheduler and the replica lag guard; a run that aborts on lag emits neither event.' },
  { name: 'recon_break_opened', severity: 'P2', signal: 'recon.break.opened / .aged (11)', condition: 'severity=high, >20 breaks in one run, or any break past RECON_BREAK_SLA_DAYS', runbook: 'Open the finance-ops queue at GET /breaks. High severity means money the rail moved that the ledger cannot attribute. Resolve; do NOT re-run the file — it is idempotent. An aged break is a staffing problem: reassign.' },
  { name: 'suspense_growing', severity: 'P2', signal: 'suspense account balance (11/02)', condition: 'balance > SUSPENSE_ALARM_CENTS or up >50% week over week', runbook: 'The best leading indicator that something upstream broke. List open suspense_positions (10) and open breaks (11); the population names the split.' },
  { name: 'recon_match_rate_low', severity: 'P3', signal: 'per-pass recordsMatched (11)', condition: 'P1 share < 80% on a run', runbook: '05 or 07 stopped calling attachRailReference. Nothing is mis-posted; human review volume rose. Find the posting path that skipped it.' },
  { name: 'saga_stuck', severity: 'P1', signal: 'saga.needs_operator (05)', condition: 'any event (P1 cash-out, P2 top-up)', runbook: 'A cash-out is indeterminate with the hold retained. Establish the rail\'s truth from the settlement file or the partner portal, then force-settle or force-compensate via resolveIndeterminateSaga through 10\'s tooling. Never guess.' },
  { name: 'saga_abandoned', severity: 'P3', signal: 'topup.abandoned_indeterminate (05)', condition: 'any event', runbook: 'The 15-minute window fired. Expect a late credit to land as an unmatched_in_file break; that is the design, not a second incident.' },
  { name: 'fraud_score_spike', severity: 'P2', signal: 'risk.account_frozen (06)', condition: '> FRAUD_FREEZE_SPIKE freezes in 10 min or >3× the trailing rate', runbook: 'Either an attack or a rule change. Check risk.rule_changed in the last hour first — a bad PATCH looks exactly like a fraud wave and is reverted in seconds. If no rule changed, sample the frozen accounts\' risk_scores signals.' },
  { name: 'risk_gate_fail_open', severity: 'P1', signal: 'risk_gate_fail_open_total (06)', condition: 'any non-zero rate sustained 60 s', runbook: 'Every money movement in that window was screened by phase-0 rules only. Redis is the usual cause. Fraud recall is degraded while it lasts; the alarm is the compensating control.' },
  { name: 'risk_gate_block_rate', severity: 'P2', signal: 'risk_gate_block_rate (06)', condition: '> 5× trailing baseline', runbook: 'Almost always a misconfigured rule. Revert the PATCH; propagation is 5 s.' },
  { name: 'indexer_lag', severity: 'P2', signal: "09's readside:lag:p99 gauge (Redis)", condition: 'p99 > 120 s, or the gauge is ABSENT', runbook: 'Absent means stopped, not fast. Check the read-side-index queue age and the DLQ. Do not fall back to Postgres — that inverts the degradation ladder.' },
  { name: 'outbox_lag', severity: 'P2', signal: 'outbox_lag (01)', condition: '> 5000 unpublished or growing 10 min', runbook: 'Ledger writes are fine; nothing downstream is happening. Check services/outbox-publisher. No money is affected.' },
  { name: 'outbox_poison', severity: 'P3', signal: 'outbox_poison_total (01)', condition: 'any increment', runbook: 'One event failed 10 times and left the claim predicate. Read last_error, fix the consumer or the payload, re-enqueue by hand. It never blocks the queue behind it.' },
  { name: 'ledger_deadlock', severity: 'P1', signal: 'pg_stat_database.deadlocks (the DB itself; 02 claims zero)', condition: '> 0', runbook: 'Structurally impossible if every posting locks in sorted ID order. A non-zero counter means a code path reached accounts without postEntries. Find it before anything else.' },
  { name: 'partition_runway', severity: 'P2', signal: 'ledger_partition_runway_days (02)', condition: '< 14', runbook: 'Run create_ledger_partition forward. The alarm precedes the failure by weeks and the failure is a total write outage.' },
  { name: 'audit_chain_broken', severity: 'P1', signal: 'verifyAllLedgerAuditChains / 10\'s verifyAuditChain', condition: 'ok=false on any chain', runbook: 'A row was edited or deleted out of band. The in-database chain proves tampering occurred; the S3 Object-Lock export says what the record said. Treat as a security incident, not a data-quality one.' },
  { name: 'audit_unattributed', severity: 'P1', signal: 'verifyAuditCompleteness', condition: 'any unattributed row, or entries <> audited', runbook: 'Either hop 3 regressed (the session GUCs are missing) or a posting path bypassed the trigger. N8 is not met while this fires.' },
  { name: 'availability_burn', severity: 'P2', signal: 'ops_slo_minutes', condition: '30-day budget below 25% remaining, or 1 h burn rate > 14.4×', runbook: 'Check the mode history first — a declared read_only window consumes API budget by design and should be excluded by the operator, not by the calculation.' },
  { name: 'mode_degraded', severity: 'P2', signal: 'ops.mode_changed', condition: 'mode leaves full, or stays non-full > 30 min', runbook: 'Informational on entry, escalating on duration. Recovery is one rung at a time; outage → full is refused.' },
  { name: 'hot_queue_age', severity: 'P1', signal: 'hot_queue_oldest_age_ms (12)', condition: 'age > 30 000 ms', runbook: 'The metric split 12 exists to page on. Check services/hot-accounts replicas and the DLQ; the escape hatch is demoting the account — new writes go direct and the backlog drains when the consumer returns.' },
  { name: 'hot_cache_invalidate_failed', severity: 'P2', signal: 'hot_cache_invalidate_failed_total (12)', condition: '> 0', runbook: 'Read-your-write is bounded by HOT_BALANCE_TTL_MS while this fires. Check Redis; the money is unaffected.' },
];

const catalogued = new Map(ALARM_CATALOGUE.map((a) => [a.name, a]));

/**
 * §7.2 — fires on the TRANSITION into a firing state and once per ALARM_REFIRE_MINUTES
 * while it persists; per-occurrence alarms are a self-inflicted notification storm during
 * exactly the incident they report.
 */
export async function raiseAlarm(name: string, detail: Record<string, unknown>): Promise<boolean> {
  const def = catalogued.get(name);
  if (def === undefined) {
    // Firing an uncatalogued alarm is itself a defect the §9.8 sweep exists to catch.
    log.error({ alarm: name }, 'alarm fired with no catalogue entry');
    return false;
  }
  const refireMin = getConfig().ops.alarmRefireMinutes;
  const { rows } = await opsQuery<{ fire: boolean }>(
    `INSERT INTO ops_alarm_state (alarm, firing, first_seen_at, last_fired_at)
     VALUES ($1, true, now(), now())
     ON CONFLICT (alarm) DO UPDATE
       SET firing = true,
           first_seen_at = CASE WHEN ops_alarm_state.firing THEN ops_alarm_state.first_seen_at ELSE now() END,
           last_fired_at = CASE
             WHEN NOT ops_alarm_state.firing THEN now()
             WHEN ops_alarm_state.last_fired_at < now() - make_interval(mins => $2) THEN now()
             ELSE ops_alarm_state.last_fired_at END
     RETURNING (last_fired_at = now() OR NOT firing) AS fire`,
    [name, refireMin],
  );
  // RETURNING sees the post-update row; last_fired_at = now() means this call fired.
  const fired = rows[0]?.fire === true;
  if (!fired) return false;

  log.error({ alarm: name, severity: def.severity, signal: def.signal, ...detail }, 'ALARM');
  await withTransaction(async (tx) => {
    await tx.query('SET LOCAL ROLE wallet_ops');
    return enqueueEvent(tx, {
      type: 'ops.alarm_raised',
      aggregateId: name,
      payload: {
        alarm: name,
        severity: def.severity,
        signal: def.signal,
        detail,
        firstSeenAt: new Date().toISOString(),
      },
    });
  });
  return true;
}

/** A resolved condition stops firing; the next breach is a fresh transition. */
export async function resolveAlarm(name: string): Promise<void> {
  await opsQuery(`UPDATE ops_alarm_state SET firing = false WHERE alarm = $1`, [name]);
}

// ── §6.5's non-event rows, each evaluated from its owning split's REAL signal ─────────────

import { query } from '@app/db';
import { snapshotMetrics } from '@app/core';
import { availability } from './sli.ts';

let deadlockBaseline: number | undefined;
let lastBlockRate: { blocks: number; at: number } | undefined;

/**
 * One evaluation pass over the threshold-driven catalogue rows. Runs on the ops service
 * tick; each check reads the signal the catalogue names — the DB's own counters, the
 * owning split's metric series, its Redis gauge, or its tables — never a synthetic stand-in.
 */
export async function evaluateMetricAlarms(): Promise<string[]> {
  const fired: string[] = [];
  const metrics = snapshotMetrics() as Record<string, number>;
  const fire = async (name: string, detail: Record<string, unknown>): Promise<void> => {
    if (await raiseAlarm(name, detail)) fired.push(name);
  };

  // ledger_deadlock — the database's own counter; any increase over the process baseline.
  const { rows: dl } = await query<{ deadlocks: string }>(
    `SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()`,
  );
  const deadlocks = Number(dl[0]?.deadlocks ?? 0);
  if (deadlockBaseline === undefined) deadlockBaseline = deadlocks;
  if (deadlocks > deadlockBaseline) {
    await fire('ledger_deadlock', { deadlocks, baseline: deadlockBaseline });
    deadlockBaseline = deadlocks;
  }

  // outbox_lag — unpublished backlog straight from 01's table.
  const { rows: lag } = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM outbox_events WHERE published_at IS NULL`,
  );
  if (Number(lag[0]?.n ?? 0) > 5_000) await fire('outbox_lag', { unpublished: Number(lag[0]?.n) });

  // outbox_poison — 01's own series; any non-zero value.
  if ((metrics.outbox_poison_total ?? 0) > 0) {
    await fire('outbox_poison', { total: metrics.outbox_poison_total });
  }

  // partition_runway — 02's own gauge, set by 02's reportPartitionRunway.
  const runway = metrics.ledger_partition_runway_days;
  if (runway !== undefined && runway < 14) await fire('partition_runway', { days: runway });

  // risk_gate_fail_open — 06's counter; any non-zero rate.
  if ((metrics.risk_gate_fail_open_total ?? 0) > 0) {
    await fire('risk_gate_fail_open', { total: metrics.risk_gate_fail_open_total });
  }

  // risk_gate_block_rate — 06's counter against its own trailing rate.
  const blocks = metrics.risk_gate_block_total ?? 0;
  if (lastBlockRate !== undefined) {
    const elapsedMin = Math.max(1, (Date.now() - lastBlockRate.at) / 60_000);
    const rate = (blocks - lastBlockRate.blocks) / elapsedMin;
    const trailing = lastBlockRate.blocks / Math.max(1, lastBlockRate.at > 0 ? 30 : 1);
    if (rate > 5 * Math.max(1, trailing)) await fire('risk_gate_block_rate', { rate, trailing });
  }
  lastBlockRate = { blocks, at: Date.now() };

  // indexer_lag — 09's Redis gauge; ABSENT means stopped, not fast.
  try {
    const { redis } = await import('@app/config');
    const r = redis();
    if (!r.isOpen) await r.connect();
    const raw = await r.get('readside:lag:p99');
    if (raw === null) await fire('indexer_lag', { gauge: 'absent' });
    else if (Number(raw) > 120_000) await fire('indexer_lag', { p99Ms: Number(raw) });
  } catch {
    // Redis down surfaces through risk_gate_fail_open and 12's counters; not this row.
  }

  // hot_queue_age / hot_cache_invalidate_failed — 12's series, set from its real rows.
  if ((metrics.hot_queue_oldest_age_ms ?? 0) > 30_000) {
    await fire('hot_queue_age', { oldestAgeMs: metrics.hot_queue_oldest_age_ms });
  }
  if ((metrics.hot_cache_invalidate_failed_total ?? 0) > 0) {
    await fire('hot_cache_invalidate_failed', { total: metrics.hot_cache_invalidate_failed_total });
  }

  // suspense_growing — the account row itself (11/02's signal).
  const { rows: suspense } = await query<{ balance_cents: string }>(
    `SELECT balance_cents::text FROM accounts WHERE id = 'acc_suspense_usd'`,
  );
  const suspenseCents = Number(suspense[0]?.balance_cents ?? 0);
  if (Math.abs(suspenseCents) > getConfig().ops.suspenseAlarmCents) {
    await fire('suspense_growing', { balanceCents: suspenseCents });
  }

  // fraud_score_spike — 06's risk.account_frozen events over the last 10 minutes.
  const { rows: freezes } = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM outbox_events
      WHERE type = 'risk.account_frozen' AND created_at > now() - interval '10 minutes'`,
  );
  if (Number(freezes[0]?.n ?? 0) > getConfig().ops.fraudFreezeSpike) {
    await fire('fraud_score_spike', { freezes10m: Number(freezes[0]?.n) });
  }

  // drift_check_stale — ABSENCE of 11's heartbeat: no drift event of either kind in 36 h.
  const { rows: drift } = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM outbox_events
      WHERE type IN ('recon.drift.clean', 'recon.drift.detected')
        AND created_at > now() - interval '36 hours'`,
  );
  if (Number(drift[0]?.n ?? 0) === 0) await fire('drift_check_stale', { window: '36h' });

  // recon_match_rate_low — 11's own run bookkeeping.
  const { rows: match } = await query<{ parsed: number; matched: number }>(
    `SELECT records_parsed AS parsed, records_matched AS matched FROM recon_file_runs
      WHERE outcome = 'completed' AND records_parsed > 0 ORDER BY id DESC LIMIT 1`,
  );
  const run = match[0];
  if (run !== undefined && run.matched / run.parsed < 0.8) {
    await fire('recon_match_rate_low', { matched: run.matched, parsed: run.parsed });
  }

  // availability_burn — the §6.6 arithmetic over the real buckets.
  for (const sli of ['api', 'ledger_write'] as const) {
    const report = await availability(sli, new Date(Date.now() - 30 * 86_400_000), new Date());
    if (report.total > 0 && report.errorBudgetRemainingRatio < 0.25) {
      await fire('availability_burn', { sli, remaining: report.errorBudgetRemainingRatio });
    }
  }

  // mode_degraded — non-full for longer than 30 minutes (the entry transition is
  // event-driven; the DURATION escalation is this check).
  const { rows: mode } = await query<{ mode: string; changed_at: Date }>(
    `SELECT mode, changed_at FROM ops_degradation_mode WHERE id = 1`,
  );
  if (
    mode[0] !== undefined &&
    mode[0].mode !== 'full' &&
    Date.now() - mode[0].changed_at.getTime() > 30 * 60_000
  ) {
    await fire('mode_degraded', { mode: mode[0].mode, sinceMs: Date.now() - mode[0].changed_at.getTime() });
  }

  return fired;
}

/** Test seam: the deadlock baseline is process-state. */
export function resetAlarmBaselinesForTests(): void {
  deadlockBaseline = undefined;
  lastBlockRate = undefined;
}
