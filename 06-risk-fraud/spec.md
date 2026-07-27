# Split 06 — Risk & Fraud

**Requirements owned:** F11 (fraud and risk screening on every money-moving action), M5 (fraud and risk at two speeds).
**Depends on:** 01 — schema, migration runner, `withTransaction`, `Money`, `Principal`, `enqueueEvent`, `idempotent()`, config, Redis client, structured logging. 02 — the `RiskGate` interface and `RiskContext` type it declares, and the ledger events the async scorer consumes.
**Consumed by:** 02 (P2P transfer), 05 (top-up, cash-out), 07 (merchant payment) — all three call the sync gate. 10 calls this split's freeze primitive rather than building a second one.

---

## 1. Purpose

Two speeds, because the alternatives are both worse than the split.

Put a slow scorer in the request path and every honest user pays for it: N3 gives money movement p50 < 200 ms and p99 < 800 ms, and that budget already contains a `SERIALIZABLE` transaction with row locks. Score purely after the fact and there is a window in which a fraudulent transaction has already committed. **v1 takes the window and bounds it**: a thin rules engine in the write path under a hard 50 ms budget hard-blocks the obvious cases, and an async scorer off the outbox catches the rest within seconds and can freeze the account or force step-up on the next action.

The window is bounded twice over, and this is the whole argument for the design:

- **In time** — commit → async decision, p95 < 5 s. Not a promise about the worst case.
- **In money** — the sync rules cap what can move inside any window regardless of how long the scorer takes. With the shipped defaults (R4 ceiling 5,000.00; R2 five money-moving attempts per 10 minutes) the exposure before a freeze lands is bounded by the sync limits, not by scorer latency. Slow scoring costs recall, never an unbounded loss.

v1 is rules only. No model, no feature store, no training pipeline (X6). The async scorer takes a `Scorer` implementation; exactly one exists, and it is rules.

---

## 2. Scope

### In scope

- `RulesRiskGate` — the real implementation of the `RiskGate` interface 02 declares, replacing 02's allow-all. In-process library, not a service.
- The nine sync rules of §6.1, their Redis counter structures, and the evaluator.
- The 50 ms budget: measurement, abort, and the fail-open behaviour when it is exceeded.
- The async scorer: an SQS consumer off the outbox, deeper rules, a score, and two actions.
- **The freeze primitive** — table, state, and the `freezeAccount` / `unfreezeAccount` functions. One mechanism, used by both this split's scorer and 10's support tooling.
- **Step-up requirement** — set by the scorer, enforced by the gate, cleared on re-authentication.
- Rule configuration in table rows, changeable without a deploy, audited on every change.
- The admin/config HTTP surface of §5.

### Out of scope (and which split owns it instead)

| Not here | Owner |
|---|---|
| Sanctions / OFAC screening, `SanctionsScreener` | **03.** An independent gate on the same write path. Two gates, not one; this split does not absorb it and does not call it. |
| KYC status and `requireKycApproved(userId)` | **03.** Runs before the risk gate and answers a different question. |
| SAR filing workflow, AML case management | **03** (N9). This split's `risk.account_frozen` events and `risk_scores` rows are the natural input; it builds no case workflow. See §11. |
| Support-agent freeze UI/endpoint, four-eyes, dispute linkage, chargebacks | **10.** 10 owns the agent-facing surface and calls `freezeAccount` here. |
| API rate limiting, WAF, bot defence | **01** (edge). Rate limiting protects the service; risk rules protect the money. Different failure modes, different budgets. |
| Merchant-side risk, KYB | **03** (KYB) and **07** (merchant limits). The gate assesses the payer. |
| ML scoring, feature store, training data pipeline, model registry, shadow mode | **Nobody** — X6, deferred. §6.7 is the seam and nothing more. |
| Hot-account write serialization | **12.** |
| Alarm routing, dashboards, correlation-ID propagation | **13.** This split emits the metrics and events; 13 wires them. |

---

## 3. Data model

Six tables, all in the ledger Postgres, none of them written inside a ledger transaction. Migrations under `infra/migrations/` per the manifest's raw-SQL rule.

