# Section 05 — `@app/db`: pool, `withTransaction`, migration runner, migrations 0001–0003, schema test-support

Maps to claude-plan.md rev 2 **Stage E**. One commit at the end, stage letter "E" in the message, `npm run verify` green first.

## Objective

Build the database layer every later split writes money through: a configured `pg` Pool, the `withTransaction` retry/rollback/in-doubt machinery, the forward-only checksummed migration runner, the first three migrations (`outbox_events`, `users`, roles/grants), and the schema-per-suite test-support helpers (`useTestSchema`, `truncateAll`).

This section moves no money. It owns the mechanisms that make downstream rules enforceable: the nominal `Tx` brand is how "events only via `enqueueEvent(tx, …)` inside `withTransaction`" becomes a compile error instead of a review comment, and the `TxRolledBack` / `TxInDoubt` distinction is what the idempotency middleware (section 09) and splits 02/05 branch on.

## Position in the build

- **Depends on:** section-01 (scaffold: workspaces, tsconfig, eslint, vitest projects, `.gitattributes` with `*.sql text eol=lf`, Compose stack with `postgres:16-alpine`), section-02 (`@app/core`: `AppError`, `RequestContext`/`currentContext()` on AsyncLocalStorage), section-03 (`@app/config`: `initConfig`/`getConfig` with the `db.*` block, and `resetConfig` in test-support).
- **Blocks:** section-06 (outbox needs the db + migrations 0001), section-08 (http needs the pool for `/healthz` and the ALS test).
- **Parallelizable with:** section-04 (bootstrap/Dynamo) and section-07 (auth).
- **Explicit boundary:** the `tx-nominal.type-test.ts` compile fixture (asserting `enqueueEvent(pool, …)` fails to compile) lands in **section-06**, where `enqueueEvent` exists — not here. `capturingPublisher`, `drainOutbox`, `waitFor`, `useTestDynamoTable`, `useTestServer` are other sections' test-support work; this section adds only `useTestSchema` and `truncateAll`.

## Background an implementer must know

