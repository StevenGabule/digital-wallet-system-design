# Implementation Plan — Split 01 Foundation (Digital Wallet) — rev 2

Rev 2 integrates the Opus review (`reviews/iteration-1-opus.md`; decisions in
`claude-integration-notes.md`). Two structural changes from rev 1: the manifest §9
obligations (R7–R12) are now in scope via spec §12.1, and the build order is corrected so no
stage's tests depend on a later stage's artifacts — the old order had outbox integration
tests publishing to a bus that didn't exist yet, which LocalStack turns into a **silent
false green** (`FailedEntryCount: 0` against a nonexistent bus).

## 0. What this is

Split 01 of a custodial digital wallet backend: the primitives twelve later splits import.
01 moves no money; it owns the machinery that makes downstream rules enforceable. Fresh
repo; nothing exists but planning docs.

Reading order for the implementer: **`spec.md` is normative — §12 (amendment appendix)
outranks §1–§11 where they conflict.** `claude-spec.md` records amendments and platform
facts; `claude-research.md` has the sourced version pins. Where this plan and spec.md
disagree, spec.md (§12 first) wins.

### Non-negotiables governing every stage (manifest §6)

1. Money is integer cents; one `Money`; never a float.
2. Events only via `enqueueEvent(tx, …)` inside `withTransaction`; consumers dedupe on
   `event_id`; at-least-once.
3. Money-moving POSTs are idempotent via the `processing`-first protocol (M3).
4. Local vs. cloud is `AWS_ENDPOINT_URL` and nothing else (Redis has its own `REDIS_URL` —
   Redis is not AWS). Lint + test enforced.
5. TDD; integration tests against the real Compose stack. Exactly one named mock exception:
   the PutEvents partial-failure unit test (LocalStack cannot emulate per-entry failures).
6. No build step; Node ≥ 24.12 runs `.ts` natively; `tsc --noEmit` is the type gate.

### Version pins (research-validated)

Node ≥ 24.12 · TS `^5.8` · fastify `^5.10.0` · fastify-plugin `^5` · pg `^8.22.0` ·
pino `^9` · AWS SDK v3 current · vitest `^3` · `postgres:16-alpine` ·
`localstack/localstack:4.14` (not `:3` — `ReturnValuesOnConditionCheckFailure` no-ops
before 4.0) · redis client (`redis@^4`) for the R10 factory.

## 1. Target layout

```
package.json                  # workspaces; engines >=24.12; scripts below
tsconfig.base.json / tsconfig.json
eslint.config.js              # process.env ban (+ §12.5 overrides); identifier ban
vitest.config.ts              # passWithNoTests; unit + integration projects; maxWorkers
.env.example  .gitattributes  # *.sql text eol=lf
packages/
  clock/        @app/clock        Clock, SystemClock, systemClock, TestClock   (spec §12.1)
  core/         @app/core         Money, ids, AppError family, canonicalJson/bodyHash,
                                  RequestContext (ALS), logger, metrics        (§4.1, §12.3)
  config/       @app/config       env → frozen Config; AWS factories + redis() (§4.2, §12.1)
  db/           @app/db           pool, Tx, withTransaction, PgErrorCode, migrate (§4.3)
  http/         @app/http         buildServer, requestContextPlugin, error handler,
                                  /healthz                                     (§12.9)
  auth/         @app/auth         Principal, JWT, authPlugin, SCOPES registry  (§4.4, §12.1)
  idempotency/  @app/idempotency  IdempotencyStore, idempotent(), disposition  (§4.5, §12.2)
  outbox/       @app/outbox       enqueueEvent, claim/publish repo, publisher  (§4.6, §12.6)
  test-support/ @app/test-support useTestSchema, useTestDynamoTable, useTestServer,
                                  capturingPublisher, drainOutbox, waitFor     (§4.7)
services/
  api/                            initConfig → buildServer(routes).listen(PORT)
  outbox-publisher/               initConfig → runPublisher(signal)
infra/
  compose.yaml                    §6.7 verbatim (localstack 4.14, kms)
  bootstrap.ts                    IdempotencyKeys + wallet-events bus, idempotent
  migrations/0001_outbox_events.sql  0002_users.sql  0003_roles_grants.sql
```