```sql
-- Immutability guard, shared shape with 02's ledger_entries trigger.
CREATE OR REPLACE FUNCTION risk_reject_mutation() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME;
END $$;

-- ---------------------------------------------------------------- rules
-- Thresholds only. There is no rule DSL: rule_key selects a compiled
-- TypeScript predicate, params supplies its numbers.
CREATE TABLE risk_rules (
  rule_key    text        PRIMARY KEY,
  enabled     boolean     NOT NULL DEFAULT true,
  action      text        NOT NULL CHECK (action IN ('block', 'flag')),
  params      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  version     bigint      NOT NULL DEFAULT 1,
  updated_by  text        NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE risk_rule_audit (
  id         bigserial   PRIMARY KEY,
  rule_key   text        NOT NULL,
  actor      text        NOT NULL,          -- Principal id, or 'system:migration'
  before     jsonb,                          -- null on insert
  after      jsonb       NOT NULL,
  reason     text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_rule_audit_key_idx ON risk_rule_audit (rule_key, created_at DESC);
CREATE TRIGGER risk_rule_audit_immutable BEFORE UPDATE OR DELETE ON risk_rule_audit
  FOR EACH ROW EXECUTE FUNCTION risk_reject_mutation();

-- ------------------------------------------------------------- denylist
-- Small and hard-blocking, so it is held in process memory, not Redis.
CREATE TABLE risk_denylist (
  id         bigserial   PRIMARY KEY,
  kind       text        NOT NULL CHECK (kind IN ('device', 'ip', 'ip_cidr')),
  value      text        NOT NULL,
  reason     text        NOT NULL,
  added_by   text        NOT NULL,
  expires_at timestamptz,                    -- null = permanent
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, value)
);

-- --------------------------------------------------------- subject state
-- Current freeze / step-up state, one row per user. Authoritative.
-- Redis mirrors it; Redis is never the source of truth for a hard block.
CREATE TABLE risk_subject_state (
  user_id            text        PRIMARY KEY,
  frozen             boolean     NOT NULL DEFAULT false,
  frozen_at          timestamptz,
  freeze_reason_code text,
  step_up_required   boolean     NOT NULL DEFAULT false,
  step_up_set_at     timestamptz,
  last_score         smallint,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Append-only log behind that state. Same materialized-current-state-over-
-- immutable-log shape as accounts.balance_cents over ledger_entries (M2).
CREATE TABLE risk_actions (
  id          bigserial   PRIMARY KEY,
  user_id     text        NOT NULL,
  action      text        NOT NULL CHECK (action IN
                ('freeze', 'unfreeze', 'step_up_set', 'step_up_cleared')),
  source      text        NOT NULL CHECK (source IN
                ('async_scorer', 'support_agent', 'system')),
  actor       text        NOT NULL,          -- Principal id, or 'system:risk-scorer'
  reason_code text        NOT NULL,
  case_ref    text,                           -- dsp_* when 10 initiated it
  detail      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_actions_user_idx ON risk_actions (user_id, created_at DESC);
CREATE TRIGGER risk_actions_immutable BEFORE UPDATE OR DELETE ON risk_actions
  FOR EACH ROW EXECUTE FUNCTION risk_reject_mutation();

-- ----------------------------------------------------------- decisions
-- Forensics for the sync gate. Only interesting decisions are stored:
-- decision='block', or signals non-empty, or outcome='fail_open'. A clean
-- allow is a metric increment and nothing else — at 4M money movements/day
-- a row per allow is 1.5B rows/year of "nothing happened".
CREATE TABLE risk_decisions (
  id              bigserial   PRIMARY KEY,
  request_id      text        NOT NULL,
  idempotency_key text        NOT NULL,
  user_id         text        NOT NULL,
  action_type     text        NOT NULL,
  amount_cents    bigint      NOT NULL,
  decision        text        NOT NULL CHECK (decision IN ('allow', 'block')),
  reason          text,
  signals         text[]      NOT NULL DEFAULT '{}',
  outcome         text        NOT NULL CHECK (outcome IN ('evaluated', 'fail_open')),
  elapsed_ms      numeric(6,2) NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_decisions_user_idx ON risk_decisions (user_id, created_at DESC);
CREATE INDEX risk_decisions_idem_idx ON risk_decisions (idempotency_key);

-- -------------------------------------------------------------- scores
-- Async scorer output. Stored when recommended <> 'none' or score >= the
-- configured flag floor; everything below that is a histogram observation.
CREATE TABLE risk_scores (
  id          bigserial   PRIMARY KEY,
  event_id    text        NOT NULL UNIQUE,
  user_id     text        NOT NULL,
  ref_id      text        NOT NULL,
  score       smallint    NOT NULL CHECK (score BETWEEN 0 AND 100),
  signals     text[]      NOT NULL DEFAULT '{}',
  recommended text        NOT NULL CHECK (recommended IN ('none', 'step_up', 'freeze')),
  applied     boolean     NOT NULL,
  scorer      text        NOT NULL,          -- 'rules@1'
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_scores_user_idx ON risk_scores (user_id, created_at DESC);

-- ------------------------------------------------------ consumer dedupe
CREATE TABLE risk_processed_events (
  event_id     text        PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);
```

Retention: `risk_decisions` and `risk_scores` are pruned at 400 days by the same nightly job pattern 11 uses. Neither is partitioned — only interesting rows are stored, so neither exceeds tens of millions of rows.

### Redis structures

Every key is read by the sync gate. Nothing here is authoritative: Redis holds counters that can be rebuilt and a cache of state that is authoritative in Postgres.

| Key | Type | Written by | Read by | TTL | Purpose |
|---|---|---|---|---|---|
| `risk:vel:{userId}:{epochMin}` | string counter | sync gate (`INCR`) | R2 | 900 s | Per-minute attempt buckets. R2 sums the last N buckets with one `MGET`; a sliding window at 1-minute granularity without a sorted set. |
| `risk:sum:{userId}:{epochHour}` | string counter | async consumer (`INCRBY`) | R3 | 90 000 s (25 h) | Settled cents per hour. R3 `MGET`s 24 buckets. Fed from ledger events, so it reflects money that actually moved. |
| `risk:seen:{idempotencyKey}` | string `1` | sync gate (`SET NX`) | sync gate | 900 s | Attempt-counter dedupe. A retry of the same client action must not count twice against velocity. |
| `risk:state:{userId}` | hash `{frozen, stepUp, v}` | gate (read-through), freeze/step-up writers (invalidate) | R0, R1 | 300 s | Mirror of `risk_subject_state`. Miss → Postgres primary-key read. |
| `risk:devusers:{deviceId}` | set of `userId` | sync gate (`SADD`, same script) | R7 | 2 592 000 s (30 d) | Distinct users seen on a device. `SCARD` is the rule input. Written at assess time because the device is an attempt-level fact that no ledger event carries. |
| `risk:ipusers:{ip}` | set of `userId` | sync gate (`SADD`, same script) | R8 | 86 400 s (24 h) | Distinct users seen on an IP in a day. |
| `risk:devrep:{deviceId}` | string counter | async scorer (`INCR`) | R9 | 2 592 000 s (30 d) | Strikes: a freeze, or a confirmed chargeback relayed by 10. |

Every TTL is set on creation with `SET`/`INCR` + `EXPIRE` in the same Lua invocation, never as a separate command that can be lost between them and leave an immortal key.

**Why Redis and not Postgres for counters:** R2 and R3 need a windowed aggregate per user on every money-moving write. In Postgres that is either an index scan over recent rows — inside a 50 ms budget, competing with the ledger for the same connection pool the write path is already bound by (§4.2) — or a second materialized counter table with its own lock contention on the hottest users. Redis gives an O(1) integer read over a pipelined round trip, and losing the counters costs recall for one window, not correctness.

---

## 4. Public interface

Package `@app/risk`. **The sync gate is a library, imported in-process by 02, 05 and 07 — not a service.** A network hop inside a 50 ms budget buys a second timeout, a second deploy, and a second thing that can be down, in exchange for nothing.