- **Precedence:** `spec.md` is normative and its §12 amendment appendix outranks §1–§11. Everything below already has the amendments folded in; where a table row and an amendment note conflict, the amendment note wins.
- **Runtime:** Node ≥ 24.12 runs `.ts` natively; no build step; `tsc --noEmit` is the type gate. Relative imports carry `.ts`. `erasableSyntaxOnly` is on: no enums, no namespaces, no parameter properties; `import type` for anything types-only. `exactOptionalPropertyTypes` is on: use conditional spread, never explicit `undefined`, when building option objects.
- **Pins:** `pg` `^8.22.0` (the Pool-options timeout mechanism below requires ≥ 8.20), `postgres:16-alpine` in Compose, Vitest `^3`.
- **Testing doctrine:** TDD — failing tests first. Every test in this section is *(int)*: it runs against the live Compose Postgres, never a mock. No rollback-based test isolation, ever — isolation comes from a schema per suite, cleanup from `TRUNCATE`, and tests commit for real (02's concurrency tests are meaningless otherwise). Place these files so they match the **integration** project globs section-01 defined in `vitest.config.ts`.
- **Connection budget:** Vitest `maxWorkers` and the test-profile `DB_POOL_MAX` were pinned in section-01 so that workers × pool + publisher stays under Postgres `max_connections=200`. Don't raise pool sizes in tests.
- **Config available from section-03** (`getConfig().db`): `poolMax` (default 20), `idleTimeoutMs`, `statementTimeoutMs` (5000), `idleInTxTimeoutMs` (10000), `txMaxRetries` (5), `txRetryBaseMs` (20), `txRetryCapMs` (500); plus `databaseUrl`.

## Files to create or modify

```
packages/db/src/index.ts              # public surface (re-exports below)
packages/db/src/pool.ts               # getPool, closePool, query, OID-20 parser
packages/db/src/with-transaction.ts   # withTransaction, Tx brand, tx-depth ALS
packages/db/src/errors.ts             # TxRolledBack, TxInDoubt, SerializationFailure,
                                      #   NestedTransactionError, MigrationChecksumMismatch,
                                      #   PgErrorCode, isSerializationFailure
packages/db/src/migrate.ts            # migration runner
packages/db/test/migrate.test.ts
packages/db/test/migrate-concurrent.test.ts
packages/db/test/with-transaction.test.ts
packages/db/test/serializable-retry.test.ts
packages/db/test/retry-exhaustion.test.ts
packages/db/test/in-doubt.test.ts
packages/db/test/nesting.test.ts
infra/migrations/0001_outbox_events.sql
infra/migrations/0002_users.sql
infra/migrations/0003_roles_grants.sql
infra/migrate.ts                      # entry the root `db:migrate` script invokes
packages/test-support/src/use-test-schema.ts   # useTestSchema, truncateAll (added to test-support's index)
packages/test-support/test/test-schema.test.ts
```

Module layout inside `packages/db/src/` is discretionary; the exported surface is not. Wire the root `db:migrate` script (stubbed by section-01) to `infra/migrate.ts`: `initConfig()` → `migrate()` against the default schema, non-zero exit on failure, launched with `--env-file=.env`.

## Internal TDD sequencing — the chicken-and-egg, resolved

`useTestSchema` needs a working `migrate()`; `migrate()`'s tests can't use `useTestSchema`. The mandated order:

1. **Migrate tests against a raw fixture.** `migrate.test.ts` and `migrate-concurrent.test.ts` create their own throwaway schema with plain `CREATE SCHEMA` in `beforeAll` (and `DROP SCHEMA … CASCADE` in `afterAll`), then call `migrate({ schema })` into it. No test-support helper involved.
2. **Implement the runner and migrations** until those pass.
3. **Build `useTestSchema` on the passing runner.** `test-schema.test.ts` proves it.
4. **Remaining db tests** (`with-transaction`, `serializable-retry`, `retry-exhaustion`, `in-doubt`, `nesting`) use `useTestSchema`.

Within each step: write the failing tests first.

## Tests (write these first)

Stubs describe what to test; you write the test code. All *(int)*.

`packages/db/test/migrate.test.ts` — against the raw `CREATE SCHEMA` fixture:
- Test: applies 0001–0003 in numeric order into a fresh schema; returns them in `applied`; a second run applies nothing (`{ applied: [], skipped: [three stems] }`)
- Test: an edited already-applied file → `MigrationChecksumMismatch`; a deliberately failing migration file leaves both the schema and `schema_migrations` untouched (per-file transaction atomicity)
- Test: after migrate, `users` table exists and the 0003 roles exist (proves 0002/0003 landed)

`packages/db/test/migrate-concurrent.test.ts`:
- Test: `Promise.all([migrate(), migrate(), migrate()])` against one empty schema — every migration applied exactly once, no `duplicate_object` error escapes, no `57014` (this is what the two-arg advisory lock + `statement_timeout = 0` exist for)

`packages/db/test/with-transaction.test.ts`:
- Test: commits on return (row visible from a second, independently opened pool); rolls back on throw (row absent from that second pool)
- Test: an `AppError` thrown by the callback passes through unwrapped; a plain `Error` arrives as `TxRolledBack`; `pool.idleCount` recovers on both paths (no leaked connections)
- Test: `statement_timeout` cancels `SELECT pg_sleep(10)` (SQLSTATE `57014` surfaces as `TxRolledBack`)
- Test: `current_setting('wallet.correlation_id', true)` inside the callback returns the ambient context's correlation id; after the transaction, on a fresh connection, it is unset (the `set_config(…, true)` values are transaction-local)

`packages/db/test/serializable-retry.test.ts`:
- Test: two `withTransaction(fn, { isolation: 'serializable' })` callbacks launched with `Promise.all`, reading-then-writing the same two rows in opposite orders — both return, at least one observed `tx.attempt > 1`, final state reflects both writes. No sleeps, no sequencing between the calls.

`packages/db/test/retry-exhaustion.test.ts`:
- Test: a callback whose SQL forces `40001` on every attempt (e.g. `DO $$ BEGIN RAISE EXCEPTION 'forced' USING ERRCODE = '40001'; END $$;` — a real database error, no mock) → `SerializationFailure` after exactly `txMaxRetries` attempts; pool drains back to idle

`packages/db/test/in-doubt.test.ts` — the deterministic §S17 mechanism, no fault injection:
- Test: the suite creates (in its test schema) a table with a `DEFERRABLE INITIALLY DEFERRED` `CONSTRAINT TRIGGER` whose plpgsql function calls `pg_sleep(1)`. A `withTransaction` callback inserts a row and returns; the deferred trigger fires **during COMMIT**, so the backend is provably inside COMMIT for a full second. From a second connection, locate the backend (`pg_stat_activity`) and `pg_terminate_backend` it. Assert the result is `TxInDoubt` — not `TxRolledBack` — and that no retry was attempted (the callback ran exactly once).

`packages/db/test/nesting.test.ts`:
- Test: `withTransaction` inside a `withTransaction` callback throws `NestedTransactionError`

`packages/test-support/test/test-schema.test.ts` — only after `useTestSchema` is built:
- Test: yields a migrated, empty schema; parallel workers do not see each other's rows; `truncateAll()` empties every table but preserves `schema_migrations`; **a row committed inside the suite is visible from an independently opened pool** (the assertion proving tests are not running inside a rolled-back outer transaction)
- Test: the `TestDb.pool` getter throws if accessed before `beforeAll` has run (lazy-getter contract, §S23)

## Public interface (byte-for-byte — twelve later splits were specced against this)

```ts
declare const TxBrand: unique symbol;

export interface Tx {
  readonly [TxBrand]: true;          // nominal: only withTransaction constructs one
  readonly attempt: number;          // 1-based; fn may run more than once
  query<R extends QueryResultRow = QueryResultRow>(
    text: string, params?: readonly unknown[]): Promise<QueryResult<R>>;
}
export interface TxOptions { readonly isolation?: 'serializable' }

export function withTransaction<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T>;
export function query<R extends QueryResultRow = QueryResultRow>(
  text: string, params?: readonly unknown[]): Promise<QueryResult<R>>;   // autocommit, read paths
export function getPool(): Pool;
export function closePool(): Promise<void>;

export class TxRolledBack           extends AppError {}  // 500 — nothing committed, guaranteed
export class TxInDoubt              extends AppError {}  // 500 — commit outcome unknown
export class SerializationFailure   extends AppError {}  // 503 write_conflict — retries exhausted
export class NestedTransactionError extends AppError {}  // 500 — see withTransaction

export function isSerializationFailure(e: unknown): boolean;   // 40001 or 40P01
export const PgErrorCode: {
  readonly SerializationFailure: '40001'; readonly DeadlockDetected: '40P01';
  readonly UniqueViolation: '23505';      readonly ForeignKeyViolation: '23503';
  readonly CheckViolation: '23514';       readonly NotNullViolation: '23502';
  readonly AdminShutdown: '57P01';        readonly QueryCanceled: '57014';
};

export interface MigrationResult { readonly applied: readonly string[]; readonly skipped: readonly string[] }
export function migrate(opts?: { readonly dir?: string; readonly schema?: string }): Promise<MigrationResult>;
```

Also export `MigrationChecksumMismatch` (an `AppError` subclass) so tests can assert on it. `Tx` is nominal: the type is exported, the brand symbol and any constructor are not — so `enqueueEvent(pool, …)` and `enqueueEvent(client, …)` will not typecheck (section-06 proves this with a compile fixture). Any `AppError` message is client-visible by definition — **never construct one from a driver error string**; pg constraint names and error text go to logs only, carried on `cause`.

Test-support additions (signatures fixed by the spec):

```ts
export interface TestDb { readonly schema: string; readonly pool: Pool; truncateAll(): Promise<void> }
export function useTestSchema(): TestDb;   // describe-scope; wires beforeAll/afterEach/afterAll
```

## Implementation details

### 1. Pool (`packages/db/src/pool.ts`)

- Lazily construct one process Pool from `getConfig()`: `connectionString: databaseUrl`, `max: db.poolMax`, `idleTimeoutMillis: db.idleTimeoutMs`.
- `statement_timeout` and `idle_in_transaction_session_timeout` are **first-class Pool config options** (pg ≥ 8.20). Do NOT use a `connect`-event `SET` — the spec's §6.1 table says that, and it is superseded by amendment §12.17.
- **Per-pool OID-20 (BIGINT) type parser** via the Pool's `types` config option — never `pg.types.setTypeParser` globally (a global mutates the shared module instance for every consumer in the monorepo). The parser asserts `Number.isSafeInteger` and returns `number`; a non-safe value throws rather than silently losing precision (money is integer cents — this is non-negotiable 1's enforcement at the driver boundary). NUMERIC (OID 1700) stays a string.
- `pool.on('error', …)` is **mandatory** — an idle-client error with no listener crashes the process. Log it.
- `query(text, params)` is autocommit against the pool, for read paths. `closePool()` ends the pool and clears the memo so `getPool()` can lazily rebuild from current config (this is also the seam `useTestSchema` and `resetConfig` rely on).

