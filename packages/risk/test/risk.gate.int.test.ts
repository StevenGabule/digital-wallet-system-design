/**
 * §9 — the sync gate against REAL Redis and Postgres: thresholds, ordering, the 50 ms
 * budget, both fail modes, and every §9 concurrency claim with `Promise.all`.
 */
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type RedisClientType } from 'redis';
import { getConfig, redis } from '@app/config';
import { newId, runWithContext } from '@app/core';
import { withTransaction } from '@app/db';
import type { RiskContext, RiskGate } from '@app/ledger';
import { useTestSchema, waitFor } from '@app/test-support';
import { SystemClock } from '@app/clock';
import { createRiskGate } from '../src/evaluator.ts';
import { createRuleConfigCache, ensureSeedRules, type RuleConfigCache } from '../src/config-cache.ts';
import { freezeAccount, requireStepUp } from '../src/state.ts';

const db = useTestSchema();
const clock = new SystemClock();

let config: RuleConfigCache;
let gate: RiskGate;

beforeAll(async () => {
  const r = redis();
  if (!r.isOpen) await r.connect();
});

beforeEach(async () => {
  await ensureSeedRules();
  config = createRuleConfigCache();
  await config.start();
  gate = createRiskGate({ redis: redis(), config, clock });
});

function ctx(overrides: Partial<RiskContext> = {}): RiskContext {
  const userId = overrides.principal?.userId ?? newId('usr');
  return {
    action: 'p2p_transfer',
    principal: { userId, scopes: ['wallet:write'] },
    fromAccountId: newId('acc'),
    toAccountId: newId('acc'),
    amountCents: 1_000 as RiskContext['amountCents'],
    currency: 'USD',
    idempotencyKey: `idem_${randomUUID()}`,
    correlationId: `req_${randomUUID()}`,
    occurredAt: new Date(),
    ...overrides,
  };
}

const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

describe('thresholds (§6.1)', () => {
  it('R4 amount ceiling: exactly the ceiling passes, one cent more blocks — with no Redis I/O', async () => {
    // R3's 200k daily limit sits BELOW R4's 500k ceiling with the shipped defaults — a
    // single 500k movement trips R3 first. Disable R3 to isolate the boundary under test.
    await db.pool.query(
      `UPDATE risk_rules SET enabled = false, version = version + 1 WHERE rule_key = 'velocity_amount'`,
    );
    await config.forceReload();
    const at = await gate.assess(ctx({ amountCents: 500_000 as RiskContext['amountCents'] }));
    expect(at.decision).toBe('allow');
    const user = newId('usr');
    const over = await gate.assess(
      ctx({
        principal: { userId: user, scopes: [] },
        amountCents: 500_001 as RiskContext['amountCents'],
      }),
    );
    expect(over).toEqual({ decision: 'block', reason: 'amount_ceiling_exceeded' });
    // Phase-0 blocks never increment velocity (§6.2): no bucket exists for this user.
    const minute = Math.floor(Date.now() / 60_000);
    expect(await redis().get(`risk:vel:${user}:${minute}`)).toBeNull();
  });

  it('R2 velocity: the 6th distinct attempt inside the window blocks', async () => {
    const principal = { userId: newId('usr'), scopes: [] };
    for (let i = 0; i < 5; i += 1) {
      expect((await gate.assess(ctx({ principal }))).decision).toBe('allow');
    }
    expect(await gate.assess(ctx({ principal }))).toEqual({
      decision: 'block',
      reason: 'velocity_exceeded',
    });
  });

  it('R3 daily limit: sum + amount at the boundary passes; above blocks', async () => {
    const principal = { userId: newId('usr'), scopes: [] };
    const hour = Math.floor(Date.now() / 3_600_000);
    await redis().set(`risk:sum:${principal.userId}:${hour}`, '199000');
    const boundary = await gate.assess(
      ctx({ principal, amountCents: 1_000 as RiskContext['amountCents'] }),
    );
    expect(boundary.decision).toBe('allow'); // 199000 + 1000 = maxCents exactly, not over
    const over = await gate.assess(
      ctx({ principal, amountCents: 1_001 as RiskContext['amountCents'] }),
    );
    expect(over).toEqual({ decision: 'block', reason: 'daily_limit_exceeded' });
  });

  it('R7/R9 device rules block; R8 flags without blocking; null device skips them all', async () => {
    const device = `dev_${randomUUID()}`;
    for (let i = 0; i < 5; i += 1) {
      await redis().sAdd(`risk:devusers:${device}`, newId('usr'));
    }
    const shared = await gate.assess(ctx({ deviceId: device }));
    expect(shared).toEqual({ decision: 'block', reason: 'device_shared' });

    const struck = `dev_${randomUUID()}`;
    await redis().set(`risk:devrep:${struck}`, '3');
    expect(await gate.assess(ctx({ deviceId: struck }))).toEqual({
      decision: 'block',
      reason: 'device_reputation',
    });

    // Null device: the same strikes cannot block (rules skip, they do not fail).
    expect((await gate.assess(ctx())).decision).toBe('allow');

    // R8: 11 users on one IP → allow + a flagged decision row.
    const ip = '203.0.113.7';
    for (let i = 0; i < 11; i += 1) await redis().sAdd(`risk:ipusers:${ip}`, newId('usr'));
    const principal = { userId: newId('usr'), scopes: [] };
    const flagged = await gate.assess(ctx({ principal, ipAddress: ip }));
    expect(flagged.decision).toBe('allow');
    // The forensics row is written fire-and-forget AFTER the decision returns (§6.2).
    await waitFor(async () => {
      const { rows } = await db.pool.query(
        `SELECT 1 FROM risk_decisions WHERE user_id = $1`,
        [principal.userId],
      );
      return rows.length > 0;
    });
    const { rows } = await db.pool.query<{ signals: string[] }>(
      `SELECT signals FROM risk_decisions WHERE user_id = $1`,
      [principal.userId],
    );
    expect(rows[0]?.signals).toContain('ip_multi_user');
  });

  it('R0 beats R1 when both are set; denylist blocks at phase 0', async () => {
    const userId = newId('usr');
    await db.pool.query(
      `INSERT INTO risk_subject_state (user_id, frozen, frozen_at, step_up_required, step_up_set_at)
       VALUES ($1, true, now(), true, now())`,
      [userId],
    );
    expect(await gate.assess(ctx({ principal: { userId, scopes: [] } }))).toEqual({
      decision: 'block',
      reason: 'account_frozen',
    });

    await db.pool.query(
      `INSERT INTO risk_denylist (kind, value, reason, added_by) VALUES ('ip', '198.51.100.9', 'test', 'test')`,
    );
    await config.forceReload();
    expect(await gate.assess(ctx({ ipAddress: '198.51.100.9' }))).toEqual({
      decision: 'block',
      reason: 'ip_denied',
    });
  });
});

