# Split 13 — Observability & Audit

**Requirements owned:** N8 (every balance change → one immutable audit record), N5 (99.95% API · 99.99% ledger writes)
**Depends on:** 01–12 — patterns only. 01 (`Money`, `withTransaction`, `enqueueEvent`, `Principal`, `idempotent()`, logger, correlation-ID context, outbox envelope) · 02 (`postEntries`, `getBalance`, `accounts`, `ledger_entries`, `shard`) · 10 (the `audit` schema, its roles, its hash-chain shape) · every split's events, metrics and tests.
**Consumed by:** nothing. This is the last split, deliberately, so it audits what was built rather than what was planned.

---

## 1. Purpose

Two jobs that are the same job.

**Prove the system can say what happened.** Every ledger mutation lands in a store the application cannot read, cannot rewrite, and does not know how to write to. Every request carries one identifier from the HTTP edge through the transaction, the outbox, the consumer, the rail and back through a webhook two days later. A money movement produces a span tree that answers *where did this transfer's 600 ms go* with a number, not a guess.

**Prove the project built what it claimed.** Manifest §11 says every `F*`, `N*` and `M*` is claimed by exactly one split and that 13 audits that claim. This split makes that a build step: a checked-in map from requirement ID to owning split to the named test that discharges it, loaded into Postgres, checked by three SQL assertions against a real test run. An unclaimed requirement fails the build. A requirement claimed with no passing test behind it fails the build. Two splits claiming the same requirement without declaring how they divide it fails the build.

13 adds instrumentation and verification. It changes no other split's interface. Where a split already built the thing — 10's audit store, 09's grant tests, 04's PAN test — 13 consumes and re-runs it rather than building a second one.

---

## 2. Scope

### In scope

```
packages/
  observability/   @app/observability   spans, trace context, propagation helpers,
                                        degradation mode client + Fastify plugin,
                                        SLI recorder, audit-chain verifier, coverage checker
services/
  ops/                                  the /ops router, /livez, /readyz, the SLO roller,
                                        the trace-anchor consumer, the nightly chain verifier
infra/
  migrations/1300_audit_ledger_mutations.sql
  migrations/1301_ops_schema.sql
  migrations/1302_read_only_guard.sql
  migrations/1303_coverage.sql
  coverage/requirements.yaml            the map — the artifact this split exists for
```

| Area | Content |
|---|---|
| Correlation-ID propagation | The seven-hop contract, where the ID is minted, how it survives the outbox, how a webhook rejoins hours later. Conformance test per hop. |
| Saga tracing | `Span`, `withSpan`, the trace/link model, `ops.spans`, the money-movement span tree, `GET /ops/traces/:correlationId`. |
| The N8 audit store | `audit.ledger_mutations` — hash-chained, trigger-written, application role holds **no** privilege. Extends 10's `audit` schema; does not duplicate `audit.support_actions`. |
| Degradation ladder | `ops.degradation_mode`, the edge plugin, the database backstop trigger, the transition rules. Resolves 01 §11 Q2. |
| Alarms | Fourteen alarms, each on a signal a split already exports, each with a runbook line. |
| N5 | SLI definitions, `ops.slo_minutes`, the arithmetic, the error-budget surface. |
| **The coverage audit** | `requirements.yaml`, `audit.requirement_coverage`, the three assertions, the gap list. |
| By-construction verification | Re-runs 09 §9.8's grant tests, 04's no-PAN schema test, 10 §9.1's four-eyes tests, and adds the negative controls the owning splits could not write about themselves. |
| Role inventory | One place that names every Postgres role and asserts its grant set. No split owns this today. |

### Out of scope (and which split owns it instead)

| Not here | Owner |
|---|---|
| `audit.support_actions`, the support-action chain, `verifyAuditChain`, the S3 Object-Lock export, `getBalanceAsOf`, `getCorrectionHistory` | **10.** 13 verifies the store's properties hold and extends the schema; it does not rebuild it. |
| The grant tests on `notifier_rw` / `read_side_ro`, the import-ban lint rule | **09** §9.8. 13 re-runs them and adds the mutation test that proves they can fail. |
| The no-PAN schema test and `panGuard()` | **04.** 13 asserts the test exists, runs, and that `panGuard()` is actually mounted on every service. |
| Rule engine, scorer, fraud thresholds | **06.** 13 alarms on its exported metrics. |
| Reconciliation matching, the break queue, the drift job | **11.** 13 alarms on its events. |
| Redis balance cache, FIFO serialization | **12.** |
| Dashboards, paging integration, on-call rotation, log shipping | Not a split. There is no observability vendor in this build; §6.5 says what an alarm *is* here. |
| Multi-region, Aurora topology, deployment IaC | Not a split (X7). |

**Deliberate simplification, stated once.** There is no OpenTelemetry collector, no Prometheus, no Jaeger in the Compose stack — manifest §2 locks it and adding three containers to prove one propagation contract is the wrong trade. Spans land in `ops.spans`, counters land in `ops.slo_minutes`, alarms are structured log lines plus events on the existing bus. The `Span` type is OTel-shaped (`traceId` / `spanId` / `parentSpanId` / `attributes` / `links` / `status`) so the upgrade is an exporter swap behind an unchanged interface. **Upgrade trigger:** the first deployment outside Compose, or trace volume competing with ledger write throughput.

---

## 3. Data model

Four migrations. `audit` and its two roles exist from 10's `0102`; 13 adds one table to that schema rather than a second schema.

### 3.1 `audit.ledger_mutations` — N8

```sql
-- infra/migrations/1300_audit_ledger_mutations.sql
CREATE TABLE audit.ledger_mutations (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_key      text        NOT NULL,
  chain_seq      bigint      NOT NULL,
  txid           bigint      NOT NULL,
  occurred_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  correlation_id text        NOT NULL,
  actor_kind     text        NOT NULL CHECK (actor_kind IN ('user','agent','system','unattributed')),
  actor_id       text        NOT NULL,
  mutation       text        NOT NULL CHECK (mutation IN ('entry_inserted','balance_changed','status_changed')),
  subject_kind   text        NOT NULL CHECK (subject_kind IN ('ledger_entry','account')),
  subject_id     text        NOT NULL,
  ref_id         text,
  shard          integer     NOT NULL,
  before_json    jsonb,
  after_json     jsonb       NOT NULL,
  prev_hash      char(64)    NOT NULL,
  record_hash    char(64)    NOT NULL,
  CONSTRAINT ledger_mutations_chain_uniq UNIQUE (chain_key, chain_seq),
  -- An insert has no "before". Everything else must have one, or it is not an audit record.
  CONSTRAINT ledger_mutations_before_shape
    CHECK ((mutation = 'entry_inserted') = (before_json IS NULL)),
  CONSTRAINT ledger_mutations_ref_shape
    CHECK (mutation <> 'entry_inserted' OR ref_id IS NOT NULL)
);

CREATE INDEX ledger_mutations_by_ref     ON audit.ledger_mutations (ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX ledger_mutations_by_subject ON audit.ledger_mutations (subject_kind, subject_id, occurred_at DESC);
CREATE INDEX ledger_mutations_by_corr    ON audit.ledger_mutations (correlation_id, occurred_at);
CREATE INDEX ledger_mutations_by_txid    ON audit.ledger_mutations (txid);
```

**`chain_key` is `shard::text`**, matching 02's `account_id`-hash shard column. 10 keys its chain on `actor_id` because a support agent's action rate is the natural contention unit; a ledger mutation has no agent, and a globally-keyed chain would serialise all 400 TPS of ledger writes through one row — a hashing scheme that makes the ledger slower is not an audit control, it is an outage. Contention becomes one chain head per shard, which is exactly the concurrency the ledger already tolerates.

**No foreign keys into `public`**, for 10's reason: a mutation record must outlive the monthly partition it describes after cold-archive (requirements §4.3).

**`txid` is the join key.** One `postEntries` call produces N `entry_inserted` rows and M `balance_changed` rows sharing one `txid_current()`. That grouping is who/what/before/after/when for the whole posting without any split passing 13 a correlation object.

```sql
-- Byte-stable serialisation the verifier reproduces years later. Same contract as 10's audit.canonical.
CREATE FUNCTION audit.canonical_mutation(r audit.ledger_mutations) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object(
    'chain_key', r.chain_key, 'chain_seq', r.chain_seq, 'txid', r.txid,
    'occurred_at', to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.USOF'),
    'correlation_id', r.correlation_id, 'actor_kind', r.actor_kind, 'actor_id', r.actor_id,
    'mutation', r.mutation, 'subject_kind', r.subject_kind, 'subject_id', r.subject_id,
    'ref_id', r.ref_id, 'shard', r.shard, 'before_json', r.before_json, 'after_json', r.after_json
  )::text $$;

CREATE FUNCTION audit.chain_link_mutation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = audit, pg_catalog AS $$
DECLARE prev RECORD;
BEGIN
  SELECT m.chain_seq, m.record_hash INTO prev FROM audit.ledger_mutations m
   WHERE m.chain_key = NEW.chain_key ORDER BY m.chain_seq DESC LIMIT 1;
  NEW.chain_seq   := COALESCE(prev.chain_seq, 0) + 1;
  NEW.prev_hash   := COALESCE(prev.record_hash, repeat('0', 64));
  NEW.record_hash := encode(digest(NEW.prev_hash || audit.canonical_mutation(NEW), 'sha256'), 'hex');
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_mutations_chain BEFORE INSERT ON audit.ledger_mutations
  FOR EACH ROW EXECUTE FUNCTION audit.chain_link_mutation();

CREATE TRIGGER ledger_mutations_no_update BEFORE UPDATE ON audit.ledger_mutations
  FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();   -- 10's function, reused
CREATE TRIGGER ledger_mutations_no_delete BEFORE DELETE ON audit.ledger_mutations
  FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();
CREATE TRIGGER ledger_mutations_no_truncate BEFORE TRUNCATE ON audit.ledger_mutations
  FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();
```

`audit.chain_link_mutation` is a near-copy of 10's `audit.chain_link`. Generalising one function over `TG_TABLE_NAME` requires dynamic SQL inside a `SECURITY DEFINER` body, which is the one place in this codebase where an injection would be unrecoverable. Twelve duplicated lines is the cheaper risk, and the duplication is asserted identical by test (§9).

**Grants — one notch stronger than 10's store.**

```sql
REVOKE ALL ON audit.ledger_mutations FROM PUBLIC;
GRANT SELECT ON audit.ledger_mutations TO wallet_audit_reader;
-- wallet_app receives nothing. Not SELECT, not INSERT. The SECURITY DEFINER triggers in §6.3 run
-- as the audit schema's owner, so no application code path — and no SQL injection reachable from
-- one — can read, write, or even detect the contents of this table.
```

10's application role holds `INSERT` on `audit.support_actions` because application code calls `writeAudit`. Nothing calls this table; the trigger is the only writer, so the grant is zero. That difference is the concrete meaning of "independent" here and is asserted by test.

### 3.2 `ops` schema — mode, SLIs, spans, anchors

