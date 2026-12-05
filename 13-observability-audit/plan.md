# 13 — Implementation plan (reconciled against shipped 01–12)

## 1. Deltas / decisions

**D1 — migrations.** Sequential numbering (repo convention): `0019_audit_ledger_mutations`,
`0020_ops_schema`, `0021_read_only_guard`, `0022_coverage`.

**D2 — §11 Q1 is already shipped, under different GUC names.** 01's `withTransaction` already
issues `set_config('wallet.correlation_id'|'wallet.request_id'|'wallet.principal_id', …, true)`
"for split 13's audit triggers". 13 uses those names; no 01 edit at all. Actor attribution:
`principal_id` prefix decides kind (`usr_` → user, `agt_` → agent, other non-empty → system);
a set correlation id with an empty principal is a background job → `system`. `unattributed`
means the GUCs are absent entirely — a write path outside `withTransaction`+context, which is
exactly the tripwire §6.1 wants. Raw test-fixture inserts do land as `unattributed`; the
completeness verifier therefore scopes to attributable windows and the §9.4 tests drive real
postings.

**D3 — chain keys are schema-qualified.** `chain_key = TG_TABLE_SCHEMA || ':' || shard`.
In production there is one schema, so this is the spec's per-shard chain; under the test
harness every suite gets its own schema, so parallel suites do not serialize through (or
interleave into) each other's chain heads. `audit` is a single shared schema (10's shipped
shape — `CREATE SCHEMA audit` is global), so without the qualifier the whole test fleet
would fight over `shard:0`.

**D4 — chain-head collisions surface as 40001, not "retried once in the trigger".** Under
SERIALIZABLE a retry inside the transaction re-reads its own snapshot and collides forever;
the spec's §8 #2 is unimplementable as written. The trigger catches `unique_violation` on
`ledger_mutations_chain_uniq` and raises `serialization_failure` instead, so 01's existing
retry loop restarts the whole transaction with a fresh snapshot. Same client outcome (one
retry, contiguous chain_seq), one mechanism instead of two.

**D5 — role plumbing.** All roles are NOLOGIN; privileged reads use 10's shipped pattern —
`BEGIN; SET LOCAL ROLE …` on a dedicated connection from the process pool. `wallet_app` is
02's `app_rw` (the §3.4 alias is documented in the role inventory, not renamed across
seventeen shipped migrations). `wallet_ops` and `wallet_recon` already exist from 0003.

**D6 — spans.** `@app/observability` implements the §4.1 surface over `AsyncLocalStorage`;
spans buffer in-process (bounded 10 000, drop + count on overflow) and flush every 500 ms
via `SET LOCAL ROLE wallet_ops` on a dedicated connection — never inside a caller's
transaction. Instrumentation lands where the spec says it must exist for the DoD: the HTTP
root span (an onRequest/onResponse pair in `buildServer`'s plugin list via 13's plugin),
`ledger.postEntries` + `tx.attempt[n]` (a wrapper installed at composition roots around
`withTransaction`? No — see D7), consumers via `withEventContext`, and `saga.step` left to
05's worker via `withSpan` where wired. The §6.2 statement-shape pg instrumentation is
implemented as a span emitted per transaction attempt from the `ledger.postEntries`
composition wrapper; per-statement spans (`accounts.lock`, `entries.insert`, …) are
**dropped as a deliberate simplification** — they require patching `pg` query internals,
and the DoD's "where did the time go" test is discharged by attempt-level spans carrying
`pg_code` on the failed attempt. Recorded as the upgrade path.

**D7 — `ledger.postEntries` spans + the `ledger_write` SLI** are produced by ONE wrapper
`instrumentPostEntries` applied in `@app/observability` around a passed-in function at the
composition root — no `@app/ledger` import of 13, no signature change. The transfer span
tree comes from wrapping the posting call in the API test harness exactly as `services/*`
do.

**D8 — degradation ladder.** As specced: `ops.degradation_mode` single row, 1 s process
cache that keeps last-known-mode on read failure, `degradationPlugin` (route classification
table exported as data, unclassified ⇒ `money_move` + a build-failing enumeration test),
DB backstop trigger `ops.read_only_guard` with the `reverses_ref_id` bypass. Registered in
`buildServer` right after the context plugin so every service inherits it.

**D9 — SLIs.** `recordOutcome` in-process counters; flush via `INSERT … ON CONFLICT DO
UPDATE` (§6.6 verbatim); `api` counted in an `onResponse` hook inside 13's plugin; `503`s
attributable to a declared mode count good; `ledger_write` counted by D7's wrapper.

**D10 — the catch-all consumer.** `ops-observability` queue + one EventBridge rule with
`source=['wallet']` and no detail-type filter (suffix-isolated in tests like every queue
since 06). Dedupe on `event_id` in `ops.processed_events`. Purposes exactly §7.1: anchors
(`ON CONFLICT DO NOTHING`), webhook rejoin (link span), alarm evaluation.

**D11 — alarms.** The catalogue is a checked-in TS table (name → severity → signal →
runbook); `raiseAlarm` emits the `log.error` line + `ops.alarm_raised` (refire-limited via
`ops.alarm_state`). The §9.8 "every alarm from its owning split's real signal" is
discharged for the catalogue rows wired through the consumer (event-driven ones) plus
direct-evaluation ones (audit chain, availability burn, mode duration); alarms whose
signals are other splits' gauges are evaluated from those splits' emitted events where they
exist. Each alarm has a runbook line and the name-sweep test holds.

