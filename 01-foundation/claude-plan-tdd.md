# TDD Plan — Split 01 Foundation (mirrors claude-plan.md rev 2, Stages A–J)

Framework: Vitest. *(int)* = runs against the live Compose stack, never mocks (one named
exception, Stage F). Write each stage's tests first, watch them fail, implement, `verify`
green, commit. Stubs below are what to test — the implementer writes the test code. Full
authoritative test inventory: spec §9 as amended by §12; this file sequences it per stage.

## Stage A — scaffold + Compose stack

No TDD claim (scaffold). Gates, not tests: `docker pull localstack/localstack:4.14`
succeeds without credentials; `infra:up` all four healthchecks green; `verify` passes with
`passWithNoTests: true`.

## Stage B — @app/clock + @app/core

`clock.test.ts`
- Test: TestClock starts at its seed, `advance(ms)` moves `now()`/`nowMs()` exactly, `set` jumps
- Test: systemClock.now() tracks real time (coarse, no sleeps — two calls are non-decreasing)

`money.test.ts`
- Test: fromCents rejects 1.5, NaN, Infinity, 2**53; parse rejects "100", null, {}
- Test: add/sub/mulInt throw MoneyError at MONEY_MAX ± 1 — no wrap, no saturation
- Test: percentOfBps(2500, 290) === 72; **negative amount truncates toward zero** (§12.15)
- Test: allocate(1000,[1,1,1]) === [334,333,333] (earliest-index tie-break)
- Test: allocate property — 1000 randomized weight vectors, parts always sum exactly to input
- Test: allocate rejects negative total, all-zero weights, float weights (MoneyError)
- Test: format(2500) === "$25.00"

`canonical-json.test.ts`
- Test: key order never changes the hash (property, 1000 shuffles)
- Test: undefined prop dropped; null kept; undefined in array → null (§12.12)
- Test: bodyHash(undefined) === bodyHash(null)
- Test: toJSON honored before sorting (Date → ISO string)
- Test: -0 normalizes to 0; BigInt/Map/Set/function throw; non-finite throws
- Test: non-BMP keys sort by UTF-16 code unit

`ids.test.ts`
- Test: newId/isId round-trip per prefix (incl. 'usr', 'hw'); 100k IDs unique

`context.test.ts`
- Test: context survives await, Promise.all, setTimeout
- Test: concurrent runWithContext calls do not leak into each other

`logger.test.ts`
- Test: every line carries correlationId/requestId; authorization + cardNumber redacted at depth 1
- Test (documenting): depth-2 nested pan is NOT redacted — single-level limitation (§12 notes)

`errors.test.ts`
- Test: toErrorBody — AppError <500 exposes its message; **any ≥500 gets the fixed generic
  message** and never the cause text (§12.13)

`metrics.test.ts`
- Test: counter/gauge register once per name, inc/set accumulate, emission line carries all series

## Stage C — @app/config

`env.test.ts`
- Test: missing DATABASE_URL throws at initConfig naming the variable
- Test: AUTH_JWT_SECRET < 32 chars rejected (§12.16)
- Test: getConfig() before initConfig() throws; documented defaults land
- Test: secretsmanager:// reference detected and routed; literal passes through (unit half)

`aws-clients.test.ts`
- Test: awsClientDefaults() with AWS_ENDPOINT_URL unset → endpoint undefined, credentials
  undefined; set → endpoint applied, static test/test creds; nothing else differs
- Test: s3() alone gets forcePathStyle when endpoint set; redis() ignores AWS_ENDPOINT_URL
- Test: resetConfig disposes memoized clients — a changed IDEMPOTENCY_TABLE/endpoint takes (§12.14)

## Stage D — bootstrap + useTestDynamoTable

`bootstrap.test.ts` *(int)*
- Test: creates IdempotencyKeys with TTL enabled on `ttl` and the wallet-events bus
- Test: second run is a no-op, throws nothing

`secret-refs.test.ts` *(int)*
- Test: secretsmanager:// resolves via the endpoint; literal passes through

## Stage E — @app/db + migrations 0001–0003

`migrate.test.ts` *(int)* — against a raw CREATE SCHEMA fixture (useTestSchema not built yet)
- Test: applies 0001–0003 in numeric order into a fresh schema; second run applies nothing
- Test: edited applied file → MigrationChecksumMismatch; failing migration leaves schema +
  schema_migrations untouched
- Test: users table + roles exist after migrate (0002/0003 landed)

`migrate-concurrent.test.ts` *(int)*
- Test: Promise.all([migrate(), migrate(), migrate()]) — each applied exactly once, no
  duplicate-object error, no 57014 (two-arg lock + statement_timeout=0, §12.11)

`with-transaction.test.ts` *(int)*
- Test: commits on return; rolls back on throw (row absent from a second pool)
- Test: AppError passes unwrapped; others arrive as TxRolledBack; pool idleCount recovers
- Test: statement_timeout cancels pg_sleep(10); wallet.correlation_id set_config readable
  inside the transaction, gone after

`serializable-retry.test.ts` *(int)*
- Test: two serializable callbacks on the same two rows via Promise.all — both return, at
  least one observed tx.attempt > 1, final state reflects both writes; no sleeps/sequencing