`services/risk-scorer` is the only process this split adds, and it is the async consumer.

### 4.1 The gate

`RiskGate` and `RiskContext` are **declared in 02** (`@app/ledger/risk.ts`) so that 02 is buildable alone against its allow-all implementation. This spec is the source of both types; 02 transcribes them verbatim. 06 imports them with `import type`, which `erasableSyntaxOnly` erases, so there is no runtime package cycle.

```ts
import type { Money, Principal } from '@app/core';

export type RiskActionType = 'transfer' | 'topup' | 'withdrawal' | 'payment';

export type RiskCounterparty =
  | { kind: 'wallet'; walletId: string; userId: string }
  | { kind: 'merchant'; merchantId: string }
  | { kind: 'bank'; fundingSourceId: string }
  | { kind: 'card'; fundingSourceId: string };

/** Constructed by 02, 05 and 07. Every field is required; optionality is
 *  expressed as `| null`, never by omitting the key, so a caller that forgets
 *  one fails to compile instead of silently disabling a rule. */
export interface RiskContext {
  /** 01's correlation id for this request. Copied to risk_decisions. */
  readonly requestId: string;
  /** The client's Idempotency-Key. Dedupes the attempt counter (§6.3). */
  readonly idempotencyKey: string;
  /** The authenticated caller. */
  readonly principal: Principal;
  readonly action: RiskActionType;
  /** Whose risk this is: the user being debited. For a merchant payment this
   *  is the payer, never the merchant. */
  readonly subjectUserId: string;
  /** acc_* of the wallet being debited. */
  readonly subjectWalletId: string;
  /** Integer cents. The gross amount leaving the subject's wallet — for a
   *  fee-bearing merchant payment, the payer's single debit leg, not the
   *  merchant's net credit. */
  readonly amount: Money;
  readonly counterparty: RiskCounterparty;
  readonly device: {
    /** Client-supplied device id header. null for server-initiated flows
     *  (scheduled cash-out, webhook-driven retry) — device rules skip, they
     *  do not block. */
    readonly deviceId: string | null;
    /** Peer IP as resolved by 01's edge, already un-proxied. */
    readonly ip: string;
    readonly userAgentHash: string | null;
  };
  /** Request time from 01's injectable clock. Never `new Date()` inside a rule. */
  readonly at: Date;
}

export type RiskDecision = { decision: 'allow' | 'block'; reason?: string };

export interface RiskGate {
  assess(ctx: RiskContext): Promise<RiskDecision>;
}
```

**Call contract, binding on 02, 05 and 07:**

1. `assess` is called **once per causal event, at initiation only.** Never on a saga continuation step, never on a webhook-driven settlement, never on a compensation, never on a `GET`. A saga that has already called an external rail is past the point where blocking helps (§6.5).
2. `assess` is called **before `withTransaction` opens, never inside it.** A Redis round trip inside a `SERIALIZABLE` transaction holding account row locks in sorted order converts a 2 ms cache read into 2 ms of lock contention on the hottest accounts in the system.
3. `assess` is called **after** 03's `requireKycApproved` and sanctions screening, and **after** idempotency-key admission (M3). A replayed request returns the stored response and never reaches the gate.
4. `decision === 'block'` maps to `403` with the `reason` as the error code. The caller does no ledger work and writes no idempotency response beyond the failure. The reason vocabulary is closed — §6.1 and §6.6 list every value.

```ts
/** Wired at each service's composition root, replacing 02's allow-all. */
export function createRiskGate(deps: {
  redis: RedisClient;
  pg: Pool;
  clock: Clock;
  config: RuleConfigCache;
  budgetMs?: number;      // default 50
}): RiskGate;

export class RulesRiskGate implements RiskGate {
  assess(ctx: RiskContext): Promise<RiskDecision>;
}
```

### 4.2 Freeze and step-up

These run inside a caller-supplied transaction so that the state row, the append-only action row and the outbox event commit together — non-negotiable 6.

```ts
export type FreezeSource = 'async_scorer' | 'support_agent' | 'system';

export interface FreezeInput {
  userId: string;
  source: FreezeSource;
  actor: string;          // Principal id, or 'system:risk-scorer'
  reasonCode: string;
  caseRef?: string;       // dsp_* when 10 initiated it
  detail?: Record<string, unknown>;
}

/** Idempotent: freezing an already-frozen user writes no second action row
 *  and emits no second event, and returns { changed: false }. */
export function freezeAccount(tx: Tx, input: FreezeInput): Promise<{ changed: boolean }>;

/** Support-only. `source: 'async_scorer'` is rejected with UnfreezeNotPermitted:
 *  a rule that froze an account cannot decide it was wrong. */
export function unfreezeAccount(
  tx: Tx,
  input: FreezeInput & { source: 'support_agent'; caseRef: string },
): Promise<{ changed: boolean }>;

export function requireStepUp(tx: Tx, input: {
  userId: string; source: FreezeSource; actor: string; reasonCode: string;
}): Promise<{ changed: boolean }>;

/** Called by 01's auth flow after a successful re-authentication.
 *  Never passes through `assess` — see §8, step-up deadlock. */
export function clearStepUp(tx: Tx, input: {
  userId: string; actor: string; challengeId: string;
}): Promise<{ changed: boolean }>;

export function getSubjectState(userId: string): Promise<{
  frozen: boolean; frozenAt: Date | null; freezeReasonCode: string | null;
  stepUpRequired: boolean; lastScore: number | null;
}>;
```

All four mutators invalidate `risk:state:{userId}` after the transaction commits. A failed invalidation is a logged warning, not an error: the key's 300 s TTL bounds the staleness, and §6.2 explains why a stale *frozen* flag can never let a debit through.

### 4.3 The scorer seam (X6)

```ts
export interface ScoreInput {
  eventId: string;
  type: string;                 // 'transfer.completed', …
  refId: string;
  userId: string;
  walletId: string;
  amount: Money;
  counterparty: RiskCounterparty;
  occurredAt: Date;
}

export interface ScoreResult {
  score: number;                // 0–100
  signals: string[];
  recommended: 'none' | 'step_up' | 'freeze';
}

export interface Scorer {
  readonly name: string;        // persisted to risk_scores.scorer
  score(input: ScoreInput): Promise<ScoreResult>;
}

export class RulesScorer implements Scorer {}   // the only implementation
```