### 2. `withTransaction` (`packages/db/src/with-transaction.ts`)

Normative pseudocode (spec §6.1, amendments folded in):

```
withTransaction(fn, opts):
  if txDepth() > 0: throw NestedTransactionError
  for attempt in 1 .. config.db.txMaxRetries:
      client = await pool.connect()                  # a FRESH connection each attempt
      try:
          await client.query(opts?.isolation === 'serializable'
                             ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN')
          await client.query(`SELECT set_config('wallet.correlation_id',$1,true),
                                     set_config('wallet.request_id',$2,true),
                                     set_config('wallet.principal_id',$3,true)`, ctx…)
                                               # SET LOCAL context for 13's audit triggers;
                                               # dies with the transaction, costs one round trip
          result = await runWithTxDepth(1, () => fn(brandedTx(client, attempt)))
          committing = true
          await client.query('COMMIT')
          return result
      catch e:
          if committing and isConnectionError(e):
              throw new TxInDoubt(cause: e)          # no rollback, no retry
          try { await client.query('ROLLBACK') } catch { rollbackFailed = true }
          if isSerializationFailure(e) and attempt < maxRetries:
              await sleep(random(0, min(base * 2^(attempt-1), cap)));  continue
          if isSerializationFailure(e): throw new SerializationFailure(attempts: maxRetries)
          throw e instanceof AppError ? e : new TxRolledBack(cause: e)
```