describe('the 50 ms budget (§6.4)', () => {
  it('holds its own budget: 500 warm assessments, p50 ≤ 5 ms, p99 ≤ 50 ms, zero fail-opens', async () => {
    const principal = { userId: newId('usr'), scopes: [] };
    // Warm: connection, script cache, state write-back.
    await gate.assess(ctx({ principal, amountCents: 1 as RiskContext['amountCents'] }));
    const latencies: number[] = [];
    for (let i = 0; i < 500; i += 1) {
      const c = ctx({ principal: { userId: newId('usr'), scopes: [] } });
      const t0 = performance.now();
      await gate.assess(c);
      latencies.push(performance.now() - t0);
    }
    latencies.sort((a, b) => a - b);
    const p50 = latencies[250] ?? 0;
    const p99 = latencies[494] ?? 0;
    expect(p50, `p50=${p50.toFixed(2)}ms`).toBeLessThanOrEqual(5);
    expect(p99, `p99=${p99.toFixed(2)}ms`).toBeLessThanOrEqual(50);
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM risk_decisions WHERE outcome = 'fail_open'`,
    );
    expect(rows[0]).toMatchObject({ n: 0 });
  });

  it('aborts deterministically: a 60 ms Redis stall → allow, fail_open, inside ~50–80 ms', async () => {
    // A manual stub, not a Proxy: node-redis private-field brand checks reject proxied
    // receivers, which would fail the gate instantly instead of stalling it.
    const real = redis();
    const stall = async <T>(fn: () => Promise<T>): Promise<T> => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return fn();
    };
    const stalled = {
      get isOpen() {
        return real.isOpen;
      },
      connect: () => real.connect(),
      scriptLoad: (script: string) => stall(() => real.scriptLoad(script)),
      evalSha: (sha: string, opts: unknown) =>
        stall(() => (real.evalSha as (s: string, o: unknown) => Promise<unknown>)(sha, opts)),
      hSet: real.hSet.bind(real),
      expire: real.expire.bind(real),
    } as unknown as RedisClientType;
    const slowGate = createRiskGate({ redis: stalled, config, clock });

    const t0 = performance.now();
    const decision = await slowGate.assess(ctx());
    const elapsed = performance.now() - t0;
    expect(decision.decision).toBe('allow');
    expect(elapsed).toBeGreaterThanOrEqual(45);
    expect(elapsed).toBeLessThan(90);
    // Forensics land fire-and-forget after the decision returns.
    await waitFor(async () => {
      const { rows } = await db.pool.query(
        `SELECT count(*)::int AS n FROM risk_decisions WHERE outcome = 'fail_open'`,
      );
      return Number(rows[0]?.n) >= 1;
    });
  });

  it('Redis down: counter rules skipped, phase-0 still blocks, FROZEN USERS STILL BLOCKED', async () => {
    const dead = createClient({ url: 'redis://127.0.0.1:9' }) as RedisClientType;
    const deadGate = createRiskGate({ redis: dead, config, clock });

    // Fail-open allow for a clean user.
    const clean = await deadGate.assess(ctx());
    expect(clean.decision).toBe('allow');

    // Phase 0 needs no Redis: the ceiling still blocks.
    expect(
      (await deadGate.assess(ctx({ amountCents: 9_999_999 as RiskContext['amountCents'] })))
        .reason,
    ).toBe('amount_ceiling_exceeded');

    // The one fail-open that must never happen: a frozen user moving money.
    const frozen = newId('usr');
    await db.pool.query(
      `INSERT INTO risk_subject_state (user_id, frozen, frozen_at) VALUES ($1, true, now())`,
      [frozen],
    );
    expect(await deadGate.assess(ctx({ principal: { userId: frozen, scopes: [] } }))).toEqual({
      decision: 'block',
      reason: 'account_frozen',
    });
  });

  it('gate.fail_mode=closed inverts the choice: Redis down → block risk_unavailable', async () => {
    await db.pool.query(
      `UPDATE risk_rules SET params = '{"mode": "closed"}', version = version + 1
        WHERE rule_key = 'gate.fail_mode'`,
    );
    await config.forceReload();
    const dead = createClient({ url: 'redis://127.0.0.1:9' }) as RedisClientType;
    const deadGate = createRiskGate({ redis: dead, config, clock });
    expect(await deadGate.assess(ctx())).toEqual({ decision: 'block', reason: 'risk_unavailable' });
  });
});

describe('concurrency (§9, Promise.all)', () => {
  it('10 simultaneous assessments with max 5 → exactly 5 allow, 5 block', async () => {
    const principal = { userId: newId('usr'), scopes: [] };
    const results = await Promise.all(
      Array.from({ length: 10 }, () => gate.assess(ctx({ principal }))),
    );
    expect(results.filter((r) => r.decision === 'allow')).toHaveLength(5);
    expect(
      results.filter((r) => r.decision === 'block' && r.reason === 'velocity_exceeded'),
    ).toHaveLength(5);
  });

  it('10 assessments sharing one Idempotency-Key advance the velocity bucket by exactly 1', async () => {
    const principal = { userId: newId('usr'), scopes: [] };
    const idempotencyKey = `idem_${randomUUID()}`;
    await Promise.all(
      Array.from({ length: 10 }, () => gate.assess(ctx({ principal, idempotencyKey }))),
    );
    const minute = Math.floor(Date.now() / 60_000);
    const bucket = await redis().get(`risk:vel:${principal.userId}:${minute}`);
    expect(bucket).toBe('1');
  });

  it('5 concurrent freezeAccount calls: one action row, one event, four {changed:false}', async () => {
    const userId = newId('usr');
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        run(() =>
          withTransaction(
            (tx) =>
              freezeAccount(tx, {
                userId,
                source: 'system',
                actor: 'test',
                reasonCode: 'test_freeze',
              }),
            { isolation: 'serializable' },
          ),
        ),
      ),
    );
    expect(results.filter((r) => r.changed)).toHaveLength(1);
    expect(results.filter((r) => !r.changed)).toHaveLength(4);
    const { rows: actions } = await db.pool.query(
      `SELECT count(*)::int AS n FROM risk_actions WHERE user_id = $1`,
      [userId],
    );
    expect(actions[0]).toMatchObject({ n: 1 });
    const { rows: events } = await db.pool.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1 AND type = 'risk.account_frozen'`,
      [userId],
    );
    expect(events[0]).toMatchObject({ n: 1 });
  });

  it('step-up: the flag blocks, clearStepUp never deadlocks, the next action passes', async () => {
    const userId = newId('usr');
    const principal = { userId, scopes: [] };
    await run(() =>
      withTransaction((tx) =>
        requireStepUp(tx, { userId, source: 'system', actor: 'test', reasonCode: 'test' }),
      ),
    );
    expect(await gate.assess(ctx({ principal }))).toEqual({
      decision: 'block',
      reason: 'step_up_required',
    });
    // clearStepUp completes FOR A USER WHOSE FLAG IS SET — it never passes through assess.
    const { clearStepUp } = await import('../src/state.ts');
    const cleared = await run(() =>
      withTransaction((tx) => clearStepUp(tx, { userId, actor: userId, challengeId: 'chal_1' })),
    );
    expect(cleared).toEqual({ changed: true });
    const { invalidateSubjectState } = await import('../src/state.ts');
    await invalidateSubjectState(userId);
    expect((await gate.assess(ctx({ principal }))).decision).toBe('allow');
  });
});
