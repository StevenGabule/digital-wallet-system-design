/**
 * Split 06 §6.2/§6.4 — RulesRiskGate. Three phases, short-circuiting on the first block:
 * phase 0 needs no I/O; phase 1 is ONE Redis round trip (one Lua script, atomic,
 * increment-before-read); phase 2 is a Postgres read only on a state miss.
 *
 * The 50 ms budget is a ceiling with an abort behind it. On exhaustion or any Redis error
 * the gate FAILS OPEN — narrowly: phase-0 rules still run, and the frozen/step-up checks
 * fall through to Postgres behind a 5 s in-process LRU. Only counter-sourced rules are
 * skipped. `gate.fail_mode = closed` inverts the choice during an active attack.
 */
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import type { RedisClientType } from 'redis';
import { counter, log } from '@app/core';
import { query } from '@app/db';
import type { RiskContext, RiskDecision, RiskGate } from '@app/ledger';
import type { Clock } from '@app/clock';
import { denylistMatches, type RuleConfigCache, type RuleRow } from './config-cache.ts';

export const RISK_BUDGET_MS = 50;

const failOpenTotal = counter('risk_gate_fail_open_total');
const blockTotal = counter('risk_gate_block_total');

/**
 * The phase-1 script. Atomic, so N concurrent assessments observe N distinct sums 1…N —
 * exactly `max` of them pass R2, a deterministic invariant rather than a race.
 *
 * KEYS: [1] seen, [2] state, [3] devusers, [4] ipusers, [5] devrep, [6] lastdev,
 *       [7..7+velN-1] vel buckets (current first), then sumN sum buckets.
 * ARGV: [1] userId, [2] velN, [3] sumN, [4] hasDevice(0/1), [5] hasIp(0/1)
 */
const PHASE1_LUA = `
local newAttempt = redis.call('SET', KEYS[1], '1', 'NX', 'EX', 900)
local velN = tonumber(ARGV[2])
local sumN = tonumber(ARGV[3])
if newAttempt then
  redis.call('INCR', KEYS[7])
  redis.call('EXPIRE', KEYS[7], 900)
  if ARGV[4] == '1' then
    redis.call('SADD', KEYS[3], ARGV[1])
    redis.call('EXPIRE', KEYS[3], 2592000)
    redis.call('SET', KEYS[6], ARGV[1], 'EX', 2592000)
  end
  if ARGV[5] == '1' then
    redis.call('SADD', KEYS[4], ARGV[1])
    redis.call('EXPIRE', KEYS[4], 86400)
  end
end
local state = redis.call('HGETALL', KEYS[2])
local vel = 0
for i = 7, 6 + velN do
  local v = redis.call('GET', KEYS[i])
  if v then vel = vel + tonumber(v) end
end
local sum = 0
for i = 7 + velN, 6 + velN + sumN do
  local v = redis.call('GET', KEYS[i])
  if v then sum = sum + tonumber(v) end
end
local devUsers = 0
local devStrikes = 0
if ARGV[4] == '1' then
  devUsers = redis.call('SCARD', KEYS[3])
  local s = redis.call('GET', KEYS[5])
  if s then devStrikes = tonumber(s) end
end
local ipUsers = 0
if ARGV[5] == '1' then
  ipUsers = redis.call('SCARD', KEYS[4])
end
return {state, vel, sum, devUsers, ipUsers, devStrikes}
`;

interface Phase1Result {
  state: { frozen: boolean; stepUp: boolean } | 'miss';
  vel: number;
  sum: number;
  devUsers: number;
  ipUsers: number;
  devStrikes: number;
}

function num(p: Record<string, unknown> | undefined, key: string, fallback: number): number {
  const v = p?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function withBudget<T>(p: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) return Promise.reject(new Error('risk budget exhausted'));
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('risk budget exhausted')), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  }) as Promise<T>;
}

export interface RiskGateDeps {
  redis: RedisClientType;
  config: RuleConfigCache;
  clock: Clock;
  budgetMs?: number;
}

interface LruEntry {
  frozen: boolean;
  stepUp: boolean;
  atMs: number;
}