```sql
-- infra/migrations/1301_ops_schema.sql
CREATE SCHEMA ops;

CREATE TABLE ops.degradation_mode (
  id         smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),   -- one row, forever
  mode       text        NOT NULL CHECK (mode IN ('full','read_only','outage')),
  version    bigint      NOT NULL DEFAULT 1,
  reason     text        NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  actor_id   text        NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ops.degradation_mode (id, mode, reason, actor_id) VALUES (1, 'full', 'initial', 'system');

CREATE TABLE ops.mode_transitions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, from_mode text NOT NULL, to_mode text NOT NULL,
  reason text NOT NULL, actor_id text NOT NULL, changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ops.slo_minutes (
  sli    text        NOT NULL CHECK (sli IN ('api','ledger_write')),
  minute timestamptz NOT NULL CHECK (date_trunc('minute', minute) = minute),
  good   bigint      NOT NULL DEFAULT 0 CHECK (good >= 0),
  total  bigint      NOT NULL DEFAULT 0 CHECK (total >= good),
  PRIMARY KEY (sli, minute)
);

CREATE TABLE ops.spans (
  trace_id char(32) NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$'),
  span_id  char(16) NOT NULL CHECK (span_id  ~ '^[0-9a-f]{16}$'),
  parent_span_id char(16), correlation_id text NOT NULL, service text NOT NULL, name text NOT NULL,
  started_at timestamptz NOT NULL, ended_at timestamptz NOT NULL,
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  status      text    NOT NULL CHECK (status IN ('ok','error')),
  attributes  jsonb   NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attributes) = 'object'),
  links       jsonb   NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(links) = 'array'),
  PRIMARY KEY (trace_id, span_id),
  CONSTRAINT spans_interval CHECK (ended_at >= started_at)
);
CREATE INDEX spans_by_correlation ON ops.spans (correlation_id, started_at);
CREATE INDEX spans_recent         ON ops.spans (started_at DESC);

-- How a webhook two days late rejoins the trace that caused it, without any other split
-- carrying a trace header. Populated by 13's own event consumer (§6.1), never by a call site
-- in another split.
CREATE TABLE ops.trace_anchors (
  anchor_kind    text NOT NULL CHECK (anchor_kind IN
                   ('saga_id','ref_id','rail_op_id','txn_id','dispute_id','network_case_id')),
  anchor_value   text NOT NULL,
  correlation_id text NOT NULL,
  trace_id       char(32) NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (anchor_kind, anchor_value)
);
```

`ops.spans` and `ops.slo_minutes` are swept at `OPS_SPAN_RETENTION_DAYS` (7) and `OPS_SLO_RETENTION_DAYS` (90 — one quarter, because an availability number computed over less than the reporting window is not an availability number).

```sql
GRANT USAGE  ON SCHEMA ops TO wallet_app, wallet_ops, read_side_ro, notifier_rw;
GRANT SELECT ON ops.degradation_mode TO wallet_app, read_side_ro, notifier_rw, wallet_ops;
GRANT UPDATE ON ops.degradation_mode TO wallet_ops;             -- only the ops role flips the ladder
GRANT INSERT ON ops.mode_transitions TO wallet_ops;
GRANT SELECT, INSERT, UPDATE ON ops.slo_minutes TO wallet_app, wallet_ops;
GRANT INSERT, SELECT ON ops.spans, ops.trace_anchors TO wallet_ops;
GRANT INSERT ON ops.spans TO wallet_app;                        -- write-only: emit, never read back
REVOKE ALL ON ops.mode_transitions FROM wallet_app;
```

The API role can read the mode and cannot change it. That asymmetry is the point: a bug in a request handler cannot take the system out of `read_only`, and a compromised API task cannot restore writes.

### 3.3 The coverage map

```sql
-- infra/migrations/1303_coverage.sql
CREATE TABLE audit.coverage_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, started_at timestamptz NOT NULL DEFAULT now(),
  git_sha text NOT NULL,
  map_sha256    char(64) NOT NULL,   -- of requirements.yaml, so a silent loosening is in the history
  report_sha256 char(64) NOT NULL,   -- of the Vitest JSON report consumed
  ok boolean, gap_count integer
);

CREATE TABLE audit.requirement_coverage (
  run_id         bigint NOT NULL REFERENCES audit.coverage_runs(id) ON DELETE CASCADE,
  requirement_id text   NOT NULL CHECK (requirement_id ~ '^[FNMX][0-9]{1,2}$'),
  kind           text   NOT NULL GENERATED ALWAYS AS (left(requirement_id, 1)) STORED,
  statement      text   NOT NULL CHECK (statement <> ''),
  disposition    text   NOT NULL CHECK (disposition IN ('owned','shared','excluded')),
  PRIMARY KEY (run_id, requirement_id)
);

CREATE TABLE audit.requirement_claims (
  run_id         bigint NOT NULL,
  requirement_id text   NOT NULL,
  split          text   NOT NULL CHECK (split ~ '^(0[1-9]|1[0-3])-[a-z-]+$'),
  -- 'sole' for a single owner; for a shared requirement, the half this split owns, in words.
  -- An empty or duplicated role on a shared requirement is what makes "shared" mean something.
  role           text   NOT NULL CHECK (length(role) BETWEEN 4 AND 120),
  PRIMARY KEY (run_id, requirement_id, split),
  FOREIGN KEY (run_id, requirement_id) REFERENCES audit.requirement_coverage(run_id, requirement_id) ON DELETE CASCADE,
  CONSTRAINT claims_role_uniq UNIQUE (run_id, requirement_id, role)
);

CREATE TABLE audit.coverage_discharge (
  run_id         bigint NOT NULL,
  requirement_id text   NOT NULL,
  split          text   NOT NULL,
  test_name      text   NOT NULL CHECK (test_name <> ''),   -- Vitest "suite > name", not a file path
  outcome        text   NOT NULL CHECK (outcome IN ('passed','failed','skipped','missing')),
  PRIMARY KEY (run_id, requirement_id, test_name),
  FOREIGN KEY (run_id, requirement_id) REFERENCES audit.requirement_coverage(run_id, requirement_id) ON DELETE CASCADE
);

GRANT USAGE ON SCHEMA audit TO wallet_ops;
GRANT SELECT, INSERT ON audit.coverage_runs, audit.requirement_coverage,
                        audit.requirement_claims, audit.coverage_discharge TO wallet_ops;
GRANT SELECT ON audit.coverage_runs, audit.requirement_coverage,
                audit.requirement_claims, audit.coverage_discharge TO wallet_audit_reader;
```

The map is keyed on **test name**, not file path. Paths churn under refactors and a stale path silently degrades to "test missing"; a renamed test is a deliberate act and should force a map edit. `claims_role_uniq` is what stops "shared" from becoming a synonym for "unowned": two splits claiming one requirement must state two *different* halves of it.

### 3.4 Role inventory

No split owns the list of Postgres roles today; 02 writes `app_rw`, 09 writes `read_side_ro` and `notifier_rw`, 10 writes `wallet_app` and `wallet_audit_reader`. 13 pins the inventory and asserts it (§9), because a grant test that names a role nobody created passes vacuously.

| Role | Used by | Ledger tables | Notes |
|---|---|---|---|
| `wallet_app` | `services/api`, `services/ledger`, `services/support`, `services/saga-worker`, `services/merchant-payments`, `services/kyc`, `services/funding-sources`, `services/requests` | `SELECT, INSERT`; `UPDATE, DELETE, TRUNCATE` revoked on `ledger_entries` | 02's `app_rw` is this role. Alias resolved here; one name in the migrations. |
| `read_side_ro` | `services/read-api`, `services/read-indexer` | `SELECT` only | 09 §3 |
| `notifier_rw` | `services/notifier` | none — `REVOKE ALL` | 09 §9.8's by-construction claim |
| `wallet_audit_reader` | `GET /support/audit`, `GET /ops/audit/ledger`, `verifyAuditChain` | none | 10 §3.7 |
| `wallet_ops` | `services/ops` | none | new here. Reads mode, writes mode, spans, SLIs, coverage. No ledger grant at all. |
| `wallet_recon` | `services/reconciliation` | `SELECT, INSERT` | 11 posts through `postEntries`; named here because 11 did not name one. |

---

## 4. Public interface

Package `@app/observability`. `Money`, `Tx`, `Principal`, `Logger` and `RequestContext` are imported from 01 and never redefined. `erasableSyntaxOnly` is in force: no enums, no decorators.

### 4.1 Tracing

```ts
export interface SpanLink { readonly traceId: string; readonly reason: string }
export type SpanAttributes = Readonly<Record<string, string | number | boolean>>;

export interface Span {
  readonly traceId: string;          // 32 hex
  readonly spanId: string;           // 16 hex
  readonly parentSpanId: string | undefined;
  readonly name: string;
  setAttribute(k: string, v: string | number | boolean): void;
  addLink(link: SpanLink): void;
  setError(e: unknown): void;
  end(): void;                       // idempotent; a second call is a no-op, not a duplicate row
}

export type AnchorKind = 'saga_id' | 'ref_id' | 'rail_op_id' | 'txn_id' | 'dispute_id' | 'network_case_id';

export function startSpan(name: string, attrs?: SpanAttributes): Span;
export function withSpan<T>(name: string, fn: (s: Span) => Promise<T>, attrs?: SpanAttributes): Promise<T>;
export function currentSpan(): Span | undefined;
export function currentTraceId(): string;              // current, or a zeroed id
/** A NEW root trace linked to whatever caused it. The rule at every async hop. */
export function startLinkedTrace(name: string, links: readonly SpanLink[], attrs?: SpanAttributes): Span;
/** Resolves an external identifier back to the trace that minted it. Reads ops.trace_anchors. */
export function resolveAnchor(kind: AnchorKind, value: string):
  Promise<{ correlationId: string; traceId: string } | undefined>;
/** Re-enters 01's RequestContext plus a linked trace for one consumed domain event. */
export function withEventContext<T>(e: DomainEvent, fn: () => Promise<T>): Promise<T>;
/** Outbound headers for a rail call: X-Correlation-Id and traceparent. */
export function outboundHeaders(): Record<string, string>;
```

### 4.2 Degradation ladder

```ts
export type DegradationMode = 'full' | 'read_only' | 'outage';

export interface ModeState {
  readonly mode: DegradationMode; readonly version: number;
  readonly reason: string; readonly actorId: string; readonly changedAt: Date;
}

/** Process-local, refreshed every MODE_CACHE_MS (1000). Never throws; a read failure keeps the
 *  last known mode and increments ops_mode_stale_reads_total. */
export function currentMode(): DegradationMode;
export function modeState(): Promise<ModeState>;
export function setMode(p: Principal, input:
  { mode: DegradationMode; reason: string; expectedVersion: number }): Promise<ModeState>;
/** onRequest hook, registered once in services/api's plugin list — 01 §2 makes that list the
 *  documented extension point, so this adds no signature and no per-route change. */
export const degradationPlugin: FastifyPluginAsync;

export class SystemReadOnlyError extends AppError {}   // 503 service_read_only
export class SystemOutageError   extends AppError {}   // 503 service_unavailable
```

### 4.3 Availability (N5)