Binding refinements and properties:

- **Release discipline (research-corrected):** after a **successful** `ROLLBACK`, `client.release()` — the connection is reusable. Only when ROLLBACK itself throws is the connection dead: `client.release(err)` destroys it. On the success path, `release()` after COMMIT. On the `TxInDoubt` path the client is released too. Ensure **exactly one release per `connect()`** on every path — a naive `finally { client.release() }` combined with an in-catch release double-releases; structure it deliberately. `with-transaction.test.ts`'s `idleCount` assertions catch mistakes here.
- The three `set_config` values come from `@app/core`'s ambient `currentContext()`; pass empty strings when there is no ambient context (e.g. a background service). `true` (is_local) makes them transaction-scoped.
- Tx depth lives on its own AsyncLocalStorage so nesting detection survives `await`.
- Default isolation is `read committed`; callers opt into `serializable` explicitly.
- Retried SQLSTATEs are `40001` and `40P01` **only** (a `23505` is a real conflict — rethrow). Backoff is full jitter: `random(0, min(txRetryBaseMs · 2^(n-1), txRetryCapMs))`.
- Fresh connection per attempt — reusing an aborted connection is how a "current transaction is aborted" cascade starts.
- `committing` + connection error ⇒ `TxInDoubt`: no rollback, no retry, the outcome is genuinely unknown and downstream code (idempotency's never-release rule, §12.2) treats it as "may have committed". Classify connection errors carefully (e.g. `57P01` admin shutdown, ECONNRESET-shaped driver errors); a server-side error *before* COMMIT was sent is still `TxRolledBack`.
- Nesting throws `NestedTransactionError` — a silent join would make the retry loop re-run only the inner half of the work.
- Two rules the callback must obey (document on the function): no non-database side effects inside `fn` (it can run more than once — `enqueueEvent` is the sanctioned external-effect path precisely because it is a row that rolls back with everything else), and no blocking on an external system inside `fn` (a pooled connection held across a partner call converts one slow partner into pool exhaustion).

### 3. Migration runner (`packages/db/src/migrate.ts`)

Normative pseudocode (spec §6.4 + §12.11 amendments folded in):

```
migrate({ dir = 'infra/migrations', schema = 'public' }):
  client = await pool.connect()
  await client.query(`SET search_path TO ${ident(schema)}, public`)      # §12.11
  await client.query('SET statement_timeout = 0')                        # §12.11, this connection only
  await client.query('SELECT pg_advisory_lock(4919170001, hashtext(current_schema))')  # §12.11 two-arg
  try:
      await client.query(CREATE TABLE IF NOT EXISTS schema_migrations …)
      applied = SELECT version, checksum FROM schema_migrations
      files   = readdir(dir).filter(/^\d{4}_.+\.sql$/).sort()    # lexicographic == numeric
      for f in files:
          sum = sha256(bytes(f))
          if applied.has(f.stem):
              if applied.get(f.stem).checksum !== sum: throw MigrationChecksumMismatch(f)
              skipped.push(f.stem); continue
          await client.query('BEGIN')
          await client.query(bytes(f))                           # whole file, one statement batch
          await client.query('INSERT INTO schema_migrations …')
          await client.query('COMMIT')
  finally:
      await client.query('SELECT pg_advisory_unlock(4919170001, hashtext(current_schema))')
      client.release()
```

`schema_migrations` (created by the runner, not by a migration file):

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
    version     TEXT        PRIMARY KEY,   -- filename stem, e.g. '0001_outbox_events'
    checksum    TEXT        NOT NULL,      -- sha256 of the file bytes
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    duration_ms INTEGER     NOT NULL
);
```

Properties: four-digit zero-padded prefixes so lexicographic order is numeric order (01 owns `0001`–`0099`); applied versions skipped (re-run returns `{ applied: [], skipped: […] }`); a changed checksum on an applied file is a **hard error**, never re-applied, never auto-repaired (a new file is the fix); each file runs in its own transaction — Postgres DDL is transactional, so a failing migration leaves no half-applied schema; forward only, no `down`. The **two-arg** advisory lock keyed on `hashtext(current_schema)` is what lets parallel test workers migrate different schemas without contending globally, and `statement_timeout = 0` on the migration connection is what stops a slow migration being killed by the pool default (`migrate-concurrent.test.ts` guards both — no escaping `duplicate_object`, no `57014`). Checksums are over file **bytes**; section-01's `.gitattributes` pins `*.sql text eol=lf` so the bytes are stable across platforms. Roll back and unlock cleanly if a file's transaction fails.

### 4. Migration files

`infra/migrations/0001_outbox_events.sql` — spec §3.2 verbatim **plus** the §12.16 amendment (a `correlation_id` length CHECK, e.g. `CONSTRAINT outbox_events_correlation_len CHECK (length(correlation_id) <= 64)` added to the table):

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

CREATE UNIQUE INDEX outbox_events_seq_key     ON outbox_events (seq);
CREATE INDEX        outbox_events_pending_idx ON outbox_events (seq)          WHERE published_at IS NULL;
CREATE INDEX        outbox_events_sweep_idx   ON outbox_events (published_at) WHERE published_at IS NOT NULL;

-- The dedupe contract is event_id. The publisher rewrites claim/attempt/publish columns;
-- nothing rewrites identity or content.
CREATE FUNCTION outbox_events_content_is_immutable() RETURNS trigger AS $$
BEGIN
    IF NEW.event_id <> OLD.event_id OR NEW.type <> OLD.type
       OR NEW.aggregate_id <> OLD.aggregate_id OR NEW.payload <> OLD.payload
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'outbox_events content columns are immutable (event_id=%)', OLD.event_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER outbox_events_immutable BEFORE UPDATE ON outbox_events
    FOR EACH ROW EXECUTE FUNCTION outbox_events_content_is_immutable();
```