export function createRiskGate(deps: RiskGateDeps): RiskGate {
  const budgetMs = deps.budgetMs ?? RISK_BUDGET_MS;
  let scriptSha: string | undefined;
  // 10 000-entry / 5 s LRU fronting the Postgres frozen/step-up fallback (§6.4): a Redis
  // outage must not convert every request into a database read.
  const lru = new Map<string, LruEntry>();
  const LRU_MAX = 10_000;
  const LRU_TTL_MS = 5_000;

  async function ensureConnected(): Promise<void> {
    if (!deps.redis.isOpen) await deps.redis.connect();
  }

  async function runPhase1(ctx: RiskContext, cfg: ReturnType<RuleConfigCache['current']>, remaining: number): Promise<Phase1Result> {
    await withBudget(ensureConnected(), remaining);
    const userId = ctx.principal.userId;
    const nowMs = deps.clock.nowMs();
    const minute = Math.floor(nowMs / 60_000);
    const hour = Math.floor(nowMs / 3_600_000);
    const velN = num(cfg.rules.get('velocity_count')?.params, 'windowMin', 10);
    const sumN = num(cfg.rules.get('velocity_amount')?.params, 'windowHours', 24);
    // An empty Idempotency-Key must not collapse every anonymous retry onto one guard key —
    // fall back to a unique token so the attempt COUNTS but never dedupes.
    const idem = ctx.idempotencyKey !== '' ? ctx.idempotencyKey : `anon:${randomUUID()}`;
    const deviceId = ctx.deviceId;
    const ip = ctx.ipAddress;

    const keys = [
      `risk:seen:${idem}`,
      `risk:state:${userId}`,
      `risk:devusers:${deviceId ?? 'none'}`,
      `risk:ipusers:${ip ?? 'none'}`,
      `risk:devrep:${deviceId ?? 'none'}`,
      `risk:lastdev:${userId}`,
    ];
    for (let i = 0; i < velN; i += 1) keys.push(`risk:vel:${userId}:${minute - i}`);
    for (let i = 0; i < sumN; i += 1) keys.push(`risk:sum:${userId}:${hour - i}`);

    const args = [userId, String(velN), String(sumN), deviceId !== undefined ? '1' : '0', ip !== undefined ? '1' : '0'];

    const evalOnce = async (): Promise<unknown> => {
      if (scriptSha === undefined) {
        scriptSha = (await deps.redis.scriptLoad(PHASE1_LUA)) as string;
      }
      try {
        return await deps.redis.evalSha(scriptSha, { keys, arguments: args });
      } catch (e) {
        if (String(e).includes('NOSCRIPT')) {
          scriptSha = (await deps.redis.scriptLoad(PHASE1_LUA)) as string;
          return deps.redis.evalSha(scriptSha, { keys, arguments: args });
        }
        throw e;
      }
    };

    const raw = (await withBudget(evalOnce(), remaining)) as [string[], number, number, number, number, number];
    const stateArr = raw[0];
    let state: Phase1Result['state'] = 'miss';
    if (stateArr.length > 0) {
      const map = new Map<string, string>();
      for (let i = 0; i < stateArr.length; i += 2) map.set(stateArr[i] ?? '', stateArr[i + 1] ?? '');
      state = { frozen: map.get('frozen') === '1', stepUp: map.get('stepUp') === '1' };
    }
    return { state, vel: raw[1], sum: raw[2], devUsers: raw[3], ipUsers: raw[4], devStrikes: raw[5] };
  }

  /**
   * The LRU fronts Postgres ONLY on the Redis-outage path (§6.4) — an outage must not
   * convert every request into a database read. An ORDINARY `risk:state` miss reads
   * Postgres directly: serving 5 s-stale state on the healthy path would let a cleared
   * step-up (whose invalidation just deleted the Redis key) keep blocking its user.
   */
  async function stateFromPostgres(
    userId: string,
    useLru: boolean,
  ): Promise<{ frozen: boolean; stepUp: boolean }> {
    const nowMs = deps.clock.nowMs();
    if (useLru) {
      const cached = lru.get(userId);
      if (cached !== undefined && nowMs - cached.atMs < LRU_TTL_MS) {
        return { frozen: cached.frozen, stepUp: cached.stepUp };
      }
    }
    const { rows } = await query<{ frozen: boolean; step_up_required: boolean }>(
      `SELECT frozen, step_up_required FROM risk_subject_state WHERE user_id = $1`,
      [userId],
    );
    const state = { frozen: rows[0]?.frozen ?? false, stepUp: rows[0]?.step_up_required ?? false };
    if (lru.size >= LRU_MAX) {
      const oldest = lru.keys().next().value;
      if (oldest !== undefined) lru.delete(oldest);
    }
    lru.set(userId, { ...state, atMs: nowMs });
    return state;
  }

  function writeBackState(userId: string, state: { frozen: boolean; stepUp: boolean }): void {
    void (async () => {
      try {
        await ensureConnected();
        await deps.redis.hSet(`risk:state:${userId}`, {
          frozen: state.frozen ? '1' : '0',
          stepUp: state.stepUp ? '1' : '0',
        });
        await deps.redis.expire(`risk:state:${userId}`, 300);
      } catch {
        // Best-effort cache; the LRU + TTL bound the cost of misses.
      }
    })();
  }

  /** Fire-and-forget forensics (§6.2): only blocks, flags and fail-opens are stored. */
  function record(
    ctx: RiskContext,
    decision: 'allow' | 'block',
    outcome: 'evaluated' | 'fail_open',
    elapsedMs: number,
    reason?: string,
    signals: string[] = [],
  ): void {
    if (decision === 'allow' && outcome === 'evaluated' && signals.length === 0) return;
    void query(
      `INSERT INTO risk_decisions
         (request_id, idempotency_key, user_id, action_type, amount_cents, decision, reason,
          signals, outcome, elapsed_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        ctx.correlationId !== '' ? ctx.correlationId : 'unset',
        ctx.idempotencyKey !== '' ? ctx.idempotencyKey : 'unset',
        ctx.principal.userId,
        ctx.action,
        ctx.amountCents,
        decision,
        reason ?? null,
        signals,
        outcome,
        Math.min(9999.99, Math.round(elapsedMs * 100) / 100),
      ],
    ).catch((err: unknown) => log.warn({ err }, 'risk_decisions write failed'));
  }

  return {
    async assess(ctx: RiskContext): Promise<RiskDecision> {
      const t0 = performance.now();
      const cfg = deps.config.current();
      const block = (reason: string, outcome: 'evaluated' | 'fail_open' = 'evaluated'): RiskDecision => {
        blockTotal.inc();
        record(ctx, 'block', outcome, performance.now() - t0, reason);
        return { decision: 'block', reason };
      };

      const enabled = (key: string): RuleRow | undefined => {
        const rule = cfg.rules.get(key);
        return rule !== undefined && rule.enabled ? rule : undefined;
      };

      // ── phase 0: no I/O ─────────────────────────────────────────────────────────────────
      const ceiling = enabled('amount_ceiling');
      if (ceiling !== undefined) {
        const perAction = (ceiling.params.perAction ?? {}) as Record<string, number>;
        const max = perAction[ctx.action] ?? num(ceiling.params, 'maxCents', 500_000);
        if (Number(ctx.amountCents) > max) return block('amount_ceiling_exceeded');
      }
      if (ctx.deviceId !== undefined && enabled('device_denylist') !== undefined) {
        if (denylistMatches(cfg.denylist, 'device', ctx.deviceId)) return block('device_denied');
      }
      if (ctx.ipAddress !== undefined && enabled('ip_denylist') !== undefined) {
        if (denylistMatches(cfg.denylist, 'ip', ctx.ipAddress)) return block('ip_denied');
      }

      // ── phase 1: one Redis round trip ───────────────────────────────────────────────────
      let r: Phase1Result;
      try {
        r = await runPhase1(ctx, cfg, budgetMs - (performance.now() - t0));
      } catch {
        // §6.4 fail-open — but the frozen and step-up checks NEVER fail open.
        let state: { frozen: boolean; stepUp: boolean };
        try {
          state = await stateFromPostgres(ctx.principal.userId, true);
        } catch (e) {
          // Postgres down too: there is no ledger write to protect — propagate.
          throw e;
        }
        if (state.frozen) return block('account_frozen', 'fail_open');
        if (state.stepUp) return block('step_up_required', 'fail_open');
        if (cfg.failMode === 'closed') return block('risk_unavailable', 'fail_open');
        failOpenTotal.inc();
        record(ctx, 'allow', 'fail_open', performance.now() - t0);
        return { decision: 'allow' };
      }

      // ── phase 2: only on a state miss ───────────────────────────────────────────────────
      let state: { frozen: boolean; stepUp: boolean };
      if (r.state === 'miss') {
        state = await stateFromPostgres(ctx.principal.userId, false);
        writeBackState(ctx.principal.userId, state);
      } else {
        state = r.state;
      }
      if (enabled('account_frozen') !== undefined && state.frozen) return block('account_frozen');
      if (enabled('step_up_required') !== undefined && state.stepUp) return block('step_up_required');

      const velocity = enabled('velocity_count');
      if (velocity !== undefined && r.vel > num(velocity.params, 'max', 5)) {
        return block('velocity_exceeded');
      }
      const daily = enabled('velocity_amount');
      if (daily !== undefined && r.sum + Number(ctx.amountCents) > num(daily.params, 'maxCents', 200_000)) {
        return block('daily_limit_exceeded');
      }
      const shared = enabled('device_shared');
      if (ctx.deviceId !== undefined && shared !== undefined && r.devUsers > num(shared.params, 'maxUsers', 4)) {
        return block('device_shared');
      }
      const strikes = enabled('device_strikes');
      if (ctx.deviceId !== undefined && strikes !== undefined && r.devStrikes >= num(strikes.params, 'maxStrikes', 3)) {
        return block('device_reputation');
      }
      const signals: string[] = [];
      const multi = enabled('ip_multi_user');
      if (ctx.ipAddress !== undefined && multi !== undefined && r.ipUsers > num(multi.params, 'maxUsers', 10)) {
        signals.push('ip_multi_user'); // flag, never block (§6.1 R8)
      }
      record(ctx, 'allow', 'evaluated', performance.now() - t0, undefined, signals);
      return { decision: 'allow' };
    },
  };
}

export class RulesRiskGate implements RiskGate {
  readonly #inner: RiskGate;

  constructor(deps: RiskGateDeps) {
    this.#inner = createRiskGate(deps);
  }

  assess(ctx: RiskContext): Promise<RiskDecision> {
    return this.#inner.assess(ctx);
  }
}