```ts
export type Sli = 'api' | 'ledger_write';

/** In-process counter. Flushed to ops.slo_minutes every SLO_FLUSH_MS (10 000) by services/ops.
 *  Called from an onResponse hook (api) and from the audit trigger's counterpart (ledger_write). */
export function recordOutcome(sli: Sli, good: boolean): void;

export interface AvailabilityReport {
  readonly sli: Sli; readonly from: Date; readonly to: Date;
  readonly good: number; readonly total: number;
  readonly ratio: number;              // good / total, or 1 when total is 0
  readonly target: number;             // 0.9995 | 0.9999
  readonly errorBudgetRemainingRatio: number;
  readonly minutesMissing: number;     // buckets with no row at all — see §6.6
}
export function availability(sli: Sli, from: Date, to: Date): Promise<AvailabilityReport>;
```

### 4.4 Audit verification

```ts
/** Uses the wallet_audit_reader pool. Recomputes the chain per shard; reports the first break. */
export function verifyLedgerAuditChain(chainKey: string, opts?: { from?: Date; to?: Date }):
  Promise<{ ok: boolean; checked: number; brokenAtSeq: bigint | null }>;
/** Every shard, nightly. Emits ops.audit_chain_broken on the first failure. */
export function verifyAllLedgerAuditChains():
  Promise<{ ok: boolean; chains: number; broken: Array<{ chainKey: string; seq: bigint }> }>;
/** N8's completeness assertion: every ledger_entries row in the window has a matching
 *  audit.ledger_mutations row, and no audit row is attributed to 'unattributed'. */
export function verifyAuditCompleteness(from: Date, to: Date): Promise<{
  entries: number; audited: number; unattributed: number; missingEntryIds: string[];
}>;
```

### 4.5 Coverage

```ts
export interface RequirementClaim { readonly split: string; readonly role: string }
export interface RequirementEntry {
  readonly id: string; readonly statement: string;
  readonly disposition: 'owned' | 'shared' | 'excluded';
  readonly claims: readonly RequirementClaim[];
  readonly tests: readonly { readonly split: string; readonly name: string }[];
}
export type CoverageMap = readonly RequirementEntry[];

export interface CoverageGap {
  readonly requirementId: string;
  readonly kind: 'unclaimed' | 'undeclared_double_claim' | 'no_test' | 'failing_test'
              | 'missing_test' | 'unknown_requirement' | 'unknown_split' | 'duplicate_role';
  readonly detail: string;
}

export function loadCoverageMap(path: string): Promise<CoverageMap>;      // parses + shape-validates
export function loadTestReport(path: string): Promise<Map<string, 'passed' | 'failed' | 'skipped'>>;
export function checkCoverage(map: CoverageMap, report: Map<string, string>):
  { ok: boolean; gaps: readonly CoverageGap[] };
/** Persists a run and returns its id. Called by the coverage test; also by CI, for the record. */
export function recordCoverageRun(input:
  { gitSha: string; map: CoverageMap; mapSha256: string; reportSha256: string;
    result: { ok: boolean; gaps: readonly CoverageGap[] } }): Promise<{ runId: bigint }>;
```

### 4.6 Consumed from other splits

| Symbol | Owner | Use |
|---|---|---|
| `withTransaction`, `enqueueEvent`, `log`, `currentContext`, `correlationId`, `AppError` | 01 | everywhere |
| `getPool`, `PgErrorCode` | 01 | the ops pool and the guard's error mapping |
| `resumAccount(accountId)` | 02 | the audit-completeness cross-check |
| `verifyAuditChain(chainKey)` | 10 | re-run nightly over `audit.support_actions`; 13 does not reimplement it |
| `DomainEvent` | 01 | `withEventContext` |

---

## 5. HTTP surface

Two surfaces. The health and readiness routes and `degradationPlugin` are registered into 01's `services/api` plugin list. Everything under `/ops` is served by `services/ops` on the `wallet_ops` role. All responses use 01's error envelope `{ error: { code, message, correlationId, details? } }` and echo `X-Correlation-Id`.

Codes shared by every `/ops` route: `401 unauthenticated`, `403 forbidden_scope`, `500 internal_error`.

### 5.1 Health and readiness

01 owns `GET /healthz` and it stays exactly as specified there — a liveness probe gated on `SELECT 1`. 13 adds readiness, which is a different question and must not be conflated: liveness answers *should this container be restarted*, readiness answers *should this container receive traffic*.

| Method & path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `GET /livez` | none | — | `200 { "status": "ok", "service", "gitSha" }` — process-local only. Never touches a dependency, so a Postgres incident cannot cause a restart storm. | none. This route cannot fail while the process runs. |
| `GET /readyz` | none | `?verbose=true` | `200 { "status": "ready", "mode", "checks": { "postgres": "ok", "dynamodb": "ok", "redis": "ok", "opensearch": "ok" }, "outboxLagSeconds": 0.4 }` | `503 not_ready` with the same body and `"status": "not_ready"`, naming each failing check. Returns `503` when `mode = 'outage'`, so a declared outage drains the load balancer without a deploy. |

`readyz` checks only what the process actually uses: `services/api` checks Postgres and DynamoDB; `services/read-api` adds OpenSearch and Redis; `services/notifier` checks Postgres alone. A readiness probe that fails on a dependency the process does not need is an outage generator.

### 5.2 Degradation mode