The partial index on `seq WHERE published_at IS NULL` keeps the publisher's scan proportional to the unpublished backlog. Do not schema-qualify object names — the runner's `search_path` places everything in the target schema.

`infra/migrations/0002_users.sql` — per spec §12.1 (R7): `users (id TEXT PRIMARY KEY, handle TEXT UNIQUE, phone_e164 TEXT UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())` with shape CHECKs on all three. The spec pins that the CHECKs exist, not their exact regexes; sensible choices consistent with the rest of the system: `id ~ '^usr_[0-9a-z]{16}$'` (matches `@app/core`'s `'usr'` id prefix and the §12.16 `sub` grammar), a bounded lowercase handle pattern, and E.164 for phone (`^\+[1-9][0-9]{1,14}$`). 02 reads this table via its `WalletDirectory` port; 03 keys KYC tables to `users.id`.

`infra/migrations/0003_roles_grants.sql` — per spec §12.1 (R11): NOLOGIN roles `app_rw`, `read_side_ro`, `notifier_rw`, `wallet_audit_reader`, `wallet_ops`, `wallet_recon`, each wrapped in an idempotent guard:

```sql
DO $$ BEGIN
    CREATE ROLE app_rw NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
```

Roles are **cluster-global**, not schema-scoped — parallel test workers all run this file into their own schemas, so the `duplicate_object` guard is what makes concurrent and repeated runs safe (this is exercised by `migrate-concurrent.test.ts` and every `useTestSchema` suite). Baseline grants only: grant `app_rw` DML on 01's tables and `read_side_ro` SELECT (table grants resolve in the migration's `search_path`, so they apply per-schema); later splits grant their own tables in their own migrations; split 13 verifies the whole matrix.