One interface, one implementation. There is no `ModelScorer`, no abstract base class waiting for one, no feature store, no shadow mode, no ensemble. The interface exists so that adding a model later is a new class and a config row rather than a rewrite of the consumer — that is the entire extent of the accommodation. **Upgrade trigger:** labeled outcomes exist in volume — 10's confirmed chargebacks and confirmed-fraud freezes — at which point a second `Scorer` is written and selected by config.

---

## 5. HTTP surface

No public routes. This split adds no endpoint a wallet user calls; its effect on the public API is that money-movement POSTs owned by 02, 05 and 07 can now return `403`.

Admin routes are registered on 01's Fastify app under `/v1/admin/risk/*` and require the `risk:admin` scope on `Principal`. None of them moves money, so none requires an `Idempotency-Key`. Every mutating route requires a `reason` in the body and writes an audit row before responding.

| Method & path | Request | Response | Errors |
|---|---|---|---|
| `GET /v1/admin/risk/rules` | — | `200 { rules: [{ ruleKey, enabled, action, params, version, updatedBy, updatedAt }] }` | `401 unauthenticated` · `403 forbidden` |
| `PATCH /v1/admin/risk/rules/:ruleKey` | `If-Match: <version>`; `{ enabled?, action?, params?, reason }` | `200 { rule, version }` | `400 invalid_rule_params` (fails the rule's param schema, §6.6) · `400 reason_required` · `400 if_match_required` · `404 rule_not_found` · `409 rule_version_conflict` · `403 forbidden` |
| `GET /v1/admin/risk/decisions` | `?userId&from&to&limit` (limit ≤ 200) | `200 { decisions: [...], nextCursor }` | `400 invalid_query` · `403 forbidden` |
| `GET /v1/admin/risk/subjects/:userId` | — | `200 { state, recentActions: [...], recentScores: [...] }` | `404 subject_not_found` · `403 forbidden` |
| `POST /v1/admin/risk/denylist` | `{ kind, value, reason, expiresAt? }` | `201 { id, kind, value, expiresAt }` | `400 invalid_denylist_value` (malformed IP/CIDR, empty device id) · `400 reason_required` · `409 denylist_entry_exists` · `403 forbidden` |
| `DELETE /v1/admin/risk/denylist/:id` | `{ reason }` | `204` | `404 denylist_entry_not_found` · `400 reason_required` · `403 forbidden` |

**There is no freeze endpoint here.** `POST /v1/support/accounts/:userId/freeze` belongs to 10, carries 10's four-eyes and dispute linkage, and calls `freezeAccount` from §4.2. Shipping a second freeze route would be a second freeze mechanism by accident.

---

## 6. Mechanisms

### 6.1 The sync rules

Ten rules. `reason` is the closed vocabulary the callers map to `403` codes; `flag` rules annotate `risk_decisions.signals` and allow.

| # | `rule_key` | Inputs | Default threshold (`params`) | Decision | Data, and its cost inside 50 ms |
|---|---|---|---|---|---|
| R0 | `account_frozen` | `subjectUserId` | none — a boolean | `block` `account_frozen` | `risk:state` hash; on miss, Postgres PK read of `risk_subject_state`. Never skipped, never failed open (§6.4). |
| R1 | `step_up_required` | `subjectUserId` | none — a boolean | `block` `step_up_required` | Same read as R0, same hash. Free once R0 has paid for it. |
| R2 | `velocity_count` | `subjectUserId` | `{ windowMin: 10, max: 5 }` | `block` `velocity_exceeded` | `MGET` of 10 `risk:vel` minute buckets, inside the phase-1 script. |
| R3 | `velocity_amount` | `subjectUserId`, `amount` | `{ windowHours: 24, maxCents: 200000 }` | `block` `daily_limit_exceeded` | `MGET` of 24 `risk:sum` hour buckets, same script. Sum + this request's amount. |
| R4 | `amount_ceiling` | `amount`, `action` | `{ maxCents: 500000, perAction: {} }` | `block` `amount_ceiling_exceeded` | `ctx` only. 0 ms, phase 0. |
| R5 | `device_denylist` | `device.deviceId` | denylist membership | `block` `device_denied` | In-process denylist. 0 ms, phase 0. Skipped when `deviceId` is null. |
| R6 | `ip_denylist` | `device.ip` | denylist membership, exact or CIDR | `block` `ip_denied` | In-process denylist. 0 ms, phase 0. |
| R7 | `device_shared` | `device.deviceId` | `{ windowDays: 30, maxUsers: 4 }` | `block` `device_shared` | `SCARD risk:devusers`, same script. |
| R8 | `ip_multi_user` | `device.ip` | `{ windowHours: 24, maxUsers: 10 }` | **`flag`** `ip_multi_user` | `SCARD risk:ipusers`, same script. Flag, not block: carrier-grade NAT and office egress put many honest users on one address, and blocking them is a worse outage than the fraud it prevents. The signal is real, so it feeds the async score instead. |
| R9 | `device_strikes` | `device.deviceId` | `{ maxStrikes: 3 }` | `block` `device_reputation` | `GET risk:devrep`, same script. |

Deliberately absent: anything needing a join. Account age, counterparty history and pattern rules live in the async scorer (§6.8), where a Postgres read costs nothing and the budget does not exist. **A rule earns its place in the sync path only by being answerable from one Redis round trip or from `ctx` itself.**

### 6.2 The evaluator

Three phases, short-circuiting on the first `block`. There is no rule DSL and no priority column — the order below is the order in the code, chosen so the cheapest rules can decline the expensive ones.

```
assess(ctx):
  t0 = now()
  cfg = configCache.current()            # in-process, ≤5 s stale (§6.7)

  # phase 0 — 0 ms, no I/O
  for rule in [R4, R5, R6]:              # amount, device denylist, ip denylist
     if enabled(rule) and rule.hits(ctx, cfg): return block(rule.reason)

  # phase 1 — one Redis round trip, one Lua script, atomic
  #   SET risk:seen:{idem} 1 NX EX 900
  #   if the guard was newly set:  INCR risk:vel:{user}:{minute}; EXPIRE 900
  #   SADD risk:devusers / risk:ipusers (+ EXPIRE), then read:
  #   HGETALL risk:state · MGET 10 vel buckets · MGET 24 sum buckets
  #   SCARD devusers · SCARD ipusers · GET devrep
  try: r = await withBudget(script.eval(...), remaining(t0))
  catch TimeoutError | RedisError: return failOpen(ctx, t0)     # §6.4

  # phase 2 — only on a risk:state miss
  if r.state is MISS:
     st = await withBudget(pg.query('SELECT … WHERE user_id=$1', …), remaining(t0))
     writeBack(risk:state, st, ttl 300)
  if st.frozen:           return block('account_frozen')        # R0
  if st.stepUpRequired:   return block('step_up_required')      # R1
  if r.velCount > cfg.R2.max:                 return block('velocity_exceeded')
  if r.sumCents + ctx.amount > cfg.R3.maxCents: return block('daily_limit_exceeded')
  if r.devUsers > cfg.R7.maxUsers:            return block('device_shared')
  if r.devStrikes >= cfg.R9.maxStrikes:       return block('device_reputation')
  if r.ipUsers > cfg.R8.maxUsers:             signals += 'ip_multi_user'
  return allow(signals)
```

**Increment before read, always.** The script increments the current minute bucket and then reads the window *including* that increment. Because Redis executes the script atomically, N concurrent assessments observe N distinct sums 1…N, so exactly `max` of them pass R2 — a deterministic invariant a `Promise.all` test can assert, rather than a race whose outcome depends on interleaving.

Phase-0 blocks do not increment: a request rejected on its amount never happened as far as velocity is concerned.

The script is loaded with `SCRIPT LOAD` at boot and invoked with `EVALSHA`; a `NOSCRIPT` reply falls back to one `EVAL` of the body and re-caches. **v1 assumes a single Redis, not a cluster** — the script spans keys on several slots. Upgrade trigger: if Redis is ever clustered, hash-tag the per-user keys as `risk:vel:{userId}` and split the device/IP reads into a second pipelined call.

`risk_decisions` is written **after** the response is returned, fire-and-forget, and only for blocks, flags and fail-opens. A dropped forensic row on a crash is acceptable; 2 ms of Postgres inside a 50 ms budget on the busiest path in the system is not.

### 6.3 Who writes which counter

| Counter | Writer | Dedupe | Why there |
|---|---|---|---|
| `risk:vel` — attempts | Sync gate, in the phase-1 script | `risk:seen:{idempotencyKey}` `SET NX` | Velocity is about attempt rate. A retry of one client action is one attempt, and M3's client contract — one key per tap — is exactly what makes the dedupe correct. |
| `risk:sum` — settled cents | Async consumer, off ledger events | `risk_processed_events.event_id` | A money limit must count money that moved, not money that was asked for. An attempt that fails on insufficient funds must not consume the user's daily limit. |
| `risk:devusers`, `risk:ipusers` | Sync gate, same script | set semantics | Device and IP are attempt-level facts; no ledger event carries them. |
| `risk:devrep` — strikes | Async scorer | `event_id` | A strike follows a confirmed outcome, not an attempt. |

### 6.4 The 50 ms budget

The budget is wall-clock from `assess` entry to returned decision, measured with `performance.now()` and recorded on every call as `risk_gate_duration_ms` (histogram) and on stored rows as `risk_decisions.elapsed_ms`. Expected shape: phase 0 is microseconds, phase 1 is one round trip (~1–3 ms same-AZ), phase 2 is one indexed Postgres read on a cache miss. **50 ms is roughly 15× the expected cost; it is a ceiling with an abort behind it, not a target to spend.**

Enforcement: each awaited step runs under `withBudget(promise, remainingMs)` — `Promise.race` against a timer, with the losing Redis reply discarded rather than the connection torn down.

**On budget exhaustion or any Redis error, the gate fails open.** One line of justification: failing closed converts a Redis blip into a total money-movement outage — the bottom rung of requirements §9's ladder — while failing open converts it into a bounded fraud window that the async scorer, which reads Postgres and is not on the budget, still closes within seconds.

Fail-open is narrower than it sounds, and the narrowing is the point:

- Phase-0 rules still run. They need no I/O, so amount ceilings and denylists are enforced even with Redis dead.
- **The frozen and step-up checks never fail open.** Their source of truth is Postgres, and phase 2 reads it directly when Redis is unavailable, fronted by a 10 000-entry / 5 s in-process LRU so an outage cannot convert every request into a database read on the same connection pool the write path is already bound by. Cost: during a Redis outage a freeze takes up to 5 s to be enforced. If Postgres is also down, nothing is moving money at all.
- Only the counter-sourced rules — R2, R3, R7, R8, R9 — are skipped.
- Every fail-open writes `risk_decisions.outcome='fail_open'` and increments `risk_gate_fail_open_total`. The async scorer reads those rows and adds the `recent_fail_open` signal (D6), so an unscreened transaction is scored *more* aggressively afterwards, not less.
- A config row `gate.fail_mode` (`open` | `closed`, default `open`) lets ops invert the choice during an active attack. It is one row in `risk_rules`, with the same audit trail as any threshold — not a mechanism.

### 6.5 Freeze

Freeze state lives in `risk_subject_state` and is enforced **at the gate**, which 02, 05 and 07 already call on every money-moving initiation. That is one enforcement point for one flag.

| Question | Answer |
|---|---|
| What does a freeze stop? | Every *initiation* of a debit from that user's wallet: transfer, cash-out, merchant payment, and the wallet leg of a top-up. |
| Do credits still land? | **Yes.** Bouncing an honest counterparty's money because of someone else's risk decision is the wrong trade, and the credited funds are unspendable anyway — which is the entire point of a freeze. |
| What about a saga already in flight (05)? | It runs to its terminal state. `assess` is not consulted on continuation, settlement or compensation (§4.1, contract 1). Abandoning a saga after the rail was called leaves real money moving with no local record of it, which is strictly worse than either outcome: on settle the funds land in a wallet that cannot spend them; on compensate they return. |
| So a cash-out already past initiation completes? | Yes, and that is stated rather than papered over. The freeze closes the door; a transaction already through it is a reversal (M9, split 10), not a race for the gate to win. The exposure is the set of sagas in flight at freeze time, bounded by R2 and R3. |
| Is 10's support freeze a different mechanism? | **No.** 10's endpoint calls `freezeAccount` with `source: 'support_agent'` and a `caseRef`. Same table, same state row, same event, same enforcement point. Everything different about it — four-eyes, dispute linkage, the agent UI — lives in 10's layer, above the primitive. |
| Can the scorer unfreeze? | Never. `unfreezeAccount` rejects `source: 'async_scorer'`. A rule that froze an account is not the thing that gets to decide it was wrong. |
| Does 06 write `accounts.status`? | No. That column belongs to 02, and two writers on one column is how one freeze becomes two. See §11. |

### 6.6 Step-up

`requireStepUp` sets `step_up_required`; R1 blocks the next money-moving action with `step_up_required`; the client re-authenticates through 01's auth flow, which calls `clearStepUp`; the following action proceeds. One successful step-up clears the flag — it is a speed bump, not a freeze, and R0 wins when both are set.

**The clear path is never gated.** `clearStepUp` is not a money-moving action and does not call `assess`; otherwise the flag would block the only action that can remove it and brick the account. That is a named test (§9).

v1 simplification: 01 ships single-factor auth, so `clearStepUp` accepts any freshly re-authenticated principal and records the `challengeId` for audit. **Upgrade trigger:** when 01 adds a second factor, `clearStepUp` requires that factor's assertion id and rejects a plain session refresh. Until then the control's strength is honestly "re-prove the session", and the spec says so rather than implying more.

### 6.7 Rule configuration without a deploy

`risk_rules` rows carry thresholds; `rule_key` selects a compiled predicate. **No DSL** — no expression language, no user-authored logic, no rule-ordering table. Roughly 120 lines of TypeScript over ten named functions plus a config table is the right size for ten rules, and an expression evaluator would be a new attack surface and a new debugging problem in the write path.

- **Refresh.** Each process polls `SELECT max(version), count(*) FROM risk_rules` every 5 s and reloads the whole table (and the unexpired denylist) when the pair changes. Two integers per process per 5 s.
- **Propagation bound: ≤ 5 s plus poll jitter**, during which different API tasks may evaluate different thresholds. A rule change is not a transaction across the fleet, and pretending otherwise needs coordination that this does not earn. **Upgrade trigger:** if sub-second propagation is ever needed for attack response, add a Redis pub/sub channel that triggers an immediate reload, keeping the poll as the backstop.
- **Audit.** `PATCH` writes the `risk_rules` UPDATE, the `risk_rule_audit` row (`before`, `after`, `actor`, `reason`) and `enqueueEvent(tx, { type: 'risk.rule_changed' })` in one `withTransaction`. `If-Match: <version>` becomes `UPDATE … WHERE rule_key = $1 AND version = $2`; zero rows means `409 rule_version_conflict`.
- **Validation.** Every `rule_key` has a compiled param schema. `{ "max": 0 }` on R2 is `400 invalid_rule_params`, not a fleet-wide block of all money movement.
- **Unknown keys** in the table are ignored with a warning and a metric, so a config row can be added ahead of the deploy that implements it.
- **Boot is fail-closed.** A process whose `risk_rules` load returns zero rows or errors refuses to start. Fail open at request time, fail closed at boot time: an empty rule table is an allow-all gate that looks perfectly healthy.

### 6.8 The async scorer

`services/risk-scorer` consumes SQS queue `risk-scoring`, subscribed to 01's outbox topic. It requires only `{ event_id, type, ref_id, occurred_at }` from the envelope and hydrates everything else from `transactions` and `ledger_entries` by `ref_id` — a deliberately thin field-level contract with four other splits.

Every deep rule reads only 02's ledger tables and this split's own tables. 06 is in parallel group A and takes no schema dependency on 04 or 07, which do not exist yet.

| # | Signal | Condition (config default) | Weight |
|---|---|---|---|
| D1 | `fan_out` | > 8 distinct counterparties in 1 h | 30 |
| D2 | `new_account_velocity` | wallet opened < 24 h ago and ≥ 3 money movements | 25 |
| D3 | `structuring` | ≥ 4 movements in 24 h, each < 90 % of R4's ceiling, summing above it | 35 |
| D4 | `pass_through` | ≥ 80 % of a credit leaves within 15 min to a different counterparty | 30 |
| D5 | `shared_device_strikes` | device seen with ≥ 3 users **and** ≥ 1 strike in 30 d | 25 |
| D6 | `recent_fail_open` | ≥ 1 `outcome='fail_open'` decision for this user in the last hour | 10 |

`score = min(100, Σ weights)`. Thresholds from config: `≥ 80` → `freeze`; `≥ 50` → `step_up`; otherwise `none`.

One `withTransaction` per message performs, in order: `INSERT INTO risk_processed_events … ON CONFLICT DO NOTHING` (zero rows ⇒ already handled ⇒ ack and return), the `risk_scores` insert when the row is worth keeping, the `freezeAccount` / `requireStepUp` call, and `enqueueEvent`. Redis counter maintenance (`risk:sum`, `risk:devrep`) happens after commit; a lost increment costs recall, not correctness.

- **Lag target: p95 < 5 s from commit to decision.** This number is the fraud window's time bound and is measured, not assumed; alarm above 30 s.
- **Ordering.** SQS standard delivery is unordered. Every deep rule is a windowed aggregate rather than a sequence, so out-of-order delivery perturbs a score marginally and can never corrupt state. No FIFO queue — that is 12's tool for a different problem.
- **Poison messages.** `maxReceiveCount: 5` → `risk-scoring-dlq`. A DLQ message alarms and is replayed by hand; it is never dropped, because a dropped event is a money movement nobody scored.

---

## 7. Events

**The sync gate emits no events.** It runs outside `withTransaction`, and `enqueueEvent` requires one; an outbox write from an untransacted path is exactly the shortcut non-negotiable 6 exists to forbid. A block is a `risk_decisions` row, a metric, and the caller's `403`. Everything below is emitted from the async scorer or the admin route, always via `enqueueEvent(tx, e)`.

| Emitted | Payload | Consumed by |
|---|---|---|
| `risk.account_frozen` | `{ userId, source, reasonCode, caseRef?, score?, signals[] }` | 09 (notify), 10 (open a case), 13 (alarm) |
| `risk.account_unfrozen` | `{ userId, actor, reasonCode, caseRef }` | 09, 10, 13 |
| `risk.step_up_required` | `{ userId, reasonCode, score, signals[] }` | 09 (notify), 13 |
| `risk.step_up_cleared` | `{ userId, challengeId }` | 13 |
| `risk.rule_changed` | `{ ruleKey, actor, before, after, reason, version }` | 13 (audit store) |

| Consumed | Required fields | Notes |
|---|---|---|
| `transfer.completed` · `topup.completed` · `withdrawal.completed` · `payment.completed` | `event_id`, `type`, `ref_id`, `occurred_at` | Everything else hydrated by `ref_id`. Deduped on `event_id` in `risk_processed_events`, inside the handler's transaction. At-least-once delivery is assumed, never worked around. |

---

## 8. Failure modes

| # | Failure | Behaviour | Why that behaviour |
|---|---|---|---|
| 1 | **Redis unavailable** (connection refused, cluster down) | Phase 1 errors immediately. Phase 0 rules still evaluated. R0/R1 fall through to Postgres behind a 5 s in-process LRU. R2/R3/R7/R8/R9 skipped. Decision `allow`, `outcome='fail_open'`, metric, alarm. | Correctness of the ledger is untouched; only fraud recall degrades. Failing closed here is a self-inflicted money-movement outage from a cache incident. |
| 2 | **Budget exceeded** (Redis slow, GC pause, network) | Identical to #1: abort at 50 ms, fail open, record, alarm. | The budget is enforced by aborting, so a slow dependency can never spend the caller's N3 budget for it. |
| 3 | **Postgres unavailable during phase 2** | `assess` propagates the error and the request fails. | If Postgres is down there is no ledger write to protect — the caller's transaction was going to fail one line later. Failing open on the *frozen* flag would be the one fail-open that lets a known-bad account move money. |
| 4 | **`risk_rules` empty or unreadable at boot** | Process refuses to start; deploy fails; healthy instances keep serving. | An empty rule table is an allow-all gate with a green health check. |
| 5 | **Rule misconfigured** (`max: 0`, ceiling of 1 cent) | Rejected at `PATCH` by the per-rule param schema. If it still lands, `risk_gate_block_rate` alarms and the change is reverted by another `PATCH` — inside 5 s of propagation. | Validation at the edge, alarm as the backstop. No auto-disable: a rule that disables itself under load is a fraud vector. |
| 6 | **Redis counters lost** (flush, eviction, failover) | Windows restart from zero. Velocity recall degrades for one window; no state is wrong. | Nothing authoritative lives in Redis. `maxmemory-policy` must be `noeviction` on this instance so an eviction is an alarm, not a silent gap. |
| 7 | **Stale `risk:state` after a freeze** | Bounded by the 300 s TTL, and by the 5 s LRU during a Redis outage; invalidation is best-effort on commit. | A freeze that lands seconds late is acceptable; a freeze that never lands is not, which is why the fallback reads Postgres rather than trusting the cache. |
| 8 | **Freeze lands mid-saga** | The saga completes or compensates; the gate is not consulted on continuation (§6.5). | Abandoning a saga after the rail call leaves money moving with no local record. |
| 9 | **Duplicate freeze** (redelivered event, agent double-click) | `freezeAccount` returns `{ changed: false }`; no second action row, no second event. | Idempotent by state comparison, so at-least-once delivery is safe by construction. |
| 10 | **Scorer backlog / DLQ** | Lag alarm at 30 s; DLQ alarms and is replayed by hand. | Backlog stretches the fraud window in time; the money bound (R2, R3) still holds, which is why the window's two bounds are independent. |
| 11 | **Step-up deadlock** | Impossible: `clearStepUp` never calls `assess`. Asserted by test. | Otherwise the flag blocks the only action that clears it. |
| 12 | **Clock skew across API tasks** | Minute/hour buckets are derived from 01's clock; skew shifts a bucket boundary and at worst widens a window by one bucket. | A one-bucket error in a fraud counter is not worth a time-sync mechanism. |

---

## 9. Test plan

Vitest. Integration tests run against the live Compose stack — Postgres on `55433`, Redis on `56380`, LocalStack on `54567` — never mocks. TDD: the failing test first. Tests marked `@needs-02` exercise the ledger and enter CI when 02 lands; they are part of this split's done bar regardless.

**Unit**

| Test | Asserts |
|---|---|
| `rules/thresholds.test.ts` | Every rule at threshold−1 / threshold / threshold+1, including R3's `sum + amount` boundary and R8 flagging rather than blocking. |
| `rules/order.test.ts` | R0 beats R1 when both are set; a phase-0 block short-circuits with the Redis client never called. |
| `rules/skip-null-device.test.ts` | `deviceId: null` skips R5, R7, R9 and never blocks. |
| `config/params.test.ts` | Out-of-range params rejected; unknown `rule_key` ignored with a metric, not a crash. |
| `types/gate.test-d.ts` | `RulesRiskGate satisfies RiskGate` and `RiskContext` matches 02's declaration — interface drift is a compile failure, not a runtime surprise. |

**Integration — the budget**

| Test | Asserts |
|---|---|
| `gate/budget.latency.test.ts` | **The 50 ms budget.** 500 warm assessments against real Redis and Postgres: p50 ≤ 5 ms, p99 ≤ 50 ms, and `outcome='fail_open'` count is exactly zero. Fails the build if the gate cannot hold its own budget on the reference stack. |
| `gate/budget.abort.test.ts` | The abort itself, deterministically: a 60 ms stall injected in front of Redis; `assess` returns between 50 and 60 ms, `decision: 'allow'`, `outcome: 'fail_open'`. |
| `gate/failopen.redis-down.test.ts` | **The fail-open decision.** Redis stopped: allow + `fail_open` row + metric; *and* a frozen user is still blocked via the Postgres fallback; *and* R4/R5/R6 still block. Fail-open means "counter rules skipped", not "gate off". |
| `gate/failmode-closed.test.ts` | `gate.fail_mode = 'closed'` inverts it: same scenario returns `block` with `risk_unavailable`. |

**Integration — concurrency**

| Test | Asserts |
|---|---|
| `gate/velocity.concurrency.test.ts` | `Promise.all` of 10 simultaneous assessments with R2 `max: 5` → exactly 5 `allow` and 5 `block`, from increment-before-read atomicity. Not sequential calls in a suggestive order. |
| `gate/idempotency.concurrency.test.ts` | `Promise.all` of 10 assessments sharing one `Idempotency-Key` → the velocity bucket advances by exactly 1. |
| `state/freeze.concurrency.test.ts` | `Promise.all` of 5 `freezeAccount` calls → one action row, one event, four `{ changed: false }`. |

**Integration — state, config, scorer**

| Test | Asserts |
|---|---|
| `state/freeze.test.ts` | Freeze blocks the next debit initiation; credits still land (`@needs-02`); `unfreezeAccount` rejects `source: 'async_scorer'`; a support unfreeze restores movement. |
| `state/stepup.test.ts` | Step-up blocks, `clearStepUp` releases, the next action passes; and `clearStepUp` completes for a user whose step-up flag is set — the no-deadlock case. |
| `config/hot-reload.test.ts` | A `PATCH` to R2's threshold changes decisions within 5 s with no restart; the audit row records before/after/actor/reason; a stale `If-Match` returns `409`; a process with an empty `risk_rules` refuses to boot. |
| `scorer/dedupe.test.ts` | The same `event_id` delivered twice produces one `risk_scores` row, one action, one emitted event. |
| `scorer/freeze-e2e.test.ts` | Synthetic ledger events tripping D1 + D3 score ≥ 80 → account frozen → the next `assess` blocks with `account_frozen`; commit-to-freeze measured under 5 s. |
| `scorer/stepup-e2e.test.ts` | A score in [50, 80) sets step-up and does not freeze. |
| `scorer/dlq.test.ts` | A poison event lands in the DLQ after 5 receives and is never silently acked. |
| `admin/routes.test.ts` | Every error code in §5, including `403` without the `risk:admin` scope and `400 reason_required` on each mutating route. |

---

## 10. Definition of done

1. `RulesRiskGate` replaces 02's allow-all at the composition roots of 02, 05 and 07, with the `RiskGate` interface and `RiskContext` type unchanged from 02's declaration — verified by `types/gate.test-d.ts`.
2. All ten sync rules implemented, configurable by table row, audited on every change, with no rule DSL in the repository.
3. `gate/budget.latency.test.ts` and `gate/budget.abort.test.ts` pass on the Compose stack; `risk_gate_duration_ms` and `risk_gate_fail_open_total` are exported.
4. The fail-open decision is a tested behaviour in both directions (`failopen.redis-down`, `failmode-closed`), and frozen users are provably still blocked with Redis dead.
5. All three concurrency claims proved with `Promise.all`.
6. The async scorer freezes and forces step-up end to end off real outbox events, deduped on `event_id`, with commit-to-decision measured.
7. **Exactly one freeze mechanism exists.** 10 wires its support endpoint to `freezeAccount`; no other code path writes freeze state; 13's audit checks the claim.
8. No model, no feature store, no training pipeline, no shadow mode — one `Scorer` interface, one `RulesScorer`.
9. Migrations apply forward on an empty database; no `isLocal`, no `NODE_ENV` branching; every reason code in §6.1 and §6.6 is both documented and reachable.

---

## 11. Open questions for the plan

1. **`RiskGate` has no `step_up` decision.** Step-up is encoded as `{ decision: 'block', reason: 'step_up_required' }`, so three callers must branch on a reason string to render a challenge instead of a refusal. `'allow' | 'block' | 'step_up'` would be cleaner. Flagged rather than diverged, per the seam rule — the interface ships as 02 declares it.
2. **Freeze ownership.** The manifest gives "account freeze" to 10, but 10 is built at step 7 and this split needs the primitive in group A. Pinned here as: 06 owns the primitive and the enforcement point, 10 owns the agent-facing surface, four-eyes and case linkage. Confirm at plan time; the alternative — 06 emitting a request event for 10 to execute — leaves 06 untestable alone.
3. **`accounts.status` vs `risk_subject_state.frozen`.** 06 does not write 02's column. If 02's write path independently rejects non-`active` accounts, that is a second, uncoordinated freeze. Proposal: `accounts.status` covers lifecycle (closed, dormant) only, and risk freezes live here. Needs 02's confirmation.
4. **Type location.** `RiskGate` and `RiskContext` are declared in `@app/ledger` per the manifest, forcing a type-only import from 06 into 02. `@app/core` (01) is the more natural home for a contract two packages share and would remove the back-edge entirely. Location only; shape unchanged either way.
5. **No split owns the SAR workflow.** Requirements §9 mandates ongoing AML monitoring with SAR filing; the split table maps N9 to 03, which specs KYC and sanctions, not case filing. This split's `risk.account_frozen` events and `risk_scores` rows are the natural input but it builds no case management. Assign it before 13's audit finds it unclaimed.
6. **Does `Principal` carry scopes?** §5 assumes a `risk:admin` scope. If 01 ships an unscoped `Principal`, either 01 adds scopes or these routes need a different guard — decided in 01's plan, not here.