`retry-exhaustion.test.ts` *(int)*
- Test: forced 40001 every attempt → SerializationFailure after exactly txMaxRetries; pool drains

`in-doubt.test.ts` *(int)*
- Test: deferred constraint trigger pg_sleep(1) holds COMMIT; pg_terminate_backend from a
  second connection → TxInDoubt (not TxRolledBack), no retry attempted (§S17 mechanism)

`nesting.test.ts` *(int)*
- Test: nested withTransaction throws NestedTransactionError

`test-schema.test.ts` *(int)* — after useTestSchema is built on the passing runner
- Test: yields a migrated empty schema; parallel workers isolated; truncateAll empties all
  but schema_migrations; a committed row is visible from an independently opened pool
- Test: TestDb.pool getter throws before beforeAll has run (§S23)

## Stage F — @app/outbox + publisher

`enqueue.test.ts` *(int)*
- Test: row invisible to a second connection before commit; present after; **absent after rollback**
- Test: correlation_id from ambient context; >64-char correlation rejected by CHECK (§12.16)
- Test: bad type shape / non-object payload / long aggregate_id → ValidationError thrown
  BEFORE the INSERT (caller's transaction not aborted by a CHECK)
- Test: UPDATE of payload rejected by the immutability trigger

`publisher-tick.test.ts` *(int)*
- Test: claim → publish → mark marks exactly the claimed rows; eventSeq present in Detail
- Test: publish failure leaves published_at NULL + last_error; reclaimed after the (100 ms
  test-config) claim timeout; attempts >= maxAttempts leaves selection; sweep deletes only
  published-past-retention

`publisher-concurrent.test.ts` *(int)*
- Test: 200 events, Promise.all of three publisherTick() — no event_id claimed twice in a
  round; union of published IDs is all 200

`at-least-once.test.ts` *(int)*
- Test: publish-then-crash-before-mark redelivers a byte-identical event_id next tick

`partial-batch.test.ts` — **unit, stubbed EventPublisher (the one named mock exception)**
- Test: one failed entry in a PutEvents response → nine marked, failure stays unpublished
- Test: 25 events chunk into 10/10/5

`tx-nominal.type-test.ts`
- Test: tsc --noEmit fixture — enqueueEvent(pool, …) and enqueueEvent(client, …) fail to compile

## Stage G — @app/auth

`jwt.test.ts`
- Test: valid token → Principal; expired / wrong issuer / tampered payload / alg:none /
  RS256-shaped header over HMAC body → 401
- Test: sub failing ^[a-z]{2,3}_[0-9a-z]{16}$ → 401 (§12.16)

`scopes.test.ts`
- Test: SCOPES registry contains the nine seeded scopes; requireScopes rejects a missing
  scope with 403; Scope type rejects unregistered strings (compile fixture)

## Stage H — @app/http + services/api

`healthz.test.ts` *(int)* — isolated suite (closing the pool poisons siblings)
- Test: 200 with live pool; 503 once pool closed; 1 s per-query timeout honored

`envelope.test.ts` *(int)*
- Test: AppError → own status/code; Ajv failure → 400 invalid_request with path in details;
  unknown throw → 500 internal_error with generic message, real message only in logs
- Test: X-Correlation-Id echoed; invalid inbound correlation id replaced by minted (§12.16)

`context-propagation.test.ts` *(int)* — **the ALS wiring test (§12.10)**
- Test: currentContext() populated in handler, inside withTransaction's callback, and in
  onSend, for the same request

## Stage I — @app/idempotency

`m3-protocol.test.ts` *(int)*
- Test: missing header 400; different body 422 (and method/path/principal variants — same
  response body all four); processing 409 + Retry-After; completed replays stored status +
  byte-identical body + Idempotent-Replay: true + **Content-Type: application/json** (§12.7)
- Test: 300-char key → 400 idempotency_key_invalid

`m3-race.test.ts` *(int)* — THE test
- Test: two identical concurrent requests (same key) against a handler holding
  SELECT pg_sleep(0.2) in a serializable transaction — exactly one 200, one 409, handler
  body executed once (row-count assertion); in-test loop ×50; then a third request replays
  the stored 200 with Idempotent-Replay: true

`release-on-failure.test.ts` *(int)*
- Test: TxRolledBack releases the key — immediate same-key retry succeeds
- Test: TxInDoubt does NOT release — retry gets 409 (disposition path, §12.2)
- Test: deterministic 4xx (insufficient_funds-shaped) stored and replayed

`principal-scoping.test.ts` *(int)*
- Test: same key, two principals — both proceed; neither sees the other's response

`ttl.test.ts` *(int)*
- Test: stored ttl === createdAt + 172800 (attribute only — LocalStack sweep is 60-min)

`store-unavailable.test.ts` *(int)*
- Test: nonexistent table → 503 idempotency_store_unavailable, handler never runs

`prehandler-order.test.ts` *(int)*
- Test: request.principal populated before idempotent() runs (moved from Stage G)

## Stage J — final audit

Not TDD. Named checks: the §6.6 grep test (fragment-assembled needles, §12.5 scope);
`dod12-fixture.test.ts` *(int)* — imports Money/withTransaction/enqueueEvent/Principal/
idempotent(), registers a route via buildServer, edits no 01 package; `npm run test:m3` 50
consecutive green invocations; the clean-checkout DoD sequence end-to-end.