### 5. Schema test-support (`packages/test-support/src/use-test-schema.ts`)

`useTestSchema()` is called at describe scope and wires the hooks itself:

- `beforeAll`: create `test_<8 hex>` via `CREATE SCHEMA`; open a dedicated pool whose search path is set via the **config-object `options: '-c search_path=test_xxx,public'` field — never the URL `?options=` form** (known URL-encoding footgun, node-postgres#2629; §12.17 makes this binding); run `migrate({ schema })` into it; **rebind `@app/db`'s process pool** so `withTransaction`/`query`/`getPool` operate inside the schema (mechanism: `closePool()` plus an internal, lint-fenced hook that injects the search-path option into the lazily rebuilt pool — test-support is already restricted to `*.test.ts` and `infra/` by section-01's lint rule, so the hook cannot leak into production paths).
- `afterEach`: `truncateAll()` — `TRUNCATE <every table in the schema except schema_migrations> RESTART IDENTITY CASCADE` (enumerate tables from `information_schema`/`pg_tables` for the schema).
- `afterAll`: close the pools, `DROP SCHEMA … CASCADE`, restore `@app/db`'s pool binding.
- The returned `TestDb` is available synchronously, but `schema`/`pool` are **lazy getters that throw with a clear message if read before `beforeAll` has run** (§S23) — a suite touching `db.pool` at module scope should fail loudly, not with an undefined.

**There is no `withRollback` helper and there will not be one.** An outer rolled-back transaction would make concurrency tests meaningless (two connections cannot observe each other's contention or committed rows inside one uncommitted transaction). Upgrade trigger, recorded: if per-file migration time ever passes ~1 s, switch to `CREATE DATABASE … TEMPLATE` built once in global setup — same helper name, same semantics.

`resetConfig` already exists (section-03); this section's helpers compose with it, they don't reimplement it.

## Failure modes this section must exhibit (spec §8 rows owned here)

| Failure | Detection | Behaviour |
|---|---|---|
| Serializable conflict | `40001`/`40P01` | retried ≤ 5× full jitter, fresh connection |
| Retries exhausted | 5 consecutive `40001` | `SerializationFailure` (503 `write_conflict`) |
| Connection dies during COMMIT | connection error while `committing` | `TxInDoubt`: no rollback, no retry |
| Leaked transaction | `idle_in_transaction_session_timeout` | backend killed, locks released |
| Applied migration edited | checksum mismatch | `MigrationChecksumMismatch`; process does not start |
| Two processes migrate at once | advisory lock | second waits, finds everything applied |

## AS BUILT (post-implementation)

`npm run verify` green: **270 tests** repo-wide, 61 of them integration in this section's
scope. `npm run db:migrate` works from the repo root and is idempotent (applied ×3 then
skipped ×3).

### Files

```
packages/db/src/{errors,pool,migrate,with-transaction,index}.ts
packages/db/test/{migrate,migrate-concurrent,with-transaction,serializable-retry,
                  retry-exhaustion,in-doubt,nesting,pool}.int.test.ts
infra/migrations/000{1,2,3}_*.sql   infra/migrate.ts
packages/test-support/src/use-test-schema.ts
packages/test-support/test/test-schema.int.test.ts
```

### Three spec corrections forced by the database

Each was verified by running the spec's literal text against `postgres:16` before changing
anything.

1. **`pg_advisory_lock(4919170001, hashtext(current_schema))` does not exist.**
   `4919170001` exceeds int4, so the first argument types as bigint and there is no
   `(bigint, integer)` overload — the spec's line fails at runtime with
   `function pg_advisory_lock(bigint, integer) does not exist`. Replaced with
   `hashtext('wallet_migrations')` as the classid: a stable int4 that keeps the two-arg,
   per-schema intent without a magic number.
2. **`GRANT USAGE ON SCHEMA CURRENT_SCHEMA` is a syntax error.** `GRANT ON SCHEMA` needs a
   literal identifier. Wrapped in `EXECUTE format('… %I …', current_schema)`.
3. **0003's `EXCEPTION WHEN duplicate_object` is insufficient.** A *sequential* re-run does
   raise 42710, but a *concurrent* `CREATE ROLE` blocks on the winner's uncommitted
   `pg_authid` tuple and then raises **23505 `unique_violation`** from
   `pg_authid_rolname_index`. Roles are cluster-global and the advisory lock is keyed
   per-schema, so parallel workers genuinely race. Guard is now
   `WHEN duplicate_object OR unique_violation`.

### Two defects found by running, not by reading

- **`SET` leaks on a pooled connection.** The runner's `SET statement_timeout = 0` and its
  `search_path` rode the connection back into the pool. Consequence: inside any
  `useTestSchema` suite the session had `statement_timeout = 0`, so
  `withTransaction`'s 5-second cancellation **silently did not happen** — `pg_sleep(10)`
  ran to completion. `RESET ALL` on release; a regression test asserts the exact restored
  value.
- **A non-existent schema silently falls back to `public`.** `SET search_path TO "typo",
  public` succeeds — Postgres skips missing entries — so `current_schema()` returns `public`
  and the migrations create money-adjacent tables in the shared schema while reporting
  success. This is almost certainly what put an unexplained set of tables in `public`
  mid-section. `migrate()` now checks `pg_namespace` first.

### Correctness fixes found by review

Detail in `01-foundation/implementation/code_review/section-05-{review,interview}.md`.
The four that could crash or corrupt:

- **No `error` listener on a checked-out client.** pg-pool removes its idle listener on
  acquire; a hard socket death with no preceding ErrorMessage is then an unhandled `'error'`
  event that **takes the process down** — in exactly the scenarios `TxInDoubt` exists for.
  The in-doubt test passed only because `pg_terminate_backend` sends a FATAL message first.
  The fix is visibly load-bearing: integration runs now log
  `postgres client error during transaction`.
- **`pool.connect()` outside the try** — a pool timeout escaped as a raw driver error, which
  is neither `TxRolledBack` nor `TxInDoubt`, the two things §12.2 and splits 02/05 branch on.
- **A `Tx` handle stayed live after its transaction ended**, usable on a connection that now
  belonged to someone else, in autocommit.
- **`isSerializationFailure` was checked before the `AppError` passthrough**, so a
  `ConflictError` carrying a caller-supplied code of `'40001'` would be retried five times
  and then replaced by `SerializationFailure`.

Also: `DB_TX_MAX_RETRIES=0` was accepted and made the loop body never run (a silent no-op
transaction); the advisory unlock recomputed its key and could leave a session lock held
forever; checksums were verified lazily; `useTestSchema` leaked its schema on a partial
`beforeAll` failure; 0002's id CHECK was laxer than `@app/core`'s Crockford alphabet;
0001's `correlation_id` had no lower bound.

### The test that was covering nothing

`migrate-concurrent` ran three `migrate()` calls against **one** schema — where the advisory
lock serializes them completely and only one ever executes 0003. Removing `OR
unique_violation` left it green. Rewritten to use **three different schemas** (different
lock keys), which is the only shape that reproduces the race; the same-schema case is kept
as a second test. Mutation-checked.

Four behaviours are now mutation-checked: the `TxInDoubt` branch, the retry branch, the
`committing` placement, and the role guard.

### Deviations / decisions

| Decision | Rationale |
|---|---|
| `rendezvous(2)` in the serializable test, contrary to the plan's "no sequencing between the calls". | Without it the 40001 is timing-dependent and the test is flaky-green. The alternative the plan forbids more strongly is a sleep. Bounded by a 5 s timeout so a pre-gate failure fails loudly. |
| A migration that manages its own transaction is rejected, with dollar-quoted bodies stripped before the check. | plpgsql `BEGIN`/`END` false-positives otherwise — 0001 and 0003 both tripped the naive regex. |
| `setPoolOverride` narrowed to `Pick<PoolConfig,'options'>`, spread *before* the pinned settings, and refuses a second concurrent install. | The seam must not be able to clobber `max`, the timeouts, or the BIGINT safety parser, and two suites binding at once would silently share a schema. |
| `isConnectionError` keeps substring matching and does not list `08007`/`ECONNABORTED`. | The list covers every case the suite can produce; widening it without a reproducing test is speculative. Recorded as a known edge. |
| No `connectionTimeoutMillis`. | A black-holed socket can still hang `connect()`/`ROLLBACK`. §4.2 has no knob for it; it belongs with production pool sizing, not this section. |
| `index.ts` also exports `isConnectionError`. | Additive; the byte-for-byte surface is otherwise exact. |

### Contracts for later sections

- **Section 06:** `enqueueEvent(tx, …)` gets a nominal `Tx` that is invalid outside its
  transaction. `outbox_events.correlation_id` is `BETWEEN 1 AND 64` — an absent ambient
  context must be rejected before the INSERT, not written as `''`. `seq` is BIGINT and comes
  back as a `number` (the OID-20 parser throws rather than losing precision).
- **Section 08:** `/healthz` uses `query()`; `closePool()` is the shutdown path.
- **Anyone adding a migration:** four-digit prefix, no `BEGIN`/`COMMIT` in the file, and
  `CREATE INDEX CONCURRENTLY` is unusable (it cannot run inside the runner's transaction).
- **Anyone adding a role:** keep 0003's `CREATE ROLE` order fixed — concurrent runners
  creating roles in different orders deadlock, and the runner has no retry loop.

## Gate — this section is done when

1. All eight test files above are green against the live Compose stack: `migrate`, `migrate-concurrent`, `with-transaction`, `serializable-retry` (an observed `tx.attempt > 1`), `retry-exhaustion`, `in-doubt` (via the deferred-trigger mechanism), `nesting`, `test-schema` (committed rows visible from an independent pool).
2. `npm run db:migrate` works from the repo root against the Compose Postgres.
3. `npm run verify` (typecheck && lint && test) green; one commit with stage letter E.