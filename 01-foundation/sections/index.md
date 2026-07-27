<!-- PROJECT_CONFIG
runtime: typescript-npm
test_command: npm test
END_PROJECT_CONFIG -->

<!-- SECTION_MANIFEST
section-01-scaffold
section-02-clock-core
section-03-config
section-04-bootstrap-dynamo
section-05-db-migrations
section-06-outbox
section-07-auth
section-08-http-api
section-09-idempotency
section-10-final-audit
END_MANIFEST -->

# Implementation Sections Index — Split 01 Foundation

Sections map 1:1 to claude-plan.md rev 2's Stages A–J. Source documents for every section:
`spec.md` (normative; **§12 outranks §1–§11**), `claude-plan.md` (build strategy),
`claude-plan-tdd.md` (tests first, per stage), `claude-spec.md` / `claude-research.md`
(amendments, version pins).

## Dependency Graph

| Section | Plan stage | Depends on | Blocks | Parallelizable |
|---|---|---|---|---|
| section-01-scaffold | A | — | all | — |
| section-02-clock-core | B | 01 | 03+ | — |
| section-03-config | C | 02 | 04, 05, 07 | — |
| section-04-bootstrap-dynamo | D | 03 | 06, 09 | with 05, 07 |
| section-05-db-migrations | E | 03 | 06, 08 | with 04, 07 |
| section-06-outbox | F | 04, 05 | 10 | with 07, 08 |
| section-07-auth | G | 03 | 08 | with 04, 05, 06 |
| section-08-http-api | H | 05, 07 | 09 | with 06 |
| section-09-idempotency | I | 04, 08 | 10 | — |
| section-10-final-audit | J | 01–09 | — | — |

## Execution Order

1. section-01-scaffold
2. section-02-clock-core
3. section-03-config
4. **Parallel group:** section-04-bootstrap-dynamo, section-05-db-migrations, section-07-auth
5. section-06-outbox (needs 04's bus + 05's db — the false-green trap is why 04 precedes it), section-08-http-api (needs 05 + 07) — these two may run in parallel
6. section-09-idempotency (needs 04's Dynamo helpers + 08's useTestServer)
7. section-10-final-audit

## Section Summaries

### section-01-scaffold
Root package.json (workspaces, engines ≥ 24.12, scripts incl. verify/test:m3), tsconfig.base
with the locked flag set, nine package skeletons, eslint.config.js (§6.6 rules + §12.5
overrides), vitest.config.ts (passWithNoTests, maxWorkers/pool budget), .gitattributes,
.env.example, infra/compose.yaml (§6.7 as amended: localstack 4.14 + kms). Gates: pull
4.14 without credentials; four healthchecks green; verify green on empty skeleton.

### section-02-clock-core
`@app/clock` (Clock, SystemClock, systemClock, TestClock — spec §12.1/R9) and `@app/core`:
AppError family + toErrorBody (§12.13 generic-5xx rule), Money (§4.1 + §12.15 semantics),
ids (incl. 'usr'/'hw'), canonicalJson/bodyHash (§12.12 edge rules), RequestContext on
AsyncLocalStorage, pino logger (§6.5 redact list, depth-2 limitation documented), metrics
module (§12.3). All unit tests; no stack.

### section-03-config
`@app/config`: initConfig (single process.env reader, §4.2 table, ≥32-char secret floor,
secretsmanager:// resolution, freeze+memoize), AWS client factories (the two
endpoint-expressions are the entire local/cloud difference), redis() (§12.1/R10, REDIS_URL),
resetConfig disposing all memoized clients (§12.14).

### section-04-bootstrap-dynamo
`infra/bootstrap.ts` (IdempotencyKeys + wallet-events bus, idempotent re-run) and
test-support's useTestDynamoTable. Deliberately before the outbox: LocalStack returns
FailedEntryCount: 0 against a nonexistent bus — publishing before the bus exists produces
silently-green tests. secret-refs int test lands here.

### section-05-db-migrations
`@app/db`: pool (timeouts as Pool options §12.17, per-pool OID-20 parser, pool.on('error')),
withTransaction (§6.1 + set_config amendment; TxRolledBack/TxInDoubt/SerializationFailure/
NestedTransactionError; nominal Tx), migration runner (§6.4 + §12.11 two-arg lock,
statement_timeout=0, search_path schema+public), migrations 0001–0003 (outbox_events, users,
roles/grants — §12.1). test-support: useTestSchema (lazy getters), truncateAll. TDD
sequencing: raw-schema fixture → migrate tests → useTestSchema → remaining db tests. The
in-doubt test uses the deferred-constraint-trigger + pg_sleep mechanism.

### section-06-outbox
`@app/outbox`: enqueueEvent (validates before INSERT), claim/publish/mark with eventSeq on
the wire (§12.6), chunk ≤ 10, poison semantics (attempts counts claims), outbox_lag as
sampled oldest-age (§12.3), publisher service with SIGTERM drain. test-support:
capturingPublisher, drainOutbox, waitFor. partial-batch is the one unit-mock exception;
reclaim suites run OUTBOX_CLAIM_TIMEOUT_MS=100 via resetConfig. tx-nominal compile fixture.

### section-07-auth
`@app/auth`: HS256 verify/sign (alg never read; sub grammar §12.16), SCOPES registry +
Scope union (§12.1/R12, nine seeded scopes), authPlugin (decorateRequest null, §12.8
typing), requireAuth, requireScopes. signToken is the system's only issuer (R8 delta).

### section-08-http-api
`@app/http`: buildServer factory (§12.9), requestContextPlugin (non-async onRequest +
enterWith — §12.10), correlation-id ingress validation, §5.1 error handler (+ §12.2
TxInDoubt disposition call, §12.13 generic message), /healthz (per-query 1 s timeout),
bodyLimit/PORT wiring. services/api thin main. test-support: useTestServer, authHeader,
idempotencyHeader. The ALS context-propagation int test lives here.

### section-09-idempotency
`@app/idempotency`: dynamoIdempotencyStore (conditional PutItem claim with ALL_OLD;
requestId-guarded complete/release; userId-namespaced pk), idempotent() preHandler (§5.2
incl. store-unavailable row), onSend completion (§12.2 release rule, §12.7 replay
content-type + oversize/non-string guards, already-recorded flag),
setIdempotencyDisposition. Gate: the M3 race test — one 200, one 409, one execution,
in-test ×50 + third-request replay.

### section-10-final-audit
The §6.6 grep test (fragment needles, §12.5 scope), the DoD 12 fixture test, npm run
test:m3 (50 consecutive invocations), then the full §10-as-amended DoD checklist from a
clean checkout, each item's evidence named in the final commit message.
