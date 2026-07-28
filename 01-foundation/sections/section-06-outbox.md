# Section 06 — `@app/outbox` + `services/outbox-publisher` (Plan Stage F)

## Purpose

Build the transactional outbox: `enqueueEvent` (the **only** way any split ever produces a domain event), the claim/publish/mark repository, the EventBridge publisher loop, the `services/outbox-publisher` thin main, and the outbox-related test-support helpers (`capturingPublisher`, `drainOutbox`, `waitFor`). 01 publishes no domain events itself — this section builds the machinery every later split's events travel through.

Why the outbox exists, in one sentence: an event row inserted on the caller's transaction is invisible to every other connection until that transaction commits, and disappears if it rolls back — so there is no ordering of "write the ledger" and "publish the event" that can fail halfway.

Non-negotiables in force here:

- Events only via `enqueueEvent(tx, …)` inside `withTransaction`; consumers dedupe on `event_id`; delivery is **at-least-once**.
- TDD; integration tests run against the real Compose stack (Postgres + LocalStack). **Exactly one named mock exception exists in the entire split and it lives in this section:** the PutEvents partial-failure unit test (`partial-batch.test.ts`) — LocalStack cannot emulate per-entry PutEvents failures (it returns `FailedEntryCount: 0`) nor enforce the 10-entry limit.
- No build step; Node ≥ 24.12 runs `.ts` natively; relative imports carry `.ts`; `import type` for types-only imports; no enums/namespaces/param-properties (`erasableSyntaxOnly`); conditional spread instead of explicit `undefined` where `exactOptionalPropertyTypes` bites (AWS SDK option objects).
- No `process.env` outside `packages/config/src/env.ts` (lint- and grep-enforced; test files are exempt).

## Dependencies (must be complete first)

- **section-04-bootstrap-dynamo** — created the `wallet-events` EventBridge bus via `infra/bootstrap.ts` and `useTestDynamoTable`. This ordering is deliberate and load-bearing: **LocalStack returns `FailedEntryCount: 0` when publishing to a nonexistent bus**, so an outbox integration suite run before the bus exists goes silently green. Integration tests in this section assume `npm run infra:up && npm run infra:bootstrap` has run.
- **section-05-db-migrations** — provides `@app/db` (`withTransaction`, the nominal `Tx` type, `getPool`, `query`, `TxRolledBack` etc.), the applied migration `infra/migrations/0001_outbox_events.sql` (the `outbox_events` table below), and test-support's `useTestSchema` / `truncateAll` / `resetConfig`.

Transitively available (via 02/03): `@app/core` (`AppError`, `ValidationError`, `currentContext()` / `runWithContext`, `log`, the `metrics` module with `counter(name).inc(n?)` / `gauge(name).set(v)`), and `@app/config` (`getConfig().outbox`, the memoized `eventBridge()` client factory).

This section blocks section-10-final-audit (the DoD 12 fixture imports `enqueueEvent`).

## Background: the table this code drives

`outbox_events` was created by migration 0001 (section-05). The columns and constraints this section's code depends on:

```sql
CREATE TABLE outbox_events (
    event_id       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    seq            BIGINT      GENERATED ALWAYS AS IDENTITY,
    type           TEXT        NOT NULL,
    aggregate_id   TEXT        NOT NULL,
    payload        JSONB       NOT NULL,
    correlation_id TEXT        NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    claimed_at     TIMESTAMPTZ,
    claimed_by     TEXT,
    attempts       INTEGER     NOT NULL DEFAULT 0,
    last_error     TEXT,
    published_at   TIMESTAMPTZ,
    CONSTRAINT outbox_events_type_shape      CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
    CONSTRAINT outbox_events_aggregate_shape CHECK (length(aggregate_id) BETWEEN 1 AND 64),
    CONSTRAINT outbox_events_payload_object  CHECK (jsonb_typeof(payload) = 'object'),
    CONSTRAINT outbox_events_attempts_bounds CHECK (attempts >= 0),
    CONSTRAINT outbox_events_claim_coherent  CHECK ((claimed_at IS NULL) = (claimed_by IS NULL))
);
```