**Nine packages, two services** (DoD 2 as amended §12.18). Every package `"type": "module"`,
`"exports"` → `./src/index.ts` (workspace symlink realpath escapes the node_modules
type-stripping ban; never `--preserve-symlinks`). Relative imports carry `.ts`. No tsconfig
`paths`.

Scripts: `infra:up` (compose up + wait healthy + copy `.env.example`→`.env` if absent) ·
`infra:down` · `infra:bootstrap` · `db:migrate` · `test` · `test:m3` (the 50-consecutive M3
audit) · `typecheck` · `lint` · `verify` (typecheck && lint && test, sequential — piping
swallows exit codes). Node processes launch with `--env-file=.env`.

Package dependency order:

```
clock → core → config → db → {http, auth, outbox} → idempotency → services
                 test-support grows alongside; dev-only; lint-fenced to *.test.ts and infra/
```

## 2. Stages

TDD-shaped where honestly possible: failing tests first, then implementation, `verify`
green, one commit per stage (stage letter in the message). Stages A and J carry no TDD
claim — A is scaffold, J is an audit.

### Stage A — scaffold + Compose stack

Root package.json, tsconfig.base (`nodenext`/`esnext`/`noEmit`/`strict`/
`erasableSyntaxOnly`/`verbatimModuleSyntax`/`allowImportingTsExtensions`/
`noUncheckedIndexedAccess`/`exactOptionalPropertyTypes`), nine package skeletons,
`eslint.config.js` (§6.6 rules with §12.5's override list), `vitest.config.ts`
(`passWithNoTests: true`; `maxWorkers` pinned and test-profile `DB_POOL_MAX` lowered so
workers × pool + publisher stays under `max_connections=200`), `.gitattributes`,
`.env.example` (≥ 32-char dev `AUTH_JWT_SECRET`), `infra/compose.yaml` per §6.7 as amended.

**Gate:** `docker pull localstack/localstack:4.14` succeeds **without credentials** (if this
tag ever gates on a token, every later split is dead — find out now); `infra:up` healthy ×4
(OpenSearch's ~45–60 s cold start is an accepted cost — 01 never uses it but DoD 11 gates
on it); `verify` green on the empty skeleton.

### Stage B — `@app/clock` + `@app/core`

Clock first (four exports, trivial). Then core in this order: **AppError family** +
`toErrorBody` (fixed generic message for any `httpStatus >= 500` — §12.13); **Money**
(branded number, ±10^12 bounds, throw-on-overflow; `percentOfBps` truncates toward zero
with a negative-amount test; `allocate` domain + earliest-index tie-break per §12.15);
**ids** (`newId`/`isId`, Crockford base32, `IdPrefix` incl. `'usr'`, `'hw'`);
**canonicalJson/bodyHash** with §12.12's edge rules, each a named test case;
**RequestContext** on ALS; **logger** (pino, context merge, §6.5 redact list — single-level
limitation documented by a depth-2 test per integration notes); **metrics** (§12.3: named
counters/gauges + 30 s structured emission; no scrape surface).

**Gate:** §9 core tests green (`money` incl. new negative/edge cases, `canonical-json` incl.
§12.12 cases, `ids`, `context`, `logger` incl. depth-2 documentation case). Pure unit; no
stack.

### Stage C — `@app/config`

`initConfig` (single `process.env` reader; validates §4.2's table; rejects short
`AUTH_JWT_SECRET`; resolves `secretsmanager://` in `*_SECRET`; freezes; memoizes), AWS
client factories (the two `endpoint !== undefined` expressions are the entire local/cloud
difference; `forcePathStyle` S3-only), **`redis()`** (R10 — memoized, from `REDIS_URL`,
explicitly not part of the AWS switch), `resetConfig` disposing **all** memoized clients
(§12.14 — a stale memo makes later table/endpoint overrides silently not take).

**Gate:** `env.test.ts` (incl. secret-length rejection), `aws-clients.test.ts` (assert on
`awsClientDefaults()`'s return, not SDK internals). Unit only.

### Stage D — `infra/bootstrap.ts` + `useTestDynamoTable`

Moved up from rev 1's Stage I — needs only config, and Stages F/I integration tests are
meaningless without it (the false-green trap). Bootstrap creates `IdempotencyKeys` (TTL on
`ttl`) and the `wallet-events` bus, swallowing already-exists errors. `useTestDynamoTable`
(per-suite table, created in `beforeAll`, dropped in `afterAll`, `resetConfig` re-pointing
`IDEMPOTENCY_TABLE`).

**Gate:** `bootstrap.test.ts` *(int)* — twice-run is a no-op; table has TTL enabled; bus
exists. `secret-refs.test.ts` *(int)* lands here too (Secrets Manager via LocalStack `kms`
stack availability is not needed — the reference parser is what's under test; a literal
passes through).

### Stage E — `@app/db` + migrations 0001–0003 + schema test-support

1. Pool from config: `statement_timeout` / `idle_in_transaction_session_timeout` as **Pool
   options** (§12.17), per-pool OID-20 parser (assert safe integer → number; NUMERIC stays
   string), `pool.on('error')` mandatory.
2. `withTransaction` per §6.1 + the §6.1 amendment (post-BEGIN `set_config` round trip for
   `wallet.correlation_id`/`request_id`/`principal_id`): fresh connection per attempt;
   retry `40001`/`40P01` full-jitter ≤ 5 → `SerializationFailure`; `committing` flag →
   `TxInDoubt` (no rollback, no retry); rollback-then-`release()` on failure (successful
   rollback ⇒ connection reusable), `release(err)` only when ROLLBACK itself throws;
   `AppError` passthrough else `TxRolledBack`; nesting throws; `Tx` nominal (brand exported,
   constructor not).
3. Migration runner per §6.4 + §12.11: **two-arg advisory lock** (`hashtext(schema)`),
   `SET statement_timeout = 0` on its own connection, `search_path TO <schema>, public`,
   checksum over bytes (LF-pinned).
4. Migrations: `0001_outbox_events.sql` (§3.2 + §12.16's correlation-id length CHECK),
   `0002_users.sql`, `0003_roles_grants.sql` (§12.1).
5. test-support: `useTestSchema` (lazy getters that throw before `beforeAll` — §S23),
   `truncateAll`, `resetConfig`. No `withRollback`, ever.

Internal TDD sequencing (the chicken-and-egg named in review S21): migrate tests run against
a raw `CREATE SCHEMA` fixture first; `useTestSchema` is then built **on** the passing
runner; remaining db tests use it.

**Gate:** `migrate.test.ts`, `migrate-concurrent.test.ts` (triple-`migrate()`
`Promise.all`), `with-transaction.test.ts`, `serializable-retry.test.ts` (Promise.all, an
observed `tx.attempt > 1`), `retry-exhaustion.test.ts`, `in-doubt.test.ts` — deterministic
via §S17's mechanism: a `DEFERRABLE INITIALLY DEFERRED` constraint trigger calling
`pg_sleep(1)` puts the client provably inside COMMIT; `pg_terminate_backend` from a second
connection; assert `TxInDoubt`, no retry — `nesting.test.ts`, `test-schema.test.ts`
(committed rows visible from an independent pool). All *(int)*.

### Stage F — `@app/outbox` + `services/outbox-publisher`

1. `enqueueEvent(tx, …)`: **validates type shape, aggregate_id length, payload
   is-plain-object before the INSERT** (a CHECK violation would abort the caller's ledger
   transaction as an opaque `TxRolledBack` — throw `ValidationError` instead); correlation
   from ambient context; returns void.
2. Claim/publish/mark per §6.3 with `seq` in the `RETURNING` and `eventSeq` on
   `DomainEvent` + the EventBridge `Detail` (§12.6). Chunk ≤ 10; only response entries
   carrying an `EventId` get marked; poison at `attempts >= maxAttempts` (**attempts counts
   claims, not publish failures** — a crash-looping publisher burns attempts without a
   single PutEvents; named, accepted); sweep every 300 ticks; `outbox_lag` as
   oldest-unpublished age sampled every 10 ticks (§12.3).
3. `eventBridgePublisher`, `setPublisher` seam, `publisherTick`, `runPublisher`
   (AbortSignal, SIGTERM drains in-flight batch).
4. `services/outbox-publisher` thin main. test-support: `capturingPublisher`,
   `drainOutbox`, `waitFor`.
5. The `tx-nominal.type-test` fixture lands here (rev 1 had it in the db stage before
   `enqueueEvent` existed): `tsc --noEmit` over a fixture asserting `enqueueEvent(pool, …)`
   and `enqueueEvent(client, …)` fail to compile.

**Gate:** `enqueue.test.ts` *(int)* — invisible before commit, present after, **absent
after rollback**; validation-before-INSERT cases — `publisher-tick.test.ts` *(int)*,
`publisher-concurrent.test.ts` *(int)* (three concurrent ticks, 200 events, no double-claim,
full union), `at-least-once.test.ts` *(int)* — reclaim suites run
`OUTBOX_CLAIM_TIMEOUT_MS=100` via `resetConfig` (§12.14) — and `partial-batch.test.ts`
(**unit**, stubbed publisher — the one named mock exception) + a chunking unit test.

### Stage G — `@app/auth`

JWT per §4.4 (HS256, `alg` never read, timing-safe, 30 s skew) + §12.16's `sub` grammar
validation; **`SCOPES` registry + `Scope` union** (§12.1, seeded with 06/10's scopes);
`authPlugin` (fastify-plugin v5; `decorateRequest('principal', null)`;
`principal: Principal | null` augmentation per §12.8); `requireAuth` narrows;
`requireScopes(...Scope[])`. `signToken` = the system's only issuer (R8 delta, recorded).

**Gate:** `jwt.test.ts` (adds bad-`sub` cases), scope-registry unit tests. The
`plugin.test.ts` ordering case ("principal before idempotent()") moves to Stage I where both
halves exist.

### Stage H — `@app/http` + `services/api`

`buildServer(opts)` factory (§12.9 — kills the test-support ↔ services cycle):
`requestContextPlugin` as a **non-async `onRequest` hook using `enterWith`** (§12.10; an
async hook's `run()` scope dies with the hook), correlation-id ingress validation (§12.16),
`authPlugin`, route-plugin list, §5.1 error handler (v5 full-schema Ajv,
`FST_ERR_VALIDATION` → 400 with path; §12.13 generic-message rule;
`setIdempotencyDisposition(req,'retain')` on `TxInDoubt` — §12.2), `/healthz` with a
per-query 1 s timeout, `bodyLimit` and `PORT` wired from config. `services/api` = thin
main. test-support: `useTestServer` (calls `buildServer` — production envelope by
construction), `authHeader`, `idempotencyHeader`.

**Gate:** `healthz.test.ts` *(int)* (503 case isolated so the closed pool doesn't poison
siblings — own suite + pool re-init), envelope tests incl. 5xx-generic-message, **ALS
propagation int test**: `currentContext()` populated in handler, inside `withTransaction`'s
callback, and in `onSend` (§12.10 — core's unit tests can pass while the Fastify wiring is
broken; this is the test that catches it).

### Stage I — `@app/idempotency`

Store then middleware, per §6.2 + amendments:

1. `dynamoIdempotencyStore`: conditional `PutItem` claim with
   `ReturnValuesOnConditionCheckFailure: 'ALL_OLD'` (why LocalStack ≥ 4.0 is mandatory);
   `complete`/`release` guarded by `status = processing AND requestId = :rid`;
   `pk = "{userId}#{key}"`; TTL constant 172 800.
2. `idempotent()` preHandler: §5.2's table including the new
   `503 idempotency_store_unavailable` row; uniform 422s; 409 + `Retry-After: 1`.
3. `onSend` completion: §12.2's release rule (store 2xx + deterministic 4xx exc. 409/429;
   release 5xx exc. **TxInDoubt — never released**); replay sets `application/json`
   (§12.7); per-request already-recorded flag (an `onSend` error can re-invoke it);
   non-string/oversize payloads → skip + `idempotency_complete_failed`, by design.

**Gate (all *(int)*, via `useTestServer` + `useTestDynamoTable`):** `m3-protocol.test.ts`
(four M3 rows + key-shape 400 + **content-type asserted on replay**),
**`m3-race.test.ts`** — two identical concurrent requests against a handler holding
`SELECT pg_sleep(0.2)` inside a serializable transaction (not `setTimeout` — that would
violate the no-external-await rule): exactly one 200, one 409, one handler execution
(row-count assertion), **in-test loop 50×**, plus a third request asserting stored replay
with `Idempotent-Replay: true`; `release-on-failure.test.ts` (TxRolledBack releases /
TxInDoubt retains / 4xx stored — via §12.2's disposition path);
`principal-scoping.test.ts`; `ttl.test.ts` (attribute value only — LocalStack's sweep is
60-min); `store-unavailable.test.ts` (nonexistent table → 503, handler never runs);
preHandler-order test (principal populated before `idempotent()`).

### Stage J — final audit

Not TDD — a checklist run. The §6.6 grep test (§12.5 scope, self-referencing needles
assembled from fragments). The **DoD 12 fixture**: an integration test that imports `Money`,
`withTransaction`, `enqueueEvent`, `Principal`, `idempotent()` and registers a route through
`buildServer` without touching any 01 package. `npm run test:m3` — 50 **consecutive
invocations** of the race suite (distinct from the in-test loop; both required, §12.18).
Then the DoD (§10 as amended by §12.18), item by item, from a clean checkout:
`npm install && npm run infra:up && npm run infra:bootstrap && npm run db:migrate && npm test`.
Each DoD item's evidencing command or test named in the final commit message. DoD 3's scope
is the repo as of 01 (13 re-audits repo-wide later).

## 3. Cross-cutting rules

- Spec signatures byte-for-byte; §12 first. Twelve splits were specced against them.
- `erasableSyntaxOnly`: no enums/namespaces/param-properties/decorators; `import type`
  everywhere types-only.
- `exactOptionalPropertyTypes` + AWS SDK: conditional spread over explicit `undefined`.
- Nothing non-database awaits inside `withTransaction`'s callback.
- Integration isolation: schema-per-suite + per-suite Dynamo table; never rollback
  isolation. Connection budget: workers × test `DB_POOL_MAX` + publisher < 200.
- Commit per stage; `verify` green before each.

## 4. Risks and their planned answers

| Risk | Answer |
|---|---|
| LocalStack false-green on missing bus / >10 entries / no partial failures | bootstrap in Stage D **before** any outbox int test; chunking + partial handling unit-tested against stubs; int tests assert only end-to-end delivery |
| DynamoDB TTL never fires locally | assert stored attribute only |
| `in-doubt` timing | deterministic: deferred constraint trigger + `pg_sleep(1)` inside COMMIT, terminate from second connection (no fault injection — DoD 4 stands) |
| M3 race passing by luck | in-test 50× loop + 50 consecutive invocations at Stage J; 200 ms `pg_sleep` window |
| ALS context silently absent past the first hook | §12.10 mechanism + the Stage H propagation int test |
| eventSeq misread as delivery-monotonic by 09 | §12.6's normative statement: per-aggregate version only, under the producer's row lock; gaps and out-of-order arrival are contractual |
| Grep test matching itself / eslint config | §12.5 scoping + fragment-assembled needles |
| Advisory-lock serialization across test workers | two-arg lock keyed on schema |
| Type-stripping in workspaces | `exports` → `.ts`, realpath escape verified Stage A; no `--preserve-symlinks` |
| `localstack:4.14` availability | Stage A pull-without-credentials gate |

## 5. What done means

Spec §10 as amended by §12.18, audited item-by-item at Stage J with named evidence. The
plan's own claim to check last: a downstream split imports the five primitives and registers
a route without editing any 01 package — proven by the DoD 12 fixture, not asserted.
