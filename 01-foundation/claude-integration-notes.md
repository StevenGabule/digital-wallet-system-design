# Integration Notes — Opus Review, Iteration 1

Review: `reviews/iteration-1-opus.md` (23 findings). Verdict on each, with the shape it takes
in the updated plan (`claude-plan.md`, rewritten) and spec (`spec.md` §12 amendment appendix).

## Integrated as-is (20 of 23)

| Finding | Where it landed |
|---|---|
| **S1** R7/R9/R10/R11/R12 — the manifest §9 obligations | `0002_users.sql` + `0003_roles_grants.sql` (Stage E); `redis()` factory in `@app/config` behind `REDIS_URL` (Stage C); new **`@app/clock`** package (Stage B) — Clock moves out of core, TestClock out of test-support; exported `SCOPES` const + `Scope` union in `@app/auth`, seeded with 06's and 10's known scopes (Stage G). Spec §12.1. |
| **S2** build-order inversion | Stages renumbered A→J: bootstrap moves to Stage D (right after config — it needs nothing else); the HTTP package (S10) builds before idempotency; the `tx-nominal` `enqueueEvent` fixture moves to the outbox stage. The false-green trap (PutEvents against a nonexistent bus) is now named in the risk table. |
| **S3** TxInDoubt carrier | `@app/idempotency` exports `setIdempotencyDisposition(req, 'retain' \| 'release')`; the shared error handler in `@app/http` marks `'retain'` on `TxInDoubt`. General rule stated: store 2xx + deterministic 4xx except 409/429; release 5xx except `TxInDoubt`. Spec §12.2. |
| **S4** metrics home | Minimal `metrics` module in `@app/core`: named counters/gauges + periodic structured log emission; 13 owns any scrape surface. `outbox_lag` redefined as oldest-unpublished age, sampled every 10 ticks. Spec §12.3. |
| **S5** DoD 1 gaps | DoD 1 sequence now starts `npm install`; `infra:up` copies `.env.example` → `.env` if absent; scripts carry `--env-file=.env`; `.env` already gitignored. Spec §12.4. |
| **S6** grep-test self-match | Scope pinned: `*.ts` under `packages/**/src` and `services/**/src` only, excluding `packages/config/src/env.ts`; the test reassembles its needles from fragments so it cannot match itself. ESLint `process.env` overrides enumerated: `**/*.test.ts`, `**/test/**`, `infra/**`, `vitest.config.ts`. Spec §12.5. |
| **S7** event_seq | `seq` added to claim `RETURNING`, `DomainEvent.eventSeq`, and the EventBridge `Detail`. Semantics documented: insertion-ordered with gaps, **not** delivery-monotonic; valid as a per-aggregate version only because the producing transaction holds the aggregate's row lock across `enqueueEvent`. `created_at` = transaction start, noted. Spec §12.6. |
| **S8** replay content-type | Replay sets `application/json` explicitly; `m3-protocol.test.ts` gains a content-type assertion; non-string `onSend` payloads are skipped + counted; >64 KB responses take the completion-failure path **by design** (response sent, key stuck, metric). Spec §12.7. |
| **S9** decoration typing | Augmentations: `principal: Principal \| null`, `idempotency: IdempotencyContext \| null`; `requireAuth` narrows. Both in the spec surface now. Spec §12.8. |
| **S10** package cycle | New **`@app/http`**: `buildServer(opts)`, `requestContextPlugin`, error handler, `/healthz`. `services/api` is a thin main; `useTestServer` calls `buildServer`. Spec §12.9. |
| **S11** ALS propagation | Mechanism pinned: `enterWith(ctx)` in a **non-async** `onRequest` hook. New int assertion: context visible in handler, inside `withTransaction`'s callback, and in `onSend`. Spec §12.10. |
| **S12** lock × timeout | Two-arg `pg_advisory_lock(4919170001, hashtext(schema))`; migration connection runs `SET statement_timeout = 0`; healthz uses a per-query timeout; `.gitattributes` `*.sql text eol=lf`; `search_path TO <schema>, public`. Spec §12.11. |
| **S13** canonicalJson edges | Pinned: `bodyHash(undefined) === bodyHash(null)` (absent body ≡ null); `undefined` in arrays → `null`; `toJSON` honored before sorting; `-0` → `0`; `BigInt`/`Map`/`Set` throw; non-BMP sort-key test case added. Spec §12.12. |
| **S14** 5xx message leak | `toErrorBody` emits a fixed generic message for `httpStatus >= 500` regardless of class; real message logged only. Contract: an AppError message is client-visible by definition. Spec §12.13. |
| **S16** test mechanisms | Outbox reclaim suites run `OUTBOX_CLAIM_TIMEOUT_MS=100` via `resetConfig`, which now also clears memoized AWS client factories; `store-unavailable` points `IDEMPOTENCY_TABLE` at a nonexistent table; §5.2 gains `503 idempotency_store_unavailable` + `Retry-After: 1`. Spec §12.14. |
| **S17** in-doubt determinism | Fault-injection fallback deleted. Mechanism: test-schema `DEFERRABLE INITIALLY DEFERRED` constraint trigger calling `pg_sleep(1)` — client provably inside COMMIT; `pg_terminate_backend` from a second connection. Deterministic, real backend, DoD 4 intact. |
| **S18** Money semantics | `percentOfBps` = **truncate toward zero**, negative-amount test added. `allocate`: `a ≥ 0`, weights nonnegative safe integers with at least one positive, else `MoneyError`; largest-remainder with **earliest-index tie-break**, stated. Spec §12.15. |
| **S19** ingress hardening | `verifyToken` validates `sub` against `^[a-z]{2,3}_[0-9a-z]{16}$`; `AUTH_JWT_SECRET` ≥ 32 chars enforced at `initConfig`; inbound `X-Correlation-Id` validated `^[A-Za-z0-9_.:-]{1,64}$` else minted; `outbox_events.correlation_id` gains `length ≤ 64` CHECK. Spec §12.16. |
| **S20** precedence holes | The pg pool-options and `search_path` config-object corrections promoted from "platform facts" to recorded amendments. Spec §12.17. |
| **S21/S22** TDD honesty + 50× | `passWithNoTests: true`; Stage A and Stage J carry no TDD claim; Stage E sequences raw-schema fixture → migrate tests → `useTestSchema`; `test-schema` and `retry-exhaustion` named in gates. M3: in-test 50-iteration loop **and** `npm run test:m3` (50 consecutive invocations) at Stage J; transaction held with `pg_sleep(0.2)`; third-request replay assertion added. |
| **S23** (all 16 line items) | Folded into stages and risk table: healthz pool re-init, lazy `TestDb` getters, per-suite `useTestDynamoTable`, `maxWorkers`/test `DB_POOL_MAX` budget, `enqueueEvent` validates before INSERT, poison-counts-claims named, `bodyLimit`/`PORT` wiring, `awsClientDefaults()` assertions, DoD 12 fixture test, DoD counts → nine packages, OpenSearch cold-start accepted, `docker pull` gate in Stage A, DoD 3 audit scoped to "repo as of 01". |

## Adapted (2 of 23)

| Finding | Decision and why |
|---|---|
| **S1/R8** token issuance | R8 says 01 owns issuance "minimally: issue and verify." Integrated as: **`signToken`/`verifyToken` are the system's only issuer**, exported for tests and for 03 to call from its future login flow. No `POST /v1/sessions` in 01 — there is no credential store to authenticate against until 03 exists, and an endpoint that mints a token for whoever asks is auth theater. This is a recorded delta against R8's letter, compliant with its intent (issuance is owned, in 01, minimally). Spec §12.1 records it; 03's plan inherits the endpoint question with the primitive already in place. |
| **S15** redaction depth | Limitation documented rather than engineered away: fast-redact `*` is single-level; a depth-2 test *documents* the non-redaction; upgrade trigger = the first log call site that nests payloads two deep (the fix is a recursive scrub serializer, ~20 lines, at measurable per-line cost). Redaction is the second layer behind M6's schema-level no-PAN rule, which is the real control. |

## Rejected (0)

Nothing rejected. The review manufactured no objections; every finding was either a real gap
(S1, S2, S3, S7 foremost) or a cheap-now/expensive-later pin.