| Method & path | Scope | Request | Response | Errors |
|---|---|---|---|---|
| `GET /ops/mode` | `support:read` | — | `200 { mode, version, reason, actorId, changedAt }` | — |
| `PUT /ops/mode` | `support:write` | `{ mode, reason, expectedVersion }` | `200 { mode, version, reason, actorId, changedAt }` | `400 invalid_mode` (not one of the three) · `409 mode_version_conflict` (another operator moved it) · `409 illegal_mode_transition` (§6.4's table) · `422 reason_required` (< 3 chars) · `403 forbidden_scope` |
| `GET /ops/mode/history` | `support:read` | `?limit=` | `200 { transitions: [...] }` | — |

### 5.3 Availability, traces, coverage, audit

| Method & path | Scope | Request | Response | Errors |
|---|---|---|---|---|
| `GET /ops/availability` | `support:read` | `?sli=api\|ledger_write&from=<ISO>&to=<ISO>` | `200 { sli, from, to, good, total, ratio, target, errorBudgetRemainingRatio, minutesMissing }` | `400 invalid_sli` · `400 invalid_window` (`from >= to`, unparsable, or `to` in the future) · `422 window_too_large` (> 90 days) |
| `GET /ops/traces/:correlationId` | `support:read` | — | `200 { correlationId, traces: [{ traceId, rootName, startedAt, durationMs, spans: [{ spanId, parentSpanId, name, service, durationMs, status, attributes }], links: [{ traceId, reason }] }] }` — every trace sharing the correlation ID, ordered by start | `404 trace_not_found` · `410 trace_expired` (correlation ID appears in `audit.ledger_mutations` but its spans are past `OPS_SPAN_RETENTION_DAYS`) |
| `GET /ops/coverage` | `support:read` | `?runId=` (default latest) | `200 { runId, gitSha, generatedAt, ok, gapCount, requirements: [{ id, disposition, claims, tests }], gaps: [{ requirementId, kind, detail }] }` | `404 no_coverage_run` |
| `GET /ops/audit/ledger` | `support:read` | `?refId=` or `?accountId=` (one required) `&from=&to=&cursor=&limit=` | `200 { records: [{ occurredAt, correlationId, actorKind, actorId, mutation, subjectKind, subjectId, refId, before, after, chainSeq }], nextCursor, chainVerified }` | `422 filter_required` (neither `refId` nor `accountId`) · `422 window_too_large` (> 31 days) |
| `GET /ops/audit/chain` | `support:read` | `?chainKey=&from=&to=` | `200 { ok, checked, brokenAtSeq }` | `404 chain_not_found` |

`GET /ops/audit/ledger` and `GET /ops/audit/chain` are served by a second `pg.Pool` authenticated as `wallet_audit_reader`, exactly as 10 does for `GET /support/audit`. The `wallet_ops` pool the rest of `services/ops` uses has **no** grant on `audit.ledger_mutations`, so an injection reachable from `/ops/traces` cannot read the audit trail and no route anywhere can write over it.

**There is no `POST /ops/audit`, no route that accepts an audit record, and no route that deletes one.** The only writer is a database trigger. Asserted by the route-enumeration test in §9, in the shape 10 §9.1 established.

---

## 6. Mechanisms

### 6.1 Correlation-ID propagation — the seven hops

One `correlationId` per causal chain, minted once, never re-minted. 01 §6.5 builds the first four hops; 13 owns proving they hold and building the last three.

| # | Hop | Carrier | Set by | Verified by |
|---|---|---|---|---|
| 1 | client → HTTP edge | `X-Correlation-Id` request header, or `newId('req')` if absent | 01 `requestContextPlugin` | `hop1-edge` |
| 2 | edge → in-process | `AsyncLocalStorage` `RequestContext`; `log` merges it into every line | 01 `runWithContext` | `hop2-context` |
| 3 | in-process → SQL session | `SET LOCAL app.correlation_id`, `app.actor_kind`, `app.actor_id` issued with the `BEGIN` | **01, on 13's request — see §11 Q1** | `hop3-session` |
| 4 | transaction → outbox row | `outbox_events.correlation_id`, written by the same `INSERT` | 01 `enqueueEvent` | `hop4-outbox` |
| 5 | outbox row → bus | `Detail.correlationId` on the EventBridge envelope | 01 publisher | `hop5-bus` |
| 6 | bus → consumer | consumer re-enters `runWithContext` with the envelope's ID and starts a **linked** trace | 13 `withEventContext` — one wrapper, adopted by 06, 09, 12 and 13's own consumer | `hop6-consumer` |
| 7 | service → external rail → webhook | outbound: `outboundHeaders()`. Inbound: the webhook gets a **fresh** correlation ID and is re-joined retrospectively via `ops.trace_anchors` | 13 | `hop7-rail`, `hop7-webhook-rejoin` |

**Hop 3 is the one that makes the audit store possible.** The `AFTER INSERT` trigger on `ledger_entries` runs inside the caller's transaction and has no access to `AsyncLocalStorage`; a Postgres session variable is the only channel between the two. `withTransaction` already issues a `BEGIN`; adding two `SET LOCAL` statements to it changes no signature and no call site, and `enqueueEvent` already reads the same ambient context for exactly this reason. When the GUC is unset the trigger writes `'unattributed'` and §9's completeness test fails on any such row — the mechanism is self-verifying and degrades to a loud failure, never a silent gap.

**Hop 7 — how a webhook two days late rejoins the trace.** 05's webhook handler is an ordinary `POST`; 01 mints it a fresh correlation ID, as it must, because it is a genuinely new request with its own latency and its own failure modes. The join is made afterwards and from 13's side only:

1. 13 subscribes to the whole bus with one catch-all EventBridge rule (§7).
2. Every event carries `correlationId`. When 13 sees an event whose payload names a durable external handle — `sagaId`, `refId`, `railOpId`, `txnId`, `networkCaseId` — it upserts `ops.trace_anchors`.
3. 05 emits `rail.event.received { provider, providerEventId, eventType, sagaId }` on every webhook (05 §7). 13 consumes it, calls `resolveAnchor('saga_id', sagaId)`, and writes a link span joining the webhook's trace to the originating one.
4. `GET /ops/traces/:correlationId` keys on `ops.spans.correlation_id` and follows links, so both segments come back in one response.

**No other split carries a trace header, adds a column, or gains a call site.** The cost is that the join appears a few hundred milliseconds after the webhook rather than synchronously, which nobody reads a trace fast enough to notice. **Deliberate simplification. Upgrade trigger:** a rail that echoes a caller-supplied reference back on its webhook — then `traceparent` travels end to end and the anchor table becomes a fallback.

### 6.2 The span model — where did this transfer's 600 ms go

**One trace per synchronous request. A new, linked trace at every asynchronous hop.** A trace whose root span stays open for the two days an ACH takes is not a trace: every backend truncates it and its duration means nothing. `traceId` answers *where did this 620 ms go*; `correlationId` answers *what happened to this money*. Two questions, two identifiers, and conflating them is why distributed tracing usually fails to answer the second one.

A `POST /v1/transfers` that took 620 ms, as `GET /ops/traces/:correlationId` returns it:

```
transfer                                     620 ms   services/api          trace 4f1a…, root
├─ auth.verify                                 1 ms
├─ idempotency.claim                          11 ms   dynamodb.op=PutItem
├─ kyc.gate                                    1 ms   03
├─ risk.assess                                18 ms   06  rules=9 outcome=allow
├─ ledger.postEntries                        578 ms   02  refId=… attempts=2
│  ├─ tx.attempt[1]                          291 ms   status=error pg_code=40001
│  │  ├─ accounts.lock                       284 ms   accounts=2  ← the answer
│  │  └─ tx.rollback                           3 ms
│  ├─ tx.backoff                              37 ms   jitter
│  └─ tx.attempt[2]                          248 ms
│     ├─ accounts.lock                       223 ms   accounts=2
│     ├─ entries.insert                        6 ms   legs=2
│     ├─ balance.update                        3 ms
│     └─ outbox.enqueue                        2 ms   type=transfer.completed
├─ idempotency.complete                        9 ms
└─ response.serialize                          1 ms
```

The answer is `accounts.lock`: 507 of 620 ms spent waiting on a row lock across two attempts, with a `40001` in the middle. That is not a slow query and not a tuning problem — it is M8's hot-account shape on the recipient row, and the fix is 12's FIFO serialization, not an index. A span tree that stopped at `ledger.postEntries — 578 ms` would have sent someone to look at the wrong thing.

**Required spans.** These names are a contract because the alarms and the p99 breakdown query them by name.

| Span | Emitted by | Attributes |
|---|---|---|
| `<http.method> <route>` | `services/api` root span | `http.status`, `principal.id`, `idempotency.replay` |
| `idempotency.claim` / `.complete` | 13's hook around 01's `idempotent()` | `dynamodb.op`, `outcome` |
| `risk.assess` | 13's wrapper around the injected `RiskGate` | `decision`, `reason`, `fail_open` |
| `kyc.gate`, `sanctions.screen` | 13's wrapper around 03's exported functions | `cached` |
| `ledger.postEntries` | wrapper at 02's composition root | `refId`, `legs`, `attempts` |
| `tx.attempt[n]`, `accounts.lock`, `entries.insert`, `balance.update`, `outbox.enqueue` | 13's `pg` query instrumentation, keyed on statement shape | `pg_code` on error |
| `outbox.publish` | `services/outbox-publisher` | `batch`, `published`, `failed` |
| `consumer.<type>` | `withEventContext` | `event_id`, `redelivery` |
| `rail.<bank\|card>.<op>` | 13's wrapper around 04's `BankRail` / `CardRail` | `rail_op_id`, `outcome`, `idempotency_key` |
| `saga.step.<name>` | 05's worker, via `withSpan` | `saga_id`, `attempt`, `status` |

**Instrumentation is composition-root only.** Every wrapper above is applied where the dependency is injected — 02's `RiskGate`, 04's rails, 01's `idempotent()` — so no split's source gains an import from `@app/observability` and no signature changes. The two exceptions are `services/ops` itself and 05's saga worker, which calls `withSpan` directly because `saga.step` boundaries are not visible from any injection point.

**Sampling and backpressure.** Head sampling at `TRACE_SAMPLE_RATE` (1.0 in Compose and tests). Spans buffer in-process and flush to `ops.spans` every 500 ms on the `wallet_ops` pool — never the request's pool, never inside the money transaction. The buffer is bounded at 10 000 spans and **drops** on overflow, counting `ops_spans_dropped_total`. Tracing that can slow a ledger commit is a correctness risk wearing an observability costume.

### 6.3 The audit store — reconciled with 10, not duplicated

10 already specs an immutable store for **support actions**. requirements §9 requires a record for **every ledger mutation**. These are different populations with the same properties, so:

**One schema, two tables, one set of guarantees.** `audit.support_actions` (10) covers human and system decisions — freezes, reversals, approvals, dispute transitions. `audit.ledger_mutations` (13) covers every row that changes a balance. They are not merged: the support store's rows are hand-shaped and low-volume with a per-actor chain, and 14.6 billion ledger legs pushed through a chain keyed on `actor_id` would serialise the ledger behind one hash head. Merging them would break the store that already works.

**"Independent" means six things, and 13 asserts each one:**

| Property | `audit.support_actions` (10) | `audit.ledger_mutations` (13) |
|---|---|---|
| Separate schema | ✓ `audit` | ✓ same schema, same isolation |
| Application role privileges | `INSERT` only | **none at all** — the trigger owns the write |
| Hashes computed by the caller | never — `SECURITY DEFINER` assigns them | never |
| Foreign keys into `public` | none | none |
| Append-only enforced by triggers, not `RULE`s | ✓ | ✓ `audit.reject_mutation`, reused |
| Off-database copy | hourly NDJSON → Object-Locked S3 | ✓ same exporter, second prefix |

**Writing is a trigger, not a call site.** N8 would otherwise be twelve splits remembering to call an audit function on every posting path, and the one path that forgot would be the one an auditor asked about.

```sql
-- infra/migrations/1300_… (continued)
CREATE FUNCTION audit.on_ledger_entry() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = audit, public, pg_catalog AS $$
BEGIN
  INSERT INTO audit.ledger_mutations
    (chain_key, txid, correlation_id, actor_kind, actor_id, mutation,
     subject_kind, subject_id, ref_id, shard, before_json, after_json, chain_seq, prev_hash, record_hash)
  VALUES (NEW.shard::text, txid_current(),
     COALESCE(NULLIF(current_setting('app.correlation_id', true), ''), 'unattributed'),
     COALESCE(NULLIF(current_setting('app.actor_kind',     true), ''), 'unattributed'),
     COALESCE(NULLIF(current_setting('app.actor_id',       true), ''), 'unattributed'),
     'entry_inserted', 'ledger_entry', NEW.id, NEW.ref_id, NEW.shard, NULL,
     jsonb_build_object('accountId', NEW.account_id, 'direction', NEW.direction,
                        'amountCents', NEW.amount_cents, 'currency', NEW.currency,
                        'state', NEW.state, 'reversesRefId', NEW.reverses_ref_id),
     0, '', '');                       -- overwritten by the chain trigger, never by the caller
  RETURN NULL;
END $$;

CREATE TRIGGER ledger_entries_audit AFTER INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION audit.on_ledger_entry();

-- The balance half of before/after. This is the only trigger in the system that sees both.
CREATE TRIGGER accounts_audit AFTER UPDATE ON accounts FOR EACH ROW
  WHEN (OLD.balance_cents IS DISTINCT FROM NEW.balance_cents
     OR OLD.pending_cents IS DISTINCT FROM NEW.pending_cents
     OR OLD.status        IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION audit.on_account_change();
```

`audit.on_account_change` writes `mutation = 'balance_changed'` (or `'status_changed'` when only `status` moved) with `before_json = {balanceCents, pendingCents, status}` from `OLD` and `after_json` from `NEW`. The two triggers share a `txid`, so one `postEntries` produces a group joinable by `txid` alone: *who* from the GUC, *what* from the entry rows, *before/after* from the account rows, *when* from `occurred_at`.

`AFTER INSERT … FOR EACH ROW` on a partitioned parent propagates to existing and future partitions, and 02's `create_ledger_partition` clones triggers by construction — the `pg_trigger` audit test in 02 §9.1 is extended by 13 to require this trigger on every partition, so a hand-made partition that would silently stop auditing refuses to pass CI.

**Cost.** One extra insert per leg and per account update: at 400 TPS with three legs that is ~1 600 audit rows/s, all sequential appends with one index probe for the chain head per shard. The chain head lookup is the only serialising element and it is per-shard, matching the concurrency the ledger already sustains. **Deliberate simplification:** the audit row commits in the same transaction as the entry it describes, so an audit failure aborts the money movement. That is the correct direction — an unauditable ledger write does not happen — and it is the same trade 10 made.

### 6.4 The degradation ladder — resolving 01 §11 Q2

**The read-only switch does not live in `withTransaction`.** 01 flagged that a `withTransaction` signature change would touch twelve splits; the deeper problem is that it is the wrong layer even for free. `withTransaction` cannot tell a P2P debit from a reversal, a support correction, a reconciliation posting or an audit write, and read-only mode must permit the last four while blocking the first. A flag threaded through the signature would push that judgement to twelve call sites, which is how a ladder becomes a set of inconsistent local policies.

**Two enforcement points, neither of which changes a signature.**

1. **Edge** — `degradationPlugin`, an `onRequest` hook registered once in `services/api`'s plugin list. 01 §2 names that list as the documented extension point for a split adding routes, so this is the sanctioned move. It matches the request against a fixed classification and rejects with `503` before any handler runs.
2. **Database backstop** — a `BEFORE INSERT` trigger on `ledger_entries`, deliberately the same shape as 10's `ledger_freeze_guard`, with the same principled bypass.

```sql
-- infra/migrations/1302_read_only_guard.sql
CREATE FUNCTION ops.read_only_guard() RETURNS trigger
LANGUAGE plpgsql STABLE AS $$
DECLARE m text;
BEGIN
  -- A correction always passes. A degraded system must never be prevented from fixing itself,
  -- and this is exactly the bypass 10 established for freezes.
  IF NEW.reverses_ref_id IS NOT NULL THEN RETURN NEW; END IF;
  SELECT mode INTO m FROM ops.degradation_mode WHERE id = 1;
  IF m <> 'full' THEN
    RAISE EXCEPTION 'system is in % mode; new money movement is blocked', m USING ERRCODE = '55006';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER ledger_entries_read_only_guard BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ops.read_only_guard();
```

The mode row is a single tuple in a one-row table — a buffer-cache hit, not IO, the same argument 10 makes for its freeze guard. The edge plugin is the friendly path and produces `503 service_read_only`; the trigger is the one that cannot be bypassed and produces `55006` → `500`. A path that forgets the edge is ugly and correct. A path with neither is impossible.

**What each rung does.**

| Rung | Reads | Money movement | Corrections, compensations, reversals | Consumers, reconciliation, statements |
|---|---|---|---|---|
| `full` | serve | serve | serve | run |
| `read_only` | **serve** — balance from 12's cache when Postgres is degraded, history from OpenSearch | `503 service_read_only` on every money-moving POST | **allowed** — 10's reversals, 05's compensations, 11's break resolutions | run |
| `outage` | `503 service_unavailable` | `503` | allowed via `services/support` only | drained; `readyz` returns `503` |

Reads degrade **last**, which is requirements §9's whole point: a database incident should cost a user the ability to send money, not the ability to see it.

**Route classification** is one exported table, not a per-route annotation, so adding a route cannot accidentally opt out of the ladder:

| Class | Routes | Blocked at |
|---|---|---|
| `money_move` | every POST carrying `idempotent()` — `/v1/topups`, `/v1/withdrawals`, `/v1/transfers`, `/v1/payments`, 07's captures, 08's accepts | `read_only` |
| `read` | `GET /v1/wallets/me`, `/v1/wallets/me/transactions*`, `/v1/transfers/:id`, `/v1/funding-sources`, statements | `outage` |
| `correction` | `/support/**`, `/ops/**`, `/webhooks/**` | never — a webhook rejected in `read_only` becomes a provider retry storm and, later, a reconciliation break |
| `mutation_nonfinancial` | `/v1/disputes*`, `/v1/funding-sources` POST, KYC routes | `outage` |

A route the table does not classify is treated as `money_move` and a test fails the build listing it. Fail closed, loudly.

**Transitions.** Degrading may skip a rung; recovering may not.

| From → To | Allowed | Why |
|---|---|---|
| `full` → `read_only`, `full` → `outage`, `read_only` → `outage` | yes | An emergency does not queue behind a ladder. |
| `outage` → `read_only`, `read_only` → `full` | yes | One rung at a time. |
| `outage` → `full` | **no** — `409 illegal_mode_transition` | Restoring writes without first proving reads are healthy is how a second incident starts. Pass through `read_only` and look. |

Setting the mode requires `support:write` and a reason of ≥ 3 characters, takes `expectedVersion` (`409 mode_version_conflict` on a race), writes `ops.mode_transitions`, and emits `ops.mode_changed`. Propagation is bounded by the 1 s client cache, so every API task is enforcing the new mode within a second without a deploy, a restart, or a config push.

---

### 6.5 Alarms

**What an alarm is here.** There is no paging vendor in this build. An alarm is (1) a `log.error` line with `alarm: "<name>"` and the correlating IDs, (2) an `ops.alarm_raised` event on the existing bus, and (3) a row in the alarm catalogue below, which is the runbook. That is the whole mechanism, and it is enough to prove every alarm fires on a real signal from a real test. **Upgrade trigger:** the first deployment with an on-call rotation — the catalogue becomes CloudWatch alarm definitions with the same names and the same thresholds.

Every alarm fires on a signal a split already exports. 13 invents no metrics for other splits.

| Alarm | Signal (owner) | Condition | Sev | Runbook line |
|---|---|---|---|---|
| `ledger_drift` | `recon.drift.detected` (11) | any finding, any amount | **P1** | N1 is zero, not a band. Freeze writes to the named accounts via `PUT /ops/mode read_only`, run `resumAccount` for each, correct through 10's `suspense_write_off` — never an `UPDATE` — then root-cause the write path that produced it. Do not clear the checkpoint; 11 re-detects until it is fixed. |
| `drift_check_stale` | absence of `recon.drift.clean` (11) | no clean or detected event in 36 h | P2 | The checker is silent, which looks identical to healthy. Check `services/reconciliation`'s scheduler and the replica lag guard in 11 §8 #11; a run that aborts on lag emits neither event. |
| `recon_break_opened` | `recon.break.opened` / `.aged` (11) | any `severity = high`, > 20 breaks in one run, or any break past `RECON_BREAK_SLA_DAYS` | P2 | Open the finance-ops queue at `GET /breaks`. High severity means money the rail moved that the ledger cannot attribute. Resolve; do **not** re-run the file — it is idempotent and a re-run changes nothing. An aged break is a staffing problem: reassign. |
| `suspense_growing` | `suspense` account balance (11 / 02) | balance > `SUSPENSE_ALARM_CENTS`, or up > 50% week over week | P2 | The best leading indicator that something upstream broke. List open `suspense_positions` (10) and open breaks (11); the population names the split. |
| `recon_match_rate_low` | per-pass `recordsMatched` (11) | P1 share < 80% on a run | P3 | 05 or 07 stopped calling `attachRailReference` (11 §8 #8). Nothing is mis-posted; human review volume rose. Find the posting path that skipped it. |
| `saga_stuck` | `saga.needs_operator` (05) | any event | **P1 for cash-out**, P2 for top-up | A cash-out is indeterminate with the hold retained and the user's money reserved. Establish the rail's truth from the settlement file or the partner portal, then force-settle or force-compensate via `resolveIndeterminateSaga` through 10's tooling. Never guess: 05 §6.5 exists because guessing here loses money in one direction or the other. |
| `saga_abandoned` | `topup.abandoned_indeterminate` (05) | any event | P3 | The 15-minute window fired. Expect a late credit to land as an `unmatched_in_file` break; that is the design, not a second incident. |
| `fraud_score_spike` | `risk.account_frozen` (06) | > `FRAUD_FREEZE_SPIKE` freezes in 10 min, or > 3× the trailing 7-day rate for that window | P2 | Either an attack or a rule change. Check `risk.rule_changed` in the last hour first — a bad `PATCH` looks exactly like a fraud wave and is reverted in seconds. If no rule changed, sample the frozen accounts' `risk_scores` signals. |
| `risk_gate_fail_open` | `risk_gate_fail_open_total` (06) | any non-zero rate sustained 60 s | **P1** | Every money movement in that window was screened by phase-0 rules only. Redis is the usual cause (06 §8 #1). Fraud recall is degraded while it lasts; this is a fail-open by design and the alarm is the compensating control. |
| `risk_gate_block_rate` | `risk_gate_block_rate` (06) | > 5× trailing baseline | P2 | Almost always a misconfigured rule (06 §8 #5). Revert the `PATCH`; propagation is 5 s. |
| `indexer_lag` | `read_side_index_lag_seconds` (09) | p99 > 120 s, **or the gauge is absent** | P2 | Absent means stopped, not fast (09 §8.2). Check the `read-side-index` queue's `ApproximateAgeOfOldestMessage` and the DLQ. Do not fall back to Postgres — 09 §8.1 explains why that inverts the degradation ladder. |
| `outbox_lag` | `outbox_lag` (01) | > 5 000 unpublished, or growing monotonically for 10 min | P2 | Ledger writes are fine; nothing downstream is happening. Check `services/outbox-publisher`. No money is affected (01 §8 #14). |
| `outbox_poison` | `outbox_poison_total` (01) | any increment | P3 | One event failed 10 times and left the claim predicate. Read `last_error`, fix the consumer or the payload, re-enqueue by hand. It never blocks the queue behind it. |
| `ledger_deadlock` | `ledger_deadlock_total` (02) | > 0 | **P1** | Structurally impossible if every posting locks in sorted ID order. A non-zero counter means a code path reached `accounts` without `postEntries` (02 §8 #2). Find it before anything else. |
| `partition_runway` | `ledger_partition_runway_days` (02) | < 14 | P2 | Run `create_ledger_partition` forward. The alarm precedes the failure by weeks and the failure is a total write outage. |
| `audit_chain_broken` | `verifyAllLedgerAuditChains` / 10's `verifyAuditChain` | `ok = false` on any chain | **P1** | A row was edited or deleted out of band. The in-database chain proves tampering occurred; the S3 Object-Lock export says what the record said. Treat as a security incident, not a data-quality one. |
| `audit_unattributed` | `verifyAuditCompleteness` | any `unattributed` row, or `entries <> audited` | **P1** | Either hop 3 regressed (`SET LOCAL` missing) or a posting path bypassed the trigger. N8 is not met while this fires. |
| `availability_burn` | `ops.slo_minutes` | 30-day error budget for either SLI below 25% remaining, or a 1 h burn rate > 14.4× | P2 | §6.6. Check the mode history first — a declared `read_only` window consumes API budget by design and should be excluded by the operator, not by the calculation. |
| `mode_degraded` | `ops.mode_changed` | mode leaves `full`, or stays non-`full` for > 30 min | P2 | Informational on entry, escalating on duration. Recovery is one rung at a time; `outage → full` is refused. |

An alarm with no runbook line is noise, so the catalogue is a checked-in file and §9 asserts that every `alarm:` name emitted anywhere in the repository appears in it.

### 6.6 N5 — measuring availability

A target nobody computes is decoration. Two SLIs, both counted from events the system already produces.

| SLI | Target | Numerator (`good`) | Denominator (`total`) |
|---|---|---|---|
| `api` | **99.95%** | responses with `status < 500`, **plus** `503`s attributable to a declared degradation mode | every response on a route classified `read`, `money_move` or `mutation_nonfinancial` |
| `ledger_write` | **99.99%** | `postEntries` calls that committed | `postEntries` calls attempted |

**Deliberate exclusions, each with a reason.** A `4xx` is a correct answer to a wrong request and counts as good — a validation error is not an outage. A `409 request_still_processing` is M3 working. A `503 write_conflict` after five serialization retries **counts as bad**, because from the client's side the system failed to accept a legal write. `TxInDoubt` counts as bad for `ledger_write` and is additionally alarmed, because "we do not know" is not "we succeeded".

**Where it is counted.** `api` in an `onResponse` hook in `services/api`, one line, no per-route work. `ledger_write` at 02's composition root, in the same wrapper that emits the `ledger.postEntries` span, so the counter and the trace can never disagree about what happened.

**How it is stored.** `recordOutcome` increments an in-process pair; `services/ops` flushes to `ops.slo_minutes` every 10 s with

```sql
INSERT INTO ops.slo_minutes (sli, minute, good, total) VALUES ($1, date_trunc('minute', $2), $3, $4)
ON CONFLICT (sli, minute) DO UPDATE
  SET good = ops.slo_minutes.good + EXCLUDED.good, total = ops.slo_minutes.total + EXCLUDED.total;
```

N task instances converge on one bucket without coordination. Per-minute granularity is the point: a 30-day 99.99% target permits 4.3 minutes of failure, so an SLI stored at coarser resolution cannot represent its own budget.

**The arithmetic.** `ratio = good / total` over the window; `errorBudgetRemainingRatio = 1 − (1 − ratio) / (1 − target)`. Negative means the budget is spent. `minutesMissing` counts buckets with **no row at all** and is reported separately rather than silently treated as healthy — a minute with no data is a minute nobody was serving, and that is precisely the minute an availability number must not quietly drop.

**Deliberate simplification.** Availability is measured server-side. A client that cannot reach the load balancer is invisible here. Server-side is what this build can honestly measure, and saying so beats a number that pretends otherwise. **Upgrade trigger:** an external prober; it writes to the same table with `sli = 'api'` from outside and the arithmetic is unchanged.

### 6.7 The coverage audit — a runnable artifact

The map is `infra/coverage/requirements.yaml`, checked in, reviewed like code:

```yaml
- id: N1
  statement: Ledger correctness — zero lost or duplicated funds
  disposition: shared
  claims:
    - split: 02-ledger-core
      role: structural — the in-transaction invariant, DB-enforced
      tests:
        - "ledger.invariants.property > SUM(signed_amount_cents) over the whole table is exactly 0"
        - "ledger.concurrency > materialized balance never drifts from the entry sum"
    - split: 11-reconciliation
      role: external — the nightly resum-vs-materialized drift alarm
      tests:
        - "drift > drift detection catches a deliberately corrupted materialized balance"
```

`packages/observability/test/coverage.test.ts` runs **last** in CI: it loads the map, loads Vitest's JSON report from the run that just finished, populates `audit.coverage_runs` / `requirement_coverage` / `requirement_claims` / `coverage_discharge`, and evaluates three SQL assertions. Any non-empty result fails the build with the offending IDs.

```sql
-- A1 · every F*/N*/M* in requirements.md is present and claimed.
SELECT r.requirement_id FROM audit.requirement_coverage r
  LEFT JOIN audit.requirement_claims c USING (run_id, requirement_id)
 WHERE r.run_id = $1 AND r.kind IN ('F','N','M') AND r.disposition <> 'excluded'
 GROUP BY r.requirement_id HAVING count(c.split) = 0;

-- A2 · a requirement with more than one claim must be declared 'shared', and each claimant
--      must state a distinct role. 'owned' with two claims is the manifest §11 violation.
SELECT r.requirement_id FROM audit.requirement_coverage r
  JOIN audit.requirement_claims c USING (run_id, requirement_id)
 WHERE r.run_id = $1
 GROUP BY r.requirement_id, r.disposition
HAVING (r.disposition = 'owned'  AND count(*) <> 1)
    OR (r.disposition = 'shared' AND count(*) < 2);

-- A3 · every claim is discharged by at least one test that actually passed in this run.
SELECT c.requirement_id, c.split FROM audit.requirement_claims c
  LEFT JOIN audit.coverage_discharge d
         ON d.run_id = c.run_id AND d.requirement_id = c.requirement_id
        AND d.split = c.split AND d.outcome = 'passed'
 WHERE c.run_id = $1 GROUP BY c.requirement_id, c.split HAVING count(d.*) = 0;
```

A test name in the map that does not appear in the report is recorded `missing`, which fails A3 exactly as a failure does — so deleting a test and forgetting the map is the same build break as breaking it. The map's `sha256` is stored on the run, so an edit that loosens the audit is visible in the run history rather than only in a diff.

**How a legitimately shared requirement stays strict.** `disposition: shared` requires ≥ 2 claims (A2), each with a distinct `role` (the `claims_role_uniq` constraint), and **each claim independently needs its own passing test** (A3). Declaring a requirement shared therefore costs more than owning it, which is the correct incentive: it cannot be used to dilute ownership, only to describe a genuine division. `unclaimed fails the build` is untouched — A1 counts claims, and a shared requirement has two.

#### The coverage table

Owner is the manifest §3 claim; the test is the name the owning spec gives it. `GAP-n` rows are what this audit found.

| ID | Requirement | Split(s) | Role | Discharging test | Status |
|---|---|---|---|---|---|
| **F1** | KYC before funds move | 03 | sole | `both counterparties are gated`; `requireKycApproved returns only for approved` | ok |
| **F2** | Link bank + card | 04 | sole | `card link stores only token, brand, last4, expiry`; `instant bank verification activates immediately` | ok |
| **F3** | Custodial balance, real time | 02 | sole | `GET /v1/wallets/me returns available and pending separately`; `read-your-write` | ok |
| **F4** | Top-up | 05 | sole | `settles a bank top-up end to end` | ok |
| **F5** | Cash-out | 05 | sole | `settles a cash-out end to end` | ok |
| **F6** | P2P by handle/phone/QR | 02 | sole | `resolution by handle, by phone, and by QR each reach the same recipient` | ok |
| **F7** | Merchant QR + online checkout | 07 | sole | §9 #16 `three-leg capture…`; §9 #40 intent transition table | ok |
| **F8** | Request money / split a bill | 08 | sole | §9 #8 accept posts two legs; §9 #14 two participants accept simultaneously | ok |
| **F9** | History + statements | 09 | sole | `cursor pagination is stable under concurrent writes`; `statement is generated from Postgres, not the index` | ok |
| **F10** | Notification per balance change | 09 | sole | `duplicate event does not send two notifications`; `in_app cannot be disabled` | ok |
| **F11** | Screening on every money-moving action | 06 | sole | `gate/budget.latency.test.ts`; `state/freeze.test.ts` | ok |
| **F12** | Dispute / freeze / reverse | 10 | sole | §9.2 `a reversal never mutates the original entries`; §9.5 lifecycle; §9.6 freeze | ok |
| **N1** | Zero lost or duplicated funds | 02 · 11 | 02 structural (in-transaction, DB-enforced) · 11 external (nightly resum) | 02 `ledger.invariants.property`; 11 `drift detection catches a deliberately corrupted materialized balance` | **shared — declare it** |
| **N2** | No acknowledged write lost | 01 | sole | `in-doubt.test.ts`; `at-least-once.test.ts` | ok |
| **N3** | Money-movement latency p50 < 200 ms · p99 < 800 ms | **none** | — | none | **GAP-1** |
| **N4** | Read latency p50 < 50 ms · p99 < 150 ms | 09 | sole | **none in 09 §9** | **GAP-2** |
| **N5** | 99.95% API · 99.99% ledger writes | 13 | sole | `availability.test.ts`; `slo-rollup.int.test.ts` | ok |
| **N6** | Strong on ledger, eventual elsewhere | 02 · 09 | 02 strong (balance, single-transaction read) · 09 eventual (index lag < 5 s) | 02 `read-your-write`; 09 `lag from ledger commit to searchable is under 5 s` | **shared — declare it** |
| **N7** | Every money-moving request retryable | 01 | sole | `m3-protocol.test.ts`; `m3-race.test.ts` | ok |
| **N8** | Every balance change → one immutable record | 13 | sole | `audit-completeness.int.test.ts`; `audit-independence.int.test.ts` | ok |
| **N9** | KYC/AML enforced; PCI-DSS SAQ-A | 03 · 04 | 03 KYC/AML · 04 PCI (via M6) | 03 §10 KYC/AML bar; 04 `no column in the live schema can hold a PAN` | **GAP-3** — manifest gives N9 to 03 alone; 03's own header disclaims the PCI half |
| **N9b** | Ongoing AML monitoring + SAR filing | **none** | — | none | **GAP-4** |
| **N10** | API scales linearly; ledger by shard | 12 | sole | **no split 12 spec exists** | **GAP-5** |
| **M1** | Ledger store choice (Postgres/Aurora) | 02 | sole | 02 §9.1 schema suite on Postgres 16; 01 `migrate.test.ts` | ok |
| **M2** | Double-entry, balanced legs | 02 · 07 | 02 invariant (legs sum to zero, DB-enforced) · 07 the three-leg fee construction | 02 `rejects an unbalanced ref_id at COMMIT`; 07 §9 #16 `three-leg capture` | **GAP-6** — manifest gives M2 to both with no declared division |
| **M3** | Idempotency under concurrency | 01 | sole | `m3-race.test.ts` | ok |
| **M4** | Saga across an external rail | 05 | sole | §9.5 crash-recovery suite; `abandons an indeterminate top-up after 15 minutes` | ok |
| **M5** | Risk at two speeds, 50 ms budget | 06 | sole | `gate/budget.latency.test.ts`; `gate/budget.abort.test.ts`; `scorer/freeze-e2e.test.ts` | ok |
| **M6** | PCI scope minimized | 04 | sole | `no column in the live schema can hold a PAN`; `adding an unconstrained text column fails the schema test` | ok |
| **M7** | Reconciliation, re-runnable | 11 | sole | `re-running the same file produces no additional postings` | ok |
| **M8** | Hot accounts, FIFO serialization | 12 | sole | **no split 12 spec exists** | **GAP-5** |
| **M9** | Corrections as reversing entries | 10 | sole | §9.2 `a reversal never mutates the original entries`; §9.4 construction suite | ok |

**GAP-7** is not a row but an edge: F11 (06) and F12 (10) each claim the account-freeze primitive, with different function names and different tables. The map carries it as a `conflict` note on both rows, discharged by §6.8's `exactly one function writes accounts.status='frozen'` — which fails until §11 Q7 is decided, and that is the correct behaviour.

Exclusions are in the same map with `disposition: excluded`, discharged by one absence test each — `X1` no crypto/blockchain dependency or table, `X2` no lending/credit table, `X3` no card-issuing route, `X4` no currency other than `USD` reachable (02's `CHECK (currency = 'USD')`), `X5` no POS/inventory surface, `X6` no model/feature-store artifact under `packages/risk`, `X7` no multi-region config key, `X8` no client bundle, `X9` no cost model. Manifest §7 lists X2, X3, X4, X6, X7, X8 and X9 but not **X1 or X5**; the map covers all nine, so an exclusion cannot be quietly re-scoped by omission.

### 6.8 Verifying the by-construction claims

requirements §9 says the notifications service has no path to a ledger write *by construction, not by convention*. That is a testable assertion about grants and imports, and 09 §9.8 already wrote it. 13's job is not to reimplement it — it is to assert those tests exist, run, and can fail.

| Claim | Owning test | 13 adds |
|---|---|---|
| `notifier_rw` holds no ledger privilege | 09 `notifier_rw has no ledger privilege`; `attempting a ledger write as notifier_rw fails` | **The negative control 09 could not write about itself:** a test that `GRANT INSERT ON ledger_entries TO notifier_rw` inside a transaction makes 09's assertion fail, then rolls back. A grant test that cannot fail proves nothing. Plus the role-inventory assertion (§3.4) — 09's test names a role, and a test naming a role nobody created passes vacuously. |
| No import path from notifications to a ledger write | 09 `no import path to a ledger write` | Repo-wide generalisation: **no** package or service outside `@app/ledger`, `services/ledger`, `services/support`, `services/saga-worker`, `services/merchant-payments`, `services/requests` and `services/reconciliation` may import `postEntries`, `placeHold`, `settleHold` or `releaseHold`. The allow-list is data, so adding a caller is a reviewed diff. |
| No column anywhere can hold a PAN | 04 `no column in the live schema can hold a PAN`; `adding an unconstrained text column fails the schema test` | Assert the test runs against the **final** schema — every split's migrations applied, not just 04's — and that `panGuard()` is mounted on every Fastify instance, by enumerating each service's registered hooks. 04 §11 Q1 flags that mounting is "something split 13 has to audit"; this is that audit. |
| Four-eyes cannot be bypassed | 10 `four-eyes.int.test.ts`, all seven cases | Assert the three DB constraints (`rvr_no_self_approval`, `rvr_four_eyes`, `rvr_executed_ref_uniq`) still exist in `information_schema` after every migration in the repo has run, so a later split cannot drop one. Plus 10's route-enumeration assertion re-run across **every** router in the system: no route anywhere accepts `accountId` + `direction` + `amountCents`. |
| Exactly one freeze mechanism | 06 §10 #7 and 10 §10 #6 both claim it | Assert that exactly one function writes `accounts.status = 'frozen'`, by statement-log capture during a full integration run, not by grep. **This is the check that surfaces GAP-7** (§11 Q7): 06 and 10 both claim to own the primitive, and they name different functions and different tables. |
| Screening precedes every movement | 03 §9 `evidence completeness invariant` | 03 proves it for 50 movements through a stand-in poster. 13 generalises: after the whole integration suite, every `ref_id` in `ledger_entries` with a user-facing counterparty has a `sanctions_screenings` row per counterparty. 03 §6 explicitly defers this generalisation to 13. |
| Events only via `enqueueEvent(tx, …)` | 01 `tx-nominal.type-test.ts` | Repo-wide: no `PutEvents`, `SNS.publish` or `SQS.sendMessage` call site outside `services/outbox-publisher` and `@app/test-support`. |

---

## 7. Events

### 7.1 Consumed

**13 subscribes to the whole bus with one catch-all EventBridge rule** (`source = 'wallet'`, no `detail-type` filter) routing to `ops-observability`, its own SQS queue. Every other consumer filters; 13 does not, because the anchor table and the correlation index must cover events nobody has written yet. A new event type is automatically observable, which is the property that stops observability from lagging a split by one release.

13 consumes for exactly three purposes and writes nothing to any other split's tables:

| Purpose | Reads | Writes |
|---|---|---|
| Trace anchoring | any payload naming `sagaId`, `refId`, `railOpId`, `transactionId`/`txnId`, `disputeId`, `networkCaseId` | `ops.trace_anchors` |
| Webhook rejoin | `rail.event.received` (05) | a link span in `ops.spans` |
| Alarm evaluation | the §6.5 signal column | `log.error` + `ops.alarm_raised` |

Deduped on `event_id` in `ops.processed_events`, per non-negotiable 6. Anchor upserts are `ON CONFLICT DO NOTHING` — the first correlation ID to claim a handle is the originating one, and a redelivery must not repoint it.

### 7.2 Emitted

All via `enqueueEvent(tx, …)` inside the transaction that caused them.

| Event | Payload | Consumers |
|---|---|---|
| `ops.mode_changed` | `{ fromMode, toMode, reason, actorId, version, changedAt }` | 09 (agent notification), 13's own alarm evaluator |
| `ops.alarm_raised` | `{ alarm, severity, signal, detail, firstSeenAt }` | 09 (agent notification) |
| `ops.audit_chain_broken` | `{ store, chainKey, brokenAtSeq, checked }` | 09 (urgent), 10 |
| `ops.coverage_failed` | `{ runId, gitSha, gapCount, gaps: [{ requirementId, kind }] }` | none — CI reads it; emitted so a green build that quietly loosened the map is visible in the event log |

`ops.alarm_raised` is not per-occurrence. It fires on the transition into a firing state and once per `ALARM_REFIRE_MINUTES` (60) while it persists — an alarm that emits one event per breached sample is a self-inflicted notification storm during exactly the incident it is reporting.

---

## 8. Failure modes

| # | Failure | Detection | Behaviour | Blast radius |
|---|---|---|---|---|
| 1 | `app.correlation_id` GUC unset (hop 3 regressed) | audit rows with `actor_id = 'unattributed'` | Rows still written; `verifyAuditCompleteness` fails; `audit_unattributed` P1 | N8 unmet and **visible**, never silently unmet |
| 2 | Audit insert fails (chain unique violation, two shards' rows colliding) | `23505` on `ledger_mutations_chain_uniq` | Retried once inside the same transaction by the trigger's caller; a second failure aborts the money movement | One request fails. A ledger write that cannot be audited does not happen |
| 3 | Audit trigger dropped or missing from a new partition | `pg_trigger` audit test; startup assertion | Refuse to start | Caught at deploy, never at the auditor's question |
| 4 | A row in `audit.ledger_mutations` edited as table owner | nightly `verifyAllLedgerAuditChains` | `ok: false` with the first `chain_seq`; `audit_chain_broken` P1; the S3 Object-Lock copy is the recovery record | The chain proves tampering happened; the export says what was tampered with |
| 5 | Span buffer overflows, or the `ops.spans` write fails | bounded queue full / insert error on the ops pool | Spans **dropped** and counted (`ops_spans_dropped_total`); the batch is never retried into the request path | Trace gaps. Never a slowed or failed ledger write |
| 6 | `ops.degradation_mode` unreadable | query error in the 1 s refresh | **Last known mode retained**, `ops_mode_stale_reads_total` incremented, warn | Never fails open to `full` on a read error, never closed to `outage` on a transient one. The DB guard remains authoritative for writes |
| 7 | Edge plugin missed a route | §9's classification-completeness test | Unclassified routes are treated as `money_move`; the test fails the build naming them | Fails closed, at build time |
| 8 | Read-only guard fires on a legitimate correction | `55006` on a reversing posting | Cannot happen: `reverses_ref_id IS NOT NULL` bypasses, the same bypass 10 uses for freezes. A correction path that does not set it is a bug in that path, and 10 §9 tests for it | — |
| 9 | Mode flipped to `outage` by mistake | `ops.mode_changed`; fleet-wide `readyz` `503` | Recovery must pass through `read_only` (`409 illegal_mode_transition` otherwise), forcing one look at reads before writes resume | An extra 30 seconds during an incident, deliberately |
| 10 | Two operators flip the mode concurrently | `expectedVersion` mismatch | `409 mode_version_conflict`; the loser re-reads | No lost update; both intentions are in `ops.mode_transitions` |
| 11 | SLO flush loses a bucket (task killed mid-window) | `minutesMissing > 0` | Reported as missing, **never** counted as good | Availability understated — the safe direction |
| 12 | Coverage map edited to drop a requirement, or a discharging test renamed | A1 against requirements.md's own ID list; `map_sha256` on the run; a renamed test reads as `missing` and fails A3 | Build fails, naming the ID | The map cannot be quietly loosened, and a rename forces a map edit — the intended coupling |
| 13 | The coverage test itself is deleted | `audit.coverage_runs` has no row for this `git_sha` | The CI step reading `GET /ops/coverage` fails | The audit cannot be disabled by deleting the auditor |
| 14 | 13's consumer falls behind | queue age on `ops-observability` | Anchors and alarm evaluation lag; **no money path is affected** — 13 is on no write path and holds no ledger grant | Late alarms, which is why `drift_check_stale` watches for silence rather than trusting arrival |

---

## 9. Test plan

Vitest, TDD, integration against the live Compose stack (Postgres `55433`, LocalStack `54567`, Redis `56380`, OpenSearch `59201`). Every concurrency claim uses `Promise.all`.

### 9.1 The coverage audit — `packages/observability/test/coverage.test.ts`

`every F*, N* and M* in requirements.md appears in the map` — the ID list is **parsed** from requirements.md §2/§3/§7, not transcribed, so a new requirement fails until it is claimed · **`an unclaimed requirement fails the build`** — remove a claim from a fixture map, assert A1 returns it and `checkCoverage` reports `unclaimed`. The test that proves the audit can fail · **`an undeclared double claim fails the build`** — two claims under `disposition: owned` → `undeclared_double_claim` · `a declared shared requirement with two distinct roles passes` (N1 and N6 as written) · `a shared requirement whose claimants state the same role fails` → `duplicate_role` · `a shared requirement where only one claimant has a passing test fails` — A3 is per claim, not per requirement · **`a claim whose test name is absent from the report fails`** → `missing`, identical in effect to failing · `a claim whose test failed in this run fails` · `a claim naming a split not in the manifest fails` · `the run records the map and report hashes` · `the seven known gaps are present and named` — GAP-1…GAP-7 asserted explicitly, so closing one is a deliberate edit and never a silent drift.

### 9.2 Correlation propagation — `test/propagation.int.test.ts`, one test per hop

`hop1-edge` inbound `X-Correlation-Id` is adopted verbatim; absent, one is minted and echoed · `hop2-context` every log line of a request carries it, across `await`, `Promise.all` and `setTimeout` · **`hop3-session`** `current_setting('app.correlation_id')` inside `withTransaction` equals the request's, and the audit row written by the trigger carries it · `hop4-outbox` `outbox_events.correlation_id` matches · `hop5-bus` the published `Detail.correlationId` matches · `hop6-consumer` a consumer's log lines and spans carry it · `hop7-rail` the simulated rail records the outbound `X-Correlation-Id`.

**`end-to-end: one correlation ID spans a full top-up`** — `POST /v1/topups` → outbox → publisher → saga worker → simulated `BankRail` → settlement webhook two simulated days later on 04's `TestClock`. Assert one correlation ID appears in: the API's log lines, `outbox_events`, `ops.spans` (four distinct trace IDs), `audit.ledger_mutations` for both the pending and the settled postings, and the webhook's own request context. **This is the test this half of the split exists for.**

`hop7-webhook-rejoin` — the webhook's fresh trace is linked to the originating one within one consumer tick, and `GET /ops/traces/:correlationId` returns both segments with the link.

`a correlation ID is never re-minted mid-chain` — assert exactly one distinct value across every artifact above.

### 9.3 Tracing — `test/spans.int.test.ts`

`withSpan nests and restores the parent on both return and throw` · `an errored span records status=error and the pg code` · `end() twice writes one row` · `startLinkedTrace creates a new root with the link recorded` · `a transfer produces the §6.2 span set` — every required name present, `ledger.postEntries` present with `attempts`, durations nested and monotone · **`a retried transaction shows two tx.attempt spans, the first with pg_code=40001`** — forced with a genuinely concurrent `Promise.all` conflict, which is the only way to produce it · `resolveAnchor returns the first correlation ID to claim a handle, not the latest` · `span writes never touch the request's pool` — pool-name assertion · `buffer overflow drops and counts, and the request still returns 200`.

### 9.4 The audit store — `test/audit-*.int.test.ts`

**Completeness** · **`every ledger_entries row has exactly one audit row`** over a 500-operation randomized run across transfers, top-ups, merchant captures, refunds, reversals and reconciliation postings · `every balance change has a before/after pair whose after equals the row` · `no row is unattributed` · `entries and balance rows for one posting share a txid`.

**Independence** · `wallet_app has no privilege on audit.ledger_mutations` (`has_table_privilege` false for all five verbs) · `an INSERT as wallet_app raises 42501` · `UPDATE, DELETE and TRUNCATE as the table owner all raise 55006` · `no foreign keys from audit.ledger_mutations into public` · `chain_seq, prev_hash and record_hash are assigned by the database`, caller-supplied values overwritten · `the S3 export writes NDJSON matching the table`, against LocalStack.

**Chain and failure** · `a tampered row breaks the chain at the right seq` · `verifyAllLedgerAuditChains covers every shard present` · `two concurrent postings on different shards do not contend` (`Promise.all`, no `23505`) · `two concurrent postings on the same shard both audit` — one retry, contiguous `chain_seq` · `audit.chain_link_mutation and audit.chain_link hash identical input identically` — the duplication is deliberate and must stay exact · `a posting whose audit insert cannot commit does not commit` — inject a chain collision, assert zero `ledger_entries` rows for that `ref_id` · `a partition created without the audit trigger fails the pg_trigger assertion`.

### 9.5 Degradation ladder — `test/degradation.int.test.ts`

`full serves everything` · **`read_only blocks every money_move route with 503 service_read_only and serves every read route 200`** — table-driven over the §6.4 classification · `read_only permits a reversal, a saga compensation and a break resolution` · `read_only permits both webhooks` · `outage 503s reads and money moves and returns readyz 503` · **`the DB guard blocks a direct postEntries in read_only even with the plugin unregistered`** → `55006`; `the same posting with reverses_ref_id set succeeds` · `every registered route in every service is classified` — enumeration; an unclassified route fails the build naming it · `an unclassified route defaults to money_move` · transitions: `full→outage allowed`, `outage→full rejected 409 illegal_mode_transition`, `outage→read_only→full allowed` · `expectedVersion race` — `Promise.all` of two `PUT /ops/mode` → one `200`, one `409 mode_version_conflict`, one transition row · `mode propagates to a second process within 2 s` · `a mode read failure keeps the last known mode` — kill the ops pool, assert no flip to `full`.

### 9.6 Availability — `test/availability.int.test.ts`

`a 4xx counts good, a 500 counts bad` · `503 write_conflict counts bad for api` · `TxInDoubt counts bad for ledger_write` · `503 attributable to a declared mode counts good` · `ratio and errorBudgetRemainingRatio arithmetic` over fixtures at exactly the target, one error above, one below · **`concurrent flushes from three processes converge on one bucket`** — `Promise.all`, sums exact · `a minute with no row is reported as missing, not as good` · `window_too_large past 90 days` → `422` · `the ledger_write counter and the ledger.postEntries span agree on every operation of a 200-operation run`.

### 9.7 The by-construction audit — `test/by-construction.int.test.ts`

Each row of §6.8, plus its negative control · **`granting notifier_rw a ledger privilege makes 09's assertion fail`** (in a rolled-back transaction) · `every role in the §3.4 inventory exists with exactly the listed grants and no others` · `panGuard is mounted on every Fastify instance` — hook enumeration per service · `no route in any router accepts accountId + direction + amountCents` · `exactly one function writes accounts.status='frozen'` — statement-log capture over the full suite · `every ref_id with a user-facing counterparty has a sanctions_screenings row per counterparty` · `no PutEvents/SNS.publish/SQS.sendMessage outside the publisher` · `the four-eyes constraints exist after every migration in the repo` · `no import of a ledger write primitive outside the allow-list`.

### 9.8 Alarms — `test/alarms.int.test.ts`

One test per §6.5 row, each **driven by the owning split's real signal**, never a synthetic metric: corrupt one balance by a cent and assert `ledger_drift`; stop Redis and assert `risk_gate_fail_open`; pause the indexer past 120 s and assert `indexer_lag`; drive a rail to permanent timeout and assert `saga_stuck`; kill the publisher and assert `outbox_lag`. Plus `every alarm name emitted anywhere in the repo appears in the catalogue with a runbook line` · `an alarm re-fires at most once per ALARM_REFIRE_MINUTES` · `a resolved condition stops firing`.

### 9.9 HTTP — `test/ops-routes.int.test.ts`

Every error code in §5, one test each · `livez never touches a dependency` — query counter zero, and it still returns `200` with Postgres stopped · `readyz reports each dependency independently and 503s on any failure` · `readyz 503s in outage mode` · `/ops/audit/ledger is served by the audit-reader pool` and `the ops pool cannot read that table` · `there is no route that writes an audit record` — route enumeration · every `/ops` route rejects a principal missing `support:read`/`support:write` → `403 forbidden_scope`.

---

## 10. Definition of done

1. **The coverage audit runs in CI and fails the build.** `npm test` ends with `coverage.test.ts`; an unclaimed requirement, an undeclared double claim, or a claim without a passing test all fail it, each proven by a fixture test that asserts the failure.
2. **The map covers every `F*`, `N*`, `M*` and `X*` in requirements.md**, with the ID list parsed from that document rather than transcribed, and N1, N6, N9 and M2 recorded as `shared` with distinct declared roles.
3. **The seven gaps in §11 are recorded in the map** as explicit rows, so closing one is a deliberate edit and none can be lost.
4. **N8 holds:** every `ledger_entries` row and every balance change in a 500-operation randomized run has an audit record, none unattributed, all chained, with `wallet_app` holding no privilege on the table.
5. **The audit store is independent, concretely** — separate schema, zero application privilege, DB-assigned hashes, no FK into `public`, trigger-only writer, Object-Locked S3 export. Each asserted, and 10's store is extended rather than duplicated.
6. **One correlation ID spans a full top-up** from `POST` through outbox, publisher, saga worker, simulated rail and a settlement webhook two simulated days later — one value, four linked traces, present in logs, `outbox_events`, `ops.spans` and `audit.ledger_mutations`.
7. **A transfer's span tree answers where its time went**, including a retried `SERIALIZABLE` attempt with its `40001` and the lock wait beneath it, produced by a genuinely concurrent test.
8. **The degradation ladder is enforced twice and tested at both layers**: the edge plugin returns `503 service_read_only` for every `money_move` route, and the database trigger blocks a direct posting with the plugin unregistered, while a `reverses_ref_id` correction passes. Every registered route in every service is classified, proven by enumeration.
9. **`outage → full` is refused**; recovery is one rung at a time.
10. **N5 is computed, not asserted.** `GET /ops/availability` returns a real ratio and error budget from per-minute buckets, with missing minutes reported separately, and the `ledger_write` counter agrees with the `ledger.postEntries` span on every operation of a 200-operation run.
11. **Every alarm in §6.5 fires from its owning split's real signal in a test**, and every alarm name in the repository has a runbook line.
12. **Every by-construction claim in §6.8 is verified with a negative control** proving the verifying test can fail.
13. **13 holds no ledger grant, is on no write path, and adds no import to any other split's source.** Instrumentation is applied at composition roots only. The one change 13 asks of another split is §11 Q1.
14. **`AWS_ENDPOINT_URL` is the only local/cloud switch**; no `NODE_ENV`, no `isLocal`; integration tests green against the Compose stack from a cold `docker compose up`.

---

## 11. Open questions for the plan

1. **Two `SET LOCAL` statements inside 01's `withTransaction`.** Hop 3 (§6.1) needs `app.correlation_id`, `app.actor_kind` and `app.actor_id` on the session for the audit triggers to attribute a mutation. This is not a signature change and no caller changes — it is three statements added to the `BEGIN` that `withTransaction` already issues, reading the same ambient context `enqueueEvent` already reads. Flagged here rather than specified because it edits another split's function body. **If 01 declines**, the fallback is a `SECURITY DEFINER` wrapper 13 owns and 02 calls at the top of `postEntries` — which *is* a call-site change in 02, and is strictly worse. Settle before 01 is planned; the cost to 01 is three lines.

2. **N3 has no owner (GAP-1).** Requirements §3 states p50 < 200 ms and p99 < 800 ms for money movement. Manifest §3 assigns it to nobody; 01, 02, 03, 05 and 06 all cite it as a budget they spend and none owns the assertion. 13 can *measure* it (the SLI machinery is here), but the budget belongs with the write path. **Proposal: assign N3 to 02**, discharged by a latency test against the Compose stack in the shape of 06's `gate/budget.latency.test.ts` and 09's N4 test. Whoever owns it, the manifest needs the row.

3. **N4 is claimed with no discharging test (GAP-2).** 09 §10.4 asserts p50 < 50 ms and p99 < 150 ms "measured against the Compose stack with a seeded index", but §9 contains no such test — only the 5-second lag test, which measures a different thing. 09 needs one named latency test, or N4 has no evidence behind it.

4. **N9 is half-owned (GAP-3) and its AML clause is unowned (GAP-4).** The manifest gives N9 to 03; 03's own header says "the PCI-DSS half of N9 belongs to 04/M6". Record N9 as `shared` (03 KYC/AML, 04 PCI). Separately, requirements §9 mandates "ongoing AML transaction monitoring with a SAR filing workflow" and **no split builds it** — 03 §11 Q3 and 06 §11 Q5 both say so and both decline it. Either assign it or move it to §10 as an explicit exclusion with an `X*` ID. It cannot stay in requirements §9 unowned.

5. **Split 12 does not exist (GAP-5).** There is no `12-hot-accounts/spec.md`. M8 and N10 are claimed by a split with no spec, no tests and no code, and 02 §8 #3, 07 §6.9, 08 §8 and 09 §8.2 all name 12 as the mitigation for contention they have already measured. Until 12 ships, two requirements are unclaimed in fact while appearing claimed on paper — which is exactly the failure mode the coverage map exists to make impossible.

6. **M2 is double-claimed and undeclared (GAP-6).** Manifest §3 gives M2 to both 02 and 07. The division is real and clean — 02 owns the invariant (legs sum to zero, DB-enforced), 07 owns the three-leg fee construction that makes "≥ 2 legs" necessary — but the manifest does not say so, and §11's "exactly one split" makes it a violation as written. Record as `shared` with those two roles.

7. **06 and 10 both claim the freeze primitive (GAP-7).** 06 §2 puts "the freeze primitive — table, state, and the `freezeAccount` / `unfreezeAccount` functions" in scope and §10 #7 claims "exactly one freeze mechanism exists". 10 §2 puts "the account freeze primitive — `account_freezes`, `accounts.status`, the DB-level guard, `assertNotFrozen`" in scope and says "06's async scorer calls this and only this". They name different functions (`unfreezeAccount` vs `releaseFreeze`), different tables (`risk_subject_state.frozen` vs `account_freezes` + `accounts.status`), and 06 §11 Q3 proposes that `accounts.status` **not** carry risk freezes — which contradicts 10's guard trigger, whose entire predicate is `accounts.status = 'frozen'`. Both splits assert the same DoD line and 13 is named as the auditor of it. This is one decision, and it must be made before either is planned. **Recommendation: 10's design wins on mechanism** (the DB trigger is the only enforcement that cannot be bypassed), with 06's sequencing note honoured — extract 10's freeze tables and functions as stage 10a and land them alongside 06.

8. **`merchant_payout` may or may not go negative.** 07 §6.6 requires it (test 28 asserts `−9750`, test 32 asserts `user_wallet` stays protected, §11 Q3 asks 02 to make the overdraft check kind-aware); 10 §6.4 lists `merchant_payout` as coverage-constrained and 10 §10 #8 asserts it "never goes negative". Both cannot hold, and 02's `chk_accounts_no_overdraft` is the single constraint that decides it. Not 13's to resolve, but 13's audit fails whichever spec loses, so it needs settling in 02's plan.

9. **Event names drift between emitters and consumers.** 09 §7.1 and 06 §7 consume `topup.completed`, `withdrawal.initiated/.completed/.failed`, `payment.completed`, `payment.refunded`, `merchant_payout.completed`, `reversal.posted` and `transfer.failed`. The emitters publish `topup.settled`, `cashout.*` (05), `merchant.payment.captured`, `merchant.refund.created`, `merchant.payout.paid` (07) and `transaction.reversed` (10); 02 emits no `transfer.failed` at all. 13's catch-all subscription makes this visible but cannot fix it. **Proposal: 13 ships one test — `every event type named as consumed by any split is emitted by some split` — driven from a checked-in event catalogue**, in the shape of the coverage map. It is the same class of defect and the same fix. Needs one owner per name; the emitters' names should win.

10. **The scope vocabulary is not what 01 fixed.** 01 §4.4 pins five scopes (`wallet:read`, `wallet:write`, `merchant:write`, `support:read`, `support:write`) "so twelve splits do not each invent one". 10 §6.10 uses six different ones (`support:dispute:read`, `support:reversal:approve`, …) and 06 §5 uses `risk:admin`. 13's routes use 01's, and 13's route-authorization test enumerates every router — so this fails as written. One vocabulary, decided once. Same question for `@app/clock`, which 01 declares in `@app/core`, 03 claims as its own package, and 04 lists in its scope; and for 02 §4.1, which imports `withTransaction`, `enqueueEvent` and `idempotent` from `@app/core` while 01 exports them from `@app/db`, `@app/outbox` and `@app/idempotency`.
