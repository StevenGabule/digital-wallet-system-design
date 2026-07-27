# Opus Review

**Model:** claude-opus-5 (opus-plan-reviewer subagent)
**Generated:** 2026-07-27

---

# Review — `01-foundation/claude-plan.md`

Overall: this is a strong, unusually concrete plan. The stage decomposition is sensible, the traps it names are real, and it correctly absorbs the research corrections. But it has **one systemic blind spot (manifest §9 obligations assigned to 01 that neither spec.md nor the plan carries)** and **a genuine build-order inversion** that will produce silently-green tests. Both are fixable before a line is written.

Findings ranked by severity. Section refs: `P§` = claude-plan.md, `S§` = spec.md, `M§` = project-manifest.md.

## S1 — BLOCKING: six binding manifest §9 obligations on 01 are absent from the plan

M§9 outranks any individual spec. Grep of `01-foundation/`: `users`, `@app/clock`, `redis()`, `app_rw`, `read_side_ro`, `event_seq`, and any scope-registry export appear **nowhere** in spec.md, claude-spec.md, or the plan. Each is load-bearing for a split that builds *before* anyone would notice:

| Manifest | Obligation | Where the plan contradicts | Who breaks |
|---|---|---|---|
| **R7** | `users(id, handle, phone_e164)` — 01 owns it | S§3 "01 creates one Postgres table"; P§1 lists only `0001_outbox_events.sql` | 02 (`WalletDirectory`) and 03 (KYC keys to `users.id`) — parallel group A |
| **R8** | Access-token issuance — 01 owns it, minimally | S§11.1 left open; claude-spec.md "stays open for 03" is a direct reversal of a binding resolution | login path unowned; `sessions` unowned |
| **R9** | 01 owns `@app/clock` (`Clock`, `SystemClock`, `TestClock`) | S§4.1/P§Stage B put Clock in `@app/core`, TestClock in test-support | 03/04/05/11 simulators import `@app/clock` |
| **R10** | `redis()` joins the factories in `@app/config` | S§2 out-of-scope table defers Redis client to 12 | 06 builds nine Redis rules in group A |
| **R11** | 01 owns the Postgres roles/grants (`app_rw`, `read_side_ro`, `notifier_rw`, `wallet_audit_reader`, `wallet_ops`, `wallet_recon`) | absent everywhere | 09's and 13's grant tests |
| **R12** | 01 owns the scope registry (enumerable) | S§4.4 fixes prose vocabulary, no export; known-incomplete (06/10 scopes) | 13's coverage check |

Action: amend spec.md and add the work — `0002_users.sql`, `0003_roles_grants.sql` (Stage D), `redis()` factory (Stage C, behind `REDIS_URL`, not the AWS switch), exported `SCOPES` const + `Scope` union (with 06/10's scopes reconciled now), an `@app/clock` decision (eighth package or shim; reconcile DoD 2's package count), and an R8 decision (`POST /v1/sessions` or an explicit recorded waiver).

## S2 — BLOCKING: build-order inversion, with a silent-false-green failure mode