Plus: a unique index on `seq`; a partial index on `seq WHERE published_at IS NULL` (publisher scan proportional to backlog, not table); a partial index on `published_at WHERE published_at IS NOT NULL` (sweep); a `CHECK (length(correlation_id) <= 64)` on `correlation_id` (spec §12.16); and a `BEFORE UPDATE` immutability trigger that raises if `event_id`, `type`, `aggregate_id`, `payload`, or `created_at` change — the publisher rewrites claim/attempt/publish columns, nothing rewrites identity or content. The dedupe contract is `event_id`.

## Configuration used (already implemented in `@app/config`, section-03)

```
config.outbox: { busName, pollIntervalMs, batchSize, claimTimeoutMs, maxAttempts, retentionDays }
```

| Env var | Default |
|---|---|
| `EVENT_BUS_NAME` | `wallet-events` |
| `OUTBOX_POLL_INTERVAL_MS` | `200` |
| `OUTBOX_BATCH_SIZE` | `100` |
| `OUTBOX_CLAIM_TIMEOUT_MS` | `30000` |
| `OUTBOX_MAX_ATTEMPTS` | `10` |
| `OUTBOX_RETENTION_DAYS` | `7` |

---

## Tests FIRST

Write these failing tests, watch them fail, then implement. *(int)* = against the live Compose stack; the stack must be up and bootstrapped. Integration suites use `useTestSchema()` (schema-per-suite, real commits — never rollback isolation). Place files per the unit/integration project split configured in `vitest.config.ts` (section-01); suggested home is `packages/outbox/test/`.

**Test-mechanics notes (pinned by spec §12.14 and the plan):**

- Reclaim / at-least-once suites need a short claim timeout: run them with `OUTBOX_CLAIM_TIMEOUT_MS=100` applied via test-support's `resetConfig(env)`. `resetConfig` (built in section-05/03) disposes **all** memoized config and AWS clients — if it didn't, the changed timeout would silently not take.
- `setPublisher()` is the designed seam for driving the publisher path in tests (capturing publishers, throw-before-mark publishers). This is **not** the mock exception — the one named mock exception is the stubbed `PutEvents` *response* in `partial-batch.test.ts`. Integration tests otherwise assert end-to-end behavior against the real stack.
- Enqueue inside tests must run under `runWithContext(...)` from `@app/core` so `correlation_id` has an ambient value.

### `enqueue.test.ts` *(int)*

- Test: a row enqueued inside an open transaction is invisible to a second connection before commit; present after commit; **absent after rollback** — the test that proves an event can never outlive a failed ledger write.
- Test: `correlation_id` is populated from the ambient `RequestContext`; a >64-char ambient correlation id is rejected by the DB CHECK (§12.16).
- Test: bad `type` shape / non-object payload (array, string, `null`) / aggregate_id longer than 64 chars each throw `ValidationError` **before** the INSERT — assert the caller's transaction is *not* aborted (it can still commit other work afterwards).
- Test: an `UPDATE` of `payload` on an existing row is rejected by the immutability trigger.

### `publisher-tick.test.ts` *(int)*

- Test: claim → publish → mark marks exactly the claimed rows (`published_at` set, `last_error` cleared); `eventSeq` is present on the published event / EventBridge `Detail` (assert via `capturingPublisher` through the `setPublisher` seam).
- Test: a publish failure leaves `published_at IS NULL` with `last_error` recorded; the row is reclaimed after the claim timeout (run with `OUTBOX_CLAIM_TIMEOUT_MS=100` via `resetConfig`); a row with `attempts >= maxAttempts` drops out of selection; the sweep deletes only published rows past retention.

### `publisher-concurrent.test.ts` *(int)*