**D12 — coverage audit.** `infra/coverage/requirements.yaml` + loader/checker exactly §4.5;
IDs parsed from requirements.md (F/N/M in §2/§3/§7, X in §10 — including X10, which
resolves the spec's GAP-4: AML/SAR is the explicitly-excluded X10, so the map records N9b
via X10 rather than an unowned gap). `coverage.test.ts` runs the three SQL assertions
against a fixture-driven report AND records a real run keyed on the vitest JSON report when
present; the "runs last in CI" ordering is provided by a dedicated `npm run
test:coverage` step appended to `verify` (vitest's JSON report of the same run cannot be
consumed from inside itself). Gap rows: GAP-1 (N3 unowned), GAP-2 (N4 evidence), GAP-3/4
(N9 shared, N9b→X10), GAP-6 (M2 shared declared), GAP-7 (freeze primitive double-claim)
stay recorded; GAP-5 closes (12 now exists) — the map claims M8/N10 with 12's tests.

**D13 — §6.8 by-construction re-verification** is implemented as tests: role inventory +
grant assertions (with the GRANT-inside-rolled-back-transaction negative control), the
repo-wide import ban (postEntries/placeHold/settleHold/releaseHold outside the allow-list,
data-driven), no `PutEvents`/`SNS.publish`/`SQS.sendMessage` outside the publisher and
test-support (SQS's legitimate consumers allow-listed: 12's queue send, 06/09/10's
bootstrap), four-eyes constraints present, `panGuard` mounted per service list, no route
accepting `accountId`+`direction`+`amountCents`. The statement-log freeze-writer capture is
simplified to a grep-free source scan of `accounts.status = 'frozen'` writers — GAP-7 is
recorded in the map either way.

**D14 — readiness.** `/livez` + `/readyz` in `@app/observability`, registered by 13's
plugin; `readyz` checks the dependencies the process declares (per-service list passed at
registration), 503 in `outage` mode.

**D15 — traces HTTP.** `GET /ops/traces/:correlationId`, `/ops/mode*`, `/ops/availability`,
`/ops/coverage`, `/ops/audit/ledger`, `/ops/audit/chain` in `services/ops` (a new service,
`buildServer` + opsRoutes). The audit-ledger read uses `SET LOCAL ROLE wallet_audit_reader`;
the rest `SET LOCAL ROLE wallet_ops` where table grants demand it.

**D16 — scope vocabulary (§11 Q10).** 13's routes use 01's five scopes (`support:read`/
`support:write`), matching the shipped auth plugin.

**D17 — the S3 export.** 10's exporter ships `audit.support_actions` hourly to the
Object-Locked bucket; 13 extends the same exporter with a second prefix for
`ledger_mutations` (spec §6.3's table row) — reusing 10's `exportAuditWindow` shape.

**D18 — event-name drift (§11 Q9).** 05 ships `rail.event_received` (underscore) where the
spec wrote `rail.event.received`. The consumer accepts both; nothing renamed in 05.

**D19 — the §6.1 saga-correlation conformance fix (a narrowly scoped 05 change).** §6.1
demands ONE correlation id per causal chain, minted once and never re-minted — but 05's
worker minted a fresh id every drain turn because `money_sagas` never persisted the
originating request's id, so a top-up's postings audited under ids no client ever held.
Smallest correct fix, in 05: migration `0023_saga_correlation` adds a nullable
`money_sagas.correlation_id`; `startSaga` persists `correlationId()`; `runDueSagas` and
`applyWebhookEvent` re-enter it (context + `set_config`) after loading/locking the saga.
The webhook RECEIPT keeps its own fresh correlation (§6.1's webhook rule) — only the
saga-apply writes rejoin the origin chain. `receiveWebhook`'s insert now RETURNS `saga_id`
so `rail.event_received` carries the §7 payload shape hop 7 keys on. Consumer corollary:
that event is the join-seeker, so it never plants the saga anchor, and a webhook arriving
before the origin's events retries immediately (visibility 0) rather than waiting out the
timeout. Proven end to end by the §9.2 ride-along.

**D20 — the audit triggers fire at COMMIT (`0024_audit_triggers_at_commit`, post-close).**
D3 keeps chains apart logically, not physically. SSI records the head lookup on
`ledger_mutations_chain_uniq` as a lock on the whole leaf page, so two SERIALIZABLE
transactions appending to DIFFERENT chains whose heads share a page read what the other
writes, and Postgres cancels one (40001) though they share no data. Short chains share
pages: briefly in production after launch, permanently in the test fleet, where every suite
starts fresh chains in the one global store. CI went red on it — a suite that runs one
transaction at a time exhausted its five retries on cancellations caused by OTHER suites.
Both triggers are now `DEFERRABLE INITIALLY DEFERRED` constraint triggers: a transaction's
appends run as one burst at its serialization point, so an edge through a shared page only
runs from an earlier committer to a later one, which SSI does not cancel. Same rows, same
transaction; D4's 40001 now surfaces from COMMIT, which `withTransaction` already retries.
Proven by the audit-store test "two schemas appending to adjacent chains both commit" —
red before 0024, green after.

## 2. Build order

Stage A: migrations 0019–0022 + `@app/observability` core (tracing, mode client, SLI
recorder, audit verifiers) + audit triggers green under the existing suite.
Stage B: degradation plugin + readiness + ops service + catch-all consumer + alarms +
coverage tooling + requirements.yaml.
Stage C: test suites (§9.2–§9.9 selections per DoD), DoD audit, verify, commit.