(a) **Stage E's outbox int tests need Stage I's bootstrap.** The `wallet-events` bus is created in Stage I; LocalStack returns `FailedEntryCount: 0` even for a **nonexistent bus** (research §4's known gap), so Stage E's publish path marks rows published while publishing nothing — green tests, zero delivery. Highest-value finding in the review.
(b) **Stage G cannot run**: every §9 idempotency test is (int) over HTTP and needs `useTestServer`/`useTestDynamoTable`/error envelope/IdempotencyKeys table, all scheduled later (Stages H and I).
(c) **Stage D's gate references a Stage E symbol**: the `tx-nominal` fixture asserts `enqueueEvent(pool, …)` fails to compile, but `enqueueEvent` is built in Stage E.

Suggested re-order: A → B → C → **C′ (bootstrap + useTestDynamoTable)** → D → E → F → **H′ (server assembly, envelope, healthz, useTestServer)** → G → I. Also: `plugin.test.ts`'s third case ("principal populated before idempotent() runs") moves to G/I.

## S3 — HIGH: `TxInDoubt` vs `TxRolledBack` indistinguishable at the release decision

Both reach `onSend` as `500 internal_error`. No specified carrier for the distinction, and it is a cross-package contract (error handler in the server, decision consumed by `@app/idempotency`). Fix: `@app/idempotency` exports a disposition setter; the shared error handler marks `'retain'` on `TxInDoubt` before serializing; add to §4.5's surface. State the general release-vs-store rule for downstream `AppError`s.

## S4 — HIGH: DoD 8's metrics have no home

`outbox_lag`, `outbox_poison_total`, `db_pool_wait_ms`, `db_pool_waiting`, `idempotency_complete_failed` are named but no stage builds a metrics facility. Define it minimally (counters/gauges in `@app/core` + structured log emission, 13 owns the scrape surface) or Stage I's audit of DoD 8 cannot pass honestly. Also: `outbox_lag` as a per-tick `count(*)` scan is wrong-shaped; prefer oldest-unpublished-age, sampled.

## S5 — HIGH: DoD 1 not achievable as written

No `npm install` in the command sequence; `DATABASE_URL`/`AUTH_JWT_SECRET` required with no default on a clean checkout; no stated mechanism for `.env` reaching the process. Fix: add install, `.env` bootstrap copy, `--env-file=.env` in scripts, `.gitignore` entry.

## S6 — HIGH: the §6.6 grep test fails against its own repository

`eslint.config.js` contains the banned identifiers as its ban list; the grep test contains its own needles; `.env.example` and every planning doc match. Pin scope: `*.ts` under `packages/**/src` + `services/**/src`, excluding the test itself and `env.ts`. Also name the ESLint `process.env` override list for tests/config/infra now.

## S7 — HIGH: `event_seq` missing from the wire contract (M§9.4), and seq is not commit-ordered

`DomainEvent`, the claim `RETURNING`, and the EventBridge `Detail` all omit `seq`; M§9.4 requires `event_seq` on the envelope. Adding it after 09 ships is a read-side migration. Separately: `seq` is assigned at INSERT, not COMMIT — a long transaction publishes out of order, so a monotonic-watermark consumer silently drops events. Document: per-aggregate version only, valid because the producing transaction holds the aggregate's row lock across `enqueueEvent`. Note `created_at` = transaction start, not commit.

## S8 — MEDIUM-HIGH: idempotent replay changes the Content-Type

`send(storedString)` produces `text/plain`; original was `application/json`. Byte-identical body assertion hides it. Fix: explicit `reply.type('application/json')` on replay + a content-type assertion; guard non-string `onSend` payloads (skip + metric); define the >64 KB behavior as the completion-failure path by design.

## S9 — MEDIUM-HIGH: `decorateRequest('principal', null)` vs `principal?: Principal` doesn't typecheck

Under `exactOptionalPropertyTypes`, `null` is not assignable. Declare `principal: Principal | null`; `requireAuth` narrows. Same gap: `req.idempotency` augmentation missing from §4.5's surface.

## S10 — MEDIUM-HIGH: test-support ↔ services/api package cycle; two plugins with no home

`useTestServer` needs the production plugin chain; chain lives in a service; service depends on packages whose tests import test-support. Extract `buildServer(opts)`, `requestContextPlugin`, error handler, healthz into a package (`@app/http`); `services/api` becomes a thin main; `useTestServer` calls the same factory.

## S11 — MEDIUM-HIGH: AsyncLocalStorage scope exits with the async onRequest hook

`als.run(ctx, fn)` in an async hook scopes to the hook only — later hooks/handler see undefined context. Pin the mechanism (`enterWith` in a non-async hook, or callback-form `run(ctx, done)`); add an integration assertion that context is populated in the handler, inside `withTransaction`'s callback, and in `onSend`.

## S12 — MEDIUM-HIGH: global advisory lock + pool-level statement_timeout interact badly

Migration lock is global regardless of schema (8 workers serialize; two-arg `pg_advisory_lock(4919170001, hashtext(schema))` fixes); `statement_timeout=5000` applies to the blocked lock wait and long DDL (`SET statement_timeout=0` on the migration connection); healthz needs a per-query timeout; sha256 over file bytes flips on CRLF (`.gitattributes` `*.sql text eol=lf`); `SET search_path TO schema` should be `TO schema, public`.

## S13 — MEDIUM-HIGH: canonicalJson underspecified

Decide and test: `bodyHash` of an absent body; `undefined` in arrays (→ `null`, JSON semantics); `toJSON` (honored before sorting); `-0` (normalize to 0); `BigInt`/`Map`/`Set` (throw); non-BMP sort key case.

## S14 — MEDIUM-HIGH: 5xx AppError messages reach the wire

`TxRolledBack.message` can carry pg constraint/table names. `toErrorBody` must emit a fixed generic message for any `httpStatus >= 500`, log the real one; contract: an AppError message is client-visible by definition.

## S15 — MEDIUM: pino `*.pan` redaction is single-level

fast-redact `*` matches one level. Document the limitation + depth-2 test + upgrade trigger, or recursive serializer.

## S16 — MEDIUM: two integration tests lack a stated mechanism

Reclaim/at-least-once tests need `OUTBOX_CLAIM_TIMEOUT_MS` lowered via `resetConfig` — which must also clear memoized AWS client factories. `store-unavailable` = nonexistent table name; add the missing §5.2 row (`503 idempotency_store_unavailable`, `Retry-After: 1`).

## S17 — MEDIUM: in-doubt fallback contradicts DoD 4

"Inject a connection-error fault" collides with the no-mocks rule and DoD 4's "genuinely concurrent integration test". Deterministic alternative: a `DEFERRABLE INITIALLY DEFERRED` constraint trigger calling `pg_sleep(1)` — fires during COMMIT, so the client is provably inside COMMIT for a full second; terminate from a second connection.

## S18 — MEDIUM: Money.allocate/percentOfBps semantics underspecified

"Floor" vs "toward zero" differ for negatives (refund fee legs are negative) — pick truncation, test negative. `allocate`: define domain (a ≥ 0? weights nonneg, at least one positive), failure behavior, earliest-index tie-break stated explicitly.

## S19 — MEDIUM: pk composition, sub validation, secret strength, correlation-id ingress

Validate `sub` against an ID grammar in `verifyToken` (a `#` in userId enables targeted 422-denial); `AUTH_JWT_SECRET` minimum 32 bytes; validate inbound `X-Correlation-Id` (`^[A-Za-z0-9_.:-]{1,64}$`, else mint) and bound the outbox column.

## S20 — MEDIUM: precedence rule vs deliberate deviations

The pg pool-options and search_path corrections live only in claude-research/"platform facts", but "spec.md wins" is the stated precedence — a literal reader builds the `connect`-event `SET`. Move both into the recorded amendments.

## S21 — MEDIUM: TDD viability per stage, honestly

Stage A has no tests (needs `passWithNoTests: true`; drop the TDD claim). Stage D has an internal chicken-and-egg (raw CREATE SCHEMA fixture → migrate tests → then useTestSchema). G/H fixed by reorder. Stage I is a checklist, not TDD — say so. `test-schema.test.ts` and `retry-exhaustion.test.ts` never named in a gate.

## S22 — MEDIUM: "50×" is two different requirements

In-test 50-iteration loop AND 50 consecutive invocations for the DoD audit; name the command; hold the transaction with `pg_sleep(0.2)` (a `setTimeout` inside `fn` violates the plan's own rule); add the third-request replay assertion.

## S23 — Lower severity (one line each)

healthz test closes the pool — re-init or isolate; `TestDb.pool` is a lie before `beforeAll` — getter that throws; pick per-suite `useTestDynamoTable` over per-worker env and say resetConfig clears memos; connection budget 8×20+extras vs max_connections=200 — pin maxWorkers/test DB_POOL_MAX; `enqueueEvent` validates type/aggregate/payload before INSERT (a CHECK violation aborts the caller's ledger transaction); poison `attempts` counts claims, not publish failures — name it; wire `bodyLimitBytes`/`PORT` into Fastify; assert `awsClientDefaults()` not `client.config.endpoint`; DoD 12 needs a concrete fixture test; DoD 2 package count changes with @app/clock and @app/http; OpenSearch adds ~45–60 s cold start for a service 01 never uses — accepted cost, note it; Stage A gate: `docker pull localstack/localstack:4.14` succeeds without credentials; reconcile DoD 3's Stage I audit with the risk table's "13's job" line.

## What's genuinely good

The `Tx` nominal brand as compile gate, the `committing`-flag classification, the TxInDoubt-not-released asymmetry, the refusal to ship `withRollback`, the `{userId}#{key}` namespace rationale, uniform 422s so the keyspace is not an existence oracle, `enqueueEvent` returning void, the single named mock exception with a sourced reason, and the three-mechanism endpoint-only enforcement. The plan's traps are real; these findings are additions, not replacements.