- Test: 200 enqueued events, `Promise.all` of **three concurrent `publisherTick()`** calls — no `event_id` claimed by two ticks in the same round, and the union of published IDs is the full 200 (`FOR UPDATE SKIP LOCKED` is what's under test).

### `at-least-once.test.ts` *(int)*

- Test: a publisher that publishes then crashes **before mark** (throw-before-mark publisher via `setPublisher`) redelivers a **byte-identical `event_id`** on the next tick after the (100 ms test-config) claim timeout expires.

### `partial-batch.test.ts` — **unit, stubbed `EventPublisher` (the one named mock exception)**

- Test: a `PutEvents` response with one failed entry (per-entry `ErrorCode`, no `EventId`) → the nine successes are marked, the failure stays unpublished with `last_error`.
- Test: 25 events chunk into batches of 10 / 10 / 5 (EventBridge's `PutEvents` limit).

### `tx-nominal.type-test.ts` — compile fixture

- Test: a `tsc --noEmit` fixture asserting `enqueueEvent(getPool(), …)` and `enqueueEvent(await pool.connect(), …)` **fail to compile** (e.g., `@ts-expect-error` on each line — `tsc --noEmit`, which `npm run typecheck` / `verify` runs, then fails if either ever *starts* compiling). The compiler is the enforcement mechanism for "events only via `enqueueEvent(tx, …)`", so the test must be a compile test. This fixture lands here (not in the db stage) because `enqueueEvent` only now exists.

---

## Implementation

### 1. Public interface — `packages/outbox/src/index.ts`

Signatures are exact (spec §4.6 as amended by §12.6, which adds `eventSeq`):

```ts
export interface DomainEvent {
  readonly eventId: string; readonly type: string; readonly aggregateId: string;
  readonly payload: unknown; readonly correlationId: string; readonly occurredAt: string;
  readonly eventSeq: number;                                  // §12.6 amendment
}

export function enqueueEvent(
  tx: Tx, e: { type: string; aggregateId: string; payload: unknown }): Promise<void>;

export interface EventPublisher { publish(events: readonly DomainEvent[]): Promise<readonly string[]> }
export function eventBridgePublisher(): EventPublisher;     // returns eventIds actually accepted
export function setPublisher(p: EventPublisher): void;      // @app/test-support only
export function runPublisher(opts?: { readonly signal?: AbortSignal }): Promise<void>;
export function publisherTick(): Promise<{ claimed: number; published: number; failed: number }>;
```

Package rules (established section-01): `"type": "module"`, `"exports"` → `./src/index.ts`, relative imports carry `.ts`, no tsconfig `paths`. `@app/outbox` depends on `@app/core`, `@app/config`, `@app/db`.

### 2. `enqueueEvent`

One insert on the caller's `tx`:

```sql
INSERT INTO outbox_events (type, aggregate_id, payload, correlation_id) VALUES ($1,$2,$3::jsonb,$4);
```

- **Validate before the INSERT** (this is the reason for the S23 review item): check `type` against the shape `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`, `aggregate_id` length 1–64, and payload is a plain object — throwing `ValidationError` (from `@app/core`) for violations. Rationale: letting a CHECK constraint fire would abort the caller's ledger transaction and surface as an opaque `TxRolledBack`; validating first surfaces a clear 400-class error and leaves the caller's transaction alive.
- `correlationId` is read from the ambient context (`currentContext()` from `@app/core`), never from the caller's arguments. The column is `NOT NULL`; a missing ambient context is a programming error — throw `ValidationError` before the INSERT (no required test covers the absent-context path, but the validate-first rule applies). An over-64-char ambient value is left to the DB CHECK (that's what the test asserts).
- **Returns `void` deliberately:** the caller never learns the `event_id`, because nothing inside a transaction may branch on it.
- The `Tx` parameter is the nominal brand from `@app/db` — `@app/db` exports the type but no constructor, which is what makes `enqueueEvent(pool, …)` a compile error.

Type names are `<aggregate>.<past-tense-verb>` (e.g., `transfer.completed`), DB-enforced; the vocabulary belongs to producers.

### 3. Claim / publish / mark / sweep (the repository + `publisherTick`)

The loop runs one tick every `pollIntervalMs` (200 ms). Per tick:

**1 — claim**, in its own committed transaction so the claim survives a crash:

```sql
UPDATE outbox_events SET claimed_at = now(), claimed_by = $1, attempts = attempts + 1
WHERE event_id IN (
    SELECT event_id FROM outbox_events
    WHERE published_at IS NULL
      AND attempts < $2
      AND (claimed_at IS NULL OR claimed_at < now() - ($3 || ' milliseconds')::interval)
    ORDER BY seq
    FOR UPDATE SKIP LOCKED
    LIMIT $4)
RETURNING event_id, seq, type, aggregate_id, payload, correlation_id, created_at;
```

Parameters: `$1` = a per-process claimer identifier (e.g., hostname + pid, generated once), `$2` = `maxAttempts`, `$3` = `claimTimeoutMs`, `$4` = `batchSize`. **`seq` must be in the `RETURNING`** (§12.6) — it becomes `DomainEvent.eventSeq`. `FOR UPDATE SKIP LOCKED` makes N publishers safe without coordination; the claim timeout makes a crashed publisher's rows re-eligible without a reaper.

**2 — publish**, outside any transaction, chunked to EventBridge's **10-entry** `PutEvents` limit: `Source = 'wallet'`, `DetailType = event.type`, `EventBusName = config.outbox.busName`, `Detail = { eventId, type, aggregateId, payload, correlationId, occurredAt, eventSeq }`. `occurredAt` is the ISO string of `created_at`. `PutEvents` reports per-entry failures: **only entries whose response element carries an `EventId` count as published**; the rest keep `published_at IS NULL`, record their `last_error`, and return after the claim timeout. One rejected entry delays one event, never its batch siblings.

**3 — mark:** `UPDATE outbox_events SET published_at = now(), last_error = NULL WHERE event_id = ANY($1)` — only the IDs that got an `EventId` back.

**4 — sweep**, every 300 ticks: delete up to 1000 rows with `published_at < now() - retentionDays`.

Semantics table (normative):

| Property | Value |
|---|---|
| Delivery | **at-least-once.** Publish then mark; a crash between them republishes. |
| Consumer contract | dedupe on `event_id`, stable across every redelivery. |
| Ordering | claimed and published in `seq` order; **delivery order is not guaranteed**; consumers must be order-insensitive. |
| Poison events | `attempts >= maxAttempts` (10) drops out of the claim predicate and increments `outbox_poison_total`; it never blocks the queue behind it. **`attempts` counts claims, not publish failures** — a crash-looping publisher burns attempts without a single PutEvents. This is named and accepted. |
| Backpressure | `outbox_lag` — the single signal that events are stuck. |
| Shutdown | SIGTERM aborts the signal; the in-flight batch finishes claim→publish→mark; then exit. |

**`eventSeq` semantics, normative for every consumer (§12.6):** insertion-ordered with gaps; **NOT monotonic in delivery order** (a long transaction's rows publish after later-committed rows). Valid as a **per-aggregate** version only because the producing transaction holds the aggregate's row lock across `enqueueEvent`; a producer that doesn't hold the lock cannot claim per-aggregate ordering. `created_at` is transaction start (`now()` = `transaction_timestamp()`), not commit time. Document this in the package (doc comment on `eventSeq`) — a downstream split misreading it as delivery-monotonic is a named risk.

### 4. Metrics (via `@app/core`'s `metrics` module, §12.3)

- `outbox_poison_total` — counter, incremented when an event reaches `attempts >= maxAttempts`.
- `outbox_lag` — gauge: **age in ms of the oldest unpublished event** (`min(created_at) WHERE published_at IS NULL`), sampled every **10th** publisher tick — not a per-tick `count(*)`.

No prom-client, no `/metrics` route — the metrics module already emits one structured log line every 30 s.

### 5. `eventBridgePublisher`, `setPublisher`, `runPublisher`

- `eventBridgePublisher()`: wraps `eventBridge()` from `@app/config` (which already carries the `AWS_ENDPOINT_URL`-only local/cloud switch — do not touch endpoints here). Chunks ≤ 10, returns the eventIds actually accepted.
- `setPublisher(p)`: module-level seam replacing the active publisher; designated for `@app/test-support` use only (the lint fence on test-support enforces where the *helpers* are importable; a doc comment marks the intent here).
- `publisherTick()`: one claim→publish→mark round; returns `{ claimed, published, failed }`.
- `runPublisher(opts?)`: the loop — tick, sleep `pollIntervalMs`, repeat; every 10th tick sample `outbox_lag`; every 300th tick sweep; on `opts.signal` abort, finish the in-flight batch (claim→publish→mark completes), then resolve.

### 6. `services/outbox-publisher` — thin main

`services/outbox-publisher/src/main.ts`: `await initConfig()` → wire SIGTERM to an `AbortController` → `await runPublisher({ signal })`. Nothing else — no logic lives in services. Launched with `--env-file=.env` (script conventions from section-01).

### 7. Test-support additions — `packages/test-support/src/`

Add and export (signatures exact, spec §4.7):

```ts
export function capturingPublisher(): { publisher: EventPublisher; events: DomainEvent[]; clear(): void };
export function drainOutbox(): Promise<number>;     // publisherTick() until the backlog is empty
export function waitFor(pred: () => boolean | Promise<boolean>,
                        opts?: { timeoutMs?: number; intervalMs?: number }): Promise<void>;
```

`capturingPublisher` records every published `DomainEvent` and succeeds all of them (returns all eventIds). Test-support remains dev-only and lint-fenced: importable only from `*.test.ts` and `infra/`; nothing under `services/**` or `packages/*/src/**` may import it.

---

## Files to create

| Path | Content |
|---|---|
| `packages/outbox/src/index.ts` | public surface above (internal split into e.g. `enqueue.ts`, `repo.ts`, `publisher.ts` is the implementer's choice; the export surface is not) |
| `packages/outbox/test/enqueue.test.ts` | *(int)* |
| `packages/outbox/test/publisher-tick.test.ts` | *(int)* |
| `packages/outbox/test/publisher-concurrent.test.ts` | *(int)* |
| `packages/outbox/test/at-least-once.test.ts` | *(int)* |
| `packages/outbox/test/partial-batch.test.ts` | unit — the named mock exception + chunking test |
| `packages/outbox/test/tx-nominal.type-test.ts` | compile fixture (checked by `tsc --noEmit`) |
| `services/outbox-publisher/src/main.ts` | thin main |
| `packages/test-support/src/…` (+ index export) | `capturingPublisher`, `drainOutbox`, `waitFor` |

Modify: `packages/outbox/package.json` / `packages/test-support/package.json` workspace deps if the skeletons (section-01) don't already declare them (`@app/outbox` → core/config/db; test-support gains its outbox import — dev-only usage).

## Reminders / cross-cutting

- Nothing non-database awaits inside `withTransaction`'s callback — `enqueueEvent` is a single DB insert and stays that way.
- Spec signatures byte-for-byte; §12 amendments outrank §1–§11.
- Integration isolation is schema-per-suite via `useTestSchema` with real commits; connection budget: workers × test `DB_POOL_MAX` + publisher < 200 (`max_connections=200` on the Compose Postgres).
- Never assert LocalStack-side delivery for chunking/partial-failure behavior — LocalStack fakes both; that's what the unit tests are for.

## AS BUILT (post-implementation)

`npm run verify` green: **320 tests** repo-wide, no unhandled errors. The service was started
for real and sent SIGTERM: it drained and exited 0.

### Files

```
packages/outbox/src/{types,enqueue,publisher,repo,index}.ts
packages/outbox/test/{enqueue,publisher-tick,publisher-concurrent,at-least-once,
                      run-publisher,tick-semantics}.int.test.ts
packages/outbox/test/partial-batch.test.ts        the one named mock exception
packages/outbox/test/tx-nominal.type-test.ts      compile fixture
packages/test-support/src/outbox.ts               capturingPublisher, drainOutbox, waitFor
services/outbox-publisher/src/main.ts
```

Root script added: `start:outbox-publisher`. Without it the service could not be run at all —
`initConfig()` reads `process.env` and there was no `--env-file=.env` launch path.

### Validate-first had four holes, and each one did exactly what it exists to prevent

`isPlainObject` guarded the JS shape, but the database validates the **serialization**. Run
against the real stack, all four produced an opaque `TxRolledBack` (500) instead of a 400:

| Payload | Why it got through JS, why the DB rejected it |
|---|---|
| `{ toJSON: () => 5 }` | a plain object that serializes to `5` → trips `jsonb_typeof = 'object'` |
| `{ n: 'a\0b' }` | jsonb: *unsupported Unicode escape sequence* |
| `{ n: '\uD800' }` | jsonb: *Unicode low surrogate must follow a high surrogate* |
| `{ n: 1n }` | `JSON.stringify` throws a bare `TypeError`, not an `AppError` → wrapped as 500 |

Validation now runs on the serialized string, `JSON.stringify` is wrapped, and a 240 KB bound
was added — an oversized payload would otherwise commit, be rejected ten times, and vanish as
poison.

### Correctness fixes found by review

Detail in `01-foundation/implementation/code_review/section-06-{review,interview}.md`.

- **`sleep` leaked one AbortSignal listener per tick, forever.** `addEventListener('abort',
  …, { once: true })` is removed only when abort *fires*. Measured: 16 listeners in 400 ms at
  a 20 ms interval — ~432k/day at the real 200 ms poll, on the single long-lived signal in
  the only daemon here. Now `node:timers/promises`.
- **`outbox_lag` was permanently poisoned by poison events.** Poison rows are never published
  and never swept, so the first one pinned `min(created_at)` forever. Measured before the
  fix: one aged poison row reported a lag of 3,600,001 ms with a fresh live row present. The
  lag query now filters `attempts < maxAttempts`.
- **The mark UPDATE trusted the publisher's return value verbatim** — an id outside the batch
  would stamp `published_at` on an event that was never published. `accepted` is now
  intersected with the claimed set, and both post-publish UPDATEs are scoped to
  `claimed_by = $claimer AND published_at IS NULL` so a slow publish cannot clobber a
  reclaim.
- **`outbox_poison_total` never fired for the plan's own primary poison scenario** (a
  crash-looping publisher that dies after the claim commits, before any publish), because it
  was derived from in-process state. It is now a database-derived gauge sampled with the lag,
  and both series register eagerly so a dashboard can distinguish "zero" from "not running".
- A throw mid-chunk discarded every earlier chunk's accepted ids — safe under at-least-once,
  but it redelivered up to 90 already-published events and burned an attempt on each.
- `setPublisher` had no lint fence while its exact analogue `setPoolOverride` did.
- `drainOutbox` was unbounded and would hang a suite rather than fail it.

### The SKIP LOCKED test that actually discriminates

`publisher-concurrent` proves the safety property (no double-claim, full coverage) but
**cannot** distinguish `SKIP LOCKED` from a plain `FOR UPDATE` — without it the ticks simply
serialize on the row locks and still produce disjoint sets. The comment was corrected to say
so, and `tick-semantics.int.test.ts` adds the test that does discriminate: hold an explicit
`FOR UPDATE` on the first rows from a second connection, then assert the tick promptly claims
the rows *behind* them. Mutation-checked — without `SKIP LOCKED` it fails with
`canceling statement due to statement timeout`.

Five behaviours are mutation-checked: the listener leak, the lag poison filter, `SKIP
LOCKED`, the accepted-set intersection, and the `Tx` nominal brand.

### Deviations / accepted

| Decision | Rationale |
|---|---|
| Rejected entries record a **generic** `last_error`; the per-entry `ErrorCode`/`ErrorMessage` goes to the log with its `eventId`. | The plan asks for per-entry reasons on the row *and* pins `EventPublisher.publish(): Promise<readonly string[]>`, which cannot carry them. The pinned signature wins — twelve later splits were specced against it. Widening the interface is the fix if a split needs it on the row. |
| Poison rows are never deleted and accumulate in the `published_at IS NULL` partial index. | Deleting undelivered events is not this section's call. The acute problem — a permanently degraded lag signal — is fixed; an admin requeue/purge path belongs with split 13. |
| The client `error` listener is detached only on the **healthy** release path. | Detaching on the destroy path reopened the unhandled-`'error'` window the listener exists to close (vitest surfaced it). On the destroy path the client is discarded, so a retained listener costs nothing. |

### Contracts for later sections

- `enqueueEvent(tx, …)` is the only way to produce an event, and the compiler enforces it.
- Payloads must serialize to a JSON object under 240 KB with no NUL bytes or unpaired
  surrogates; violations are a clean `ValidationError`, never a rolled-back ledger write.
- `eventSeq` is insertion-ordered **with gaps and NOT monotonic in delivery order**; it is a
  per-aggregate version only when the producer holds the aggregate's row lock.
- `outbox_lag` and `outbox_poison_total` are gauges sampled every 10th tick from the database.

## Gate (definition of done for this section)

All six test files green under `npm run verify` (typecheck, lint, test — the compile fixture gates via typecheck): `enqueue.test.ts`, `publisher-tick.test.ts`, `publisher-concurrent.test.ts`, `at-least-once.test.ts` (reclaim suites under `OUTBOX_CLAIM_TIMEOUT_MS=100` via `resetConfig`), `partial-batch.test.ts` + chunking, `tx-nominal.type-test.ts`. One commit for the stage, stage letter (F) in the message.