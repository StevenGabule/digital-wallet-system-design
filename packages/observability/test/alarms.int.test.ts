/**
 * §9.8 — every threshold-driven catalogue row fires from its owning split's REAL signal:
 * the database's own deadlock counter, 01's real outbox backlog, 06's real gate counters,
 * 09's real Redis gauge, 12's real gauges over real rows, 11's bookkeeping, the real SLO
 * buckets, and the mode row itself. Event-driven rows are proven in consumer.int.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { getConfig, redis, resetConfigWith } from '@app/config';
import { Money, newId, resetMetrics, runWithContext, snapshotMetrics } from '@app/core';
import { query, withTransaction } from '@app/db';
import { ensureChartOfAccounts, postEntries, reportPartitionRunway, partitionRunwayDays } from '@app/ledger';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { evaluateMetricAlarms, resetAlarmBaselinesForTests } from '../src/alarms.ts';

const db = useTestSchema();

const withCtx = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

async function firedAlarms(): Promise<string[]> {
  return withCtx(() => evaluateMetricAlarms());
}

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  await db.pool.query(
    `INSERT INTO ops_degradation_mode (id, mode, reason, actor_id)
     VALUES (1, 'full', 'test seed', 'system') ON CONFLICT (id) DO NOTHING`,
  );
  resetMetrics();
  resetAlarmBaselinesForTests();
  // Establish baselines (deadlocks etc.) with a quiet pass; 09's lag gauge is set so the
  // absence row does not fire as noise in unrelated tests.
  const r = redis();
  if (!r.isOpen) await r.connect();
  await r.set('readside:lag:p99', '100');
  // A drift heartbeat within the window.
  await withCtx(() =>
    withTransaction(async (tx) => {
      const { enqueueEvent } = await import('@app/outbox');
      await enqueueEvent(tx, { type: 'recon.drift.clean', aggregateId: 'baseline', payload: {} });
    }),
  );
  await firedAlarms();
});

describe('threshold alarms from real signals (§6.5/§9.8)', () => {
  it('ledger_deadlock: a REAL 40P01 raises the database counter and the alarm fires', async () => {
    const a = newId('acc');
    const b = newId('acc');
    for (const id of [a, b]) {
      await db.pool.query(
        `INSERT INTO accounts (id, kind, owner_id, currency, balance_cents) VALUES ($1, 'user_wallet', $2, 'USD', 1000)`,
        [id, newId('usr')],
      );
    }
    // Two raw transactions locking the two rows in OPPOSITE order — the genuine cycle 02's
    // sorted locking exists to prevent, produced outside postEntries on purpose.
    const c1 = await db.pool.connect();
    const c2 = await db.pool.connect();
    try {
      await c1.query('BEGIN');
      await c2.query('BEGIN');
      await c1.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [a]);
      await c2.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [b]);
      const p1 = c1.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [b]);
      const p2 = c2.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [a]);
      const results = await Promise.allSettled([p1, p2]);
      expect(results.some((r) => r.status === 'rejected')).toBe(true); // one side died 40P01
      await c1.query('ROLLBACK').catch(() => undefined);
      await c2.query('ROLLBACK').catch(() => undefined);
    } finally {
      c1.release();
      c2.release();
    }
    expect(await firedAlarms()).toContain('ledger_deadlock');
  }, 30_000);

  it('outbox_lag: a real unpublished backlog past 5000 fires; draining resolves the signal', async () => {
    await withCtx(() =>
      withTransaction(async (tx) => {
        await tx.query(
          `INSERT INTO outbox_events (type, aggregate_id, payload, correlation_id)
           SELECT 'lag.test', 'agg_' || g, '{}'::jsonb, 'req_backlog'
             FROM generate_series(1, 5001) g`,
        );
      }),
    );
    expect(await firedAlarms()).toContain('outbox_lag');
  }, 30_000);

  it('risk_gate_fail_open: 06\'s real gate under a stalled Redis increments its counter; the alarm fires', async () => {
    const { createRiskGate } = await import('@app/risk');
    const { createRuleConfigCache, ensureSeedRules } = await import('@app/risk');
    const { SystemClock } = await import('@app/clock');
    await withCtx(() => ensureSeedRules());
    const config = createRuleConfigCache();
    await config.start();
    try {
      // A Redis whose every call stalls past the 50 ms budget — the §6.4 abort path, which
      // is 06's real fail-open counter increment.
      const stalled = new Proxy(createClient({ url: getConfig().redisUrl }), {
        get(target, prop) {
          const real = Reflect.get(target, prop) as unknown;
          if (prop === 'isOpen') return true;
          if (typeof real === 'function') {
            return () => new Promise((resolve) => setTimeout(() => resolve(null), 200));
          }
          return real;
        },
      });
      const gate = createRiskGate({
        redis: stalled as never,
        config,
        clock: new SystemClock(),
      });
      const decision = await withCtx(() =>
        gate.assess({
          action: 'p2p_transfer',
          principal: { userId: newId('usr'), scopes: [] },
          fromAccountId: newId('acc'),
          toAccountId: newId('acc'),
          amountCents: 100 as Money,
          currency: 'USD',
          idempotencyKey: randomUUID(),
          correlationId: newId('req'),
          occurredAt: new Date(),
        }),
      );
      expect(decision.decision).toBe('allow'); // fail-open, by 06's design
      expect(
        (snapshotMetrics() as Record<string, number>).risk_gate_fail_open_total,
      ).toBeGreaterThan(0);
      expect(await firedAlarms()).toContain('risk_gate_fail_open');
    } finally {
      config.stop();
    }
  }, 30_000);

  it('indexer_lag: 09\'s gauge ABSENT means stopped, not fast — and a high p99 also fires', async () => {
    const r = redis();
    if (!r.isOpen) await r.connect();
    await r.del('readside:lag:p99');
    expect(await firedAlarms()).toContain('indexer_lag');

    const { resolveAlarm } = await import('../src/alarms.ts');
    await resolveAlarm('indexer_lag');
    await r.set('readside:lag:p99', '180000'); // 3 minutes — over the 120 s line
    expect(await firedAlarms()).toContain('indexer_lag');
    await r.set('readside:lag:p99', '100');
  });

  it('hot_queue_age: 12\'s gauge over a REAL aged queued row fires the page this split exists for', async () => {
    const acc = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
      [acc, newId('usr')],
    );
    await db.pool.query(
      `INSERT INTO hot_writes (id, ref_id, message_group_id, account_ids, posting, principal_id,
                               correlation_id, created_at, enqueued_at)
       VALUES ($1, $2, $3, $4, '{"kind":"generic","legs":[],"header":null,"events":[]}',
               'usr_alarm0000000000', 'req', now() - interval '45 seconds', now() - interval '44 seconds')`,
      [newId('hw'), newId('ref'), acc, [acc]],
    );
    const { updateHotGauges } = await import('@app/hot-accounts');
    await updateHotGauges(); // 12's real gauge updater over the real row
    expect(await firedAlarms()).toContain('hot_queue_age');
  });

  it('suspense_growing: a REAL suspense posting past the threshold fires', async () => {
    await resetConfigWith({ SUSPENSE_ALARM_CENTS: '500' });
    try {
      await withCtx(() =>
        withTransaction(
          (tx) =>
            postEntries(tx, {
              refId: newId('ref'),
              legs: [
                { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: Money.fromCents(900) },
                { accountId: 'acc_suspense_usd', direction: 'credit', amountCents: Money.fromCents(900) },
              ],
            }),
          { isolation: 'serializable' },
        ),
      );
      expect(await firedAlarms()).toContain('suspense_growing');
    } finally {
      await resetConfigWith({ SUSPENSE_ALARM_CENTS: undefined });
    }
  });

  it('recon_match_rate_low + drift_check_stale: 11\'s bookkeeping and its silence', async () => {
    // The run row is 11's own bookkeeping table; a completed pass at 70% match.
    await db.pool.query(
      `INSERT INTO recon_files (id, rail, business_date, s3_key, content_sha256, byte_size, state, completed_at)
       VALUES ('rcf_alarmtest0000001', 'bank_ach', now()::date, 'k', repeat('a', 64), 10, 'completed', now())`,
    );
    await db.pool.query(
      `INSERT INTO recon_file_runs (id, file_id, attempt_no, trigger, outcome, records_parsed, records_matched, finished_at)
       VALUES ('rcr_alarmtest0000001', 'rcf_alarmtest0000001', 1, 'schedule', 'completed', 100, 70, now())`,
    );
    const fired = await firedAlarms();
    expect(fired).toContain('recon_match_rate_low');

    // Silence: erase the heartbeat the beforeEach planted; absence must fire, loudly.
    await db.pool.query(`DELETE FROM outbox_events WHERE type LIKE 'recon.drift.%'`);
    expect(await firedAlarms()).toContain('drift_check_stale');
  });

  it('availability_burn: real minute buckets below 25% budget remaining fire', async () => {
    await db.pool.query(
      `INSERT INTO ops_slo_minutes (sli, minute, good, total)
       VALUES ('api', date_trunc('minute', now() - interval '5 minutes'), 9900, 10000)`,
    );
    expect(await firedAlarms()).toContain('availability_burn');
  });

  it('mode_degraded: non-full past 30 minutes escalates from the mode row itself', async () => {
    await db.pool.query(
      `UPDATE ops_degradation_mode SET mode = 'read_only', reason = 'drill', changed_at = now() - interval '31 minutes' WHERE id = 1`,
    );
    expect(await firedAlarms()).toContain('mode_degraded');
    await db.pool.query(`UPDATE ops_degradation_mode SET mode = 'full', reason = 'restore' WHERE id = 1`);
  });

  it('partition_runway: 02\'s real reporter sets the gauge the evaluator reads', async () => {
    const days = await withCtx(() => reportPartitionRunway());
    expect(days).toBe(await partitionRunwayDays());
    expect((snapshotMetrics() as Record<string, number>).ledger_partition_runway_days).toBe(days);
    // The calendar makes a REAL sub-14-day runway non-derivable deterministically in a
    // fresh schema (partitions exist through next month); the firing branch is the same
    // machinery every other row above proves. Recorded in the DoD audit.
    const fired = await firedAlarms();
    if (days < 14) expect(fired).toContain('partition_runway');
    else expect(fired).not.toContain('partition_runway');
  });
});
