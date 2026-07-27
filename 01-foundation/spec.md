# Split 01 — Foundation

**Requirements owned:** N2 (no acknowledged write ever lost) · N7 (every money-moving request
safely retryable) · M3 (idempotency under concurrency)
**Depends on:** nothing
**Consumed by:** 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12, 13 — every other split

---

## 1. Purpose

The primitives twelve other splits stand on: `Money`, the transaction wrapper the ledger runs
inside, the migration runner, config and AWS clients, auth, logging with correlation IDs, the M3
idempotency middleware, and the transactional outbox.

01 moves no money and owns no business rule. It owns the things that make the rules enforceable:
a transaction boundary that retries serialization failures correctly and reports honestly when a
commit outcome is unknown, an idempotency protocol that a concurrent retry cannot defeat, and an
event-publishing path that cannot escape the transaction that produced it. Get these wrong and
every split downstream is wrong in the same way.

The three requirements 01 owns are one thing from three angles: a client that got a `200` can
trust it (N2), a client that got nothing can retry safely (N7), and a client that retries
*during* the original attempt cannot double-post (M3).

---

## 2. Scope

### In scope

```
packages/
  core/          @app/core         Money, IDs, AppError, canonicalJson, Clock,
                                   request context (AsyncLocalStorage), logger
  config/        @app/config       env loading, Config, AWS SDK v3 client factories
  db/            @app/db           pool, Tx, withTransaction, query, migration runner
  auth/          @app/auth         Principal, JWT verify/sign, Fastify auth plugin, scopes
  idempotency/   @app/idempotency  idempotent() preHandler, DynamoDB IdempotencyKeys store
  outbox/        @app/outbox       enqueueEvent, claim/publish repository, EventPublisher
  test-support/  @app/test-support useTestSchema, truncateAll, test server, TestClock,
                                   capturing publisher, waitFor
services/
  api/                             Fastify process. Registers 01's plugins; every other split
                                   registers its routes here. No business logic.
  outbox-publisher/                poll → claim → publish → mark loop. One process.
infra/
  migrations/0001_outbox_events.sql   01's only Postgres table
  compose.yaml                        postgres · localstack · redis · opensearch
  bootstrap.ts                        creates IdempotencyKeys + the EventBridge bus
```

`services/api` is 01's because some split must own the process. Its content is plugin
registration and a route-plugin list; a split adding endpoints edits that list and nothing else.

### Out of scope (and which split owns it instead)

| Not here | Owner |
|---|---|
| `accounts`, `ledger_entries`, `transactions`, `holds`; `postEntries`, `placeHold`, `settleHold`, `releaseHold`, `getBalance`; balanced-legs and immutability constraints; `RiskGate` interface | 02 |
| `KycProvider`, `SanctionsScreener`, `requireKycApproved` | 03 |
| `BankRail`, `CardRail`, settlement-file generation, the no-PAN schema test | 04 |
| Saga orchestrator and saga state tables | 05 |
| Redis client and cache invalidation — 01 declares `REDIS_URL` and the Compose service only | 12 |
| OpenSearch client and indexing — 01 declares `OPENSEARCH_URL` and the Compose service only | 09 |
| Event *type* vocabulary (`transfer.completed`, `kyc.approved`, …). 01 fixes the envelope and the naming convention, not the list | each producer |
| Consumer-side dedupe sets keyed on `event_id` | 06, 09, 12 |
| Immutable audit store, tracing, degradation ladder, alarms | 13 |
| Multi-region, connection poolers, Aurora topology | not a split (X7) |

---

## 3. Data model

01 creates one Postgres table and one DynamoDB table.

### 3.1 `schema_migrations` — created by the runner, not by a migration file

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
    version     TEXT        PRIMARY KEY,   -- filename stem, e.g. '0001_outbox_events'
    checksum    TEXT        NOT NULL,      -- sha256 of the file bytes
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    duration_ms INTEGER     NOT NULL
);
```

### 3.2 `outbox_events` — `infra/migrations/0001_outbox_events.sql`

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
-- nothing rewrites identity or content. Same shape 02 uses for ledger_entries, narrower scope.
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

The partial index on `seq WHERE published_at IS NULL` keeps the publisher's scan proportional to
the unpublished backlog, not to the table. Published rows are swept after
`OUTBOX_RETENTION_DAYS` (7).

**Migration numbering.** One linear sequence, four digits, applied in lexicographic order. Split
`NN` owns range `NN00`–`NN99`; 01 owns `0001`–`0099`. This is a filename-collision contract, not
a dependency order — a migration may assume every lower-numbered range is applied.

### 3.3 `IdempotencyKeys` (DynamoDB)

`KeySchema` `pk` (HASH, S) · `BillingMode` `PAY_PER_REQUEST` · TTL on `ttl` · no GSIs.

| Attribute | Type | When | Meaning |
|---|---|---|---|
| `pk` | S | always | `"{principal.userId}#{Idempotency-Key}"` |
| `status` | S | always | `processing` \| `completed` |
| `bodyHash` | S | always | `sha256Hex(canonicalJson(body))` |
| `method`, `path` | S | always | `POST`, route path — compared on replay |
| `principalId` | S | always | defence in depth; asserted equal to the caller |
| `requestId` | S | always | the attempt owning the record; guards `complete`/`release` |
| `statusCode` | N | completed | stored response status |
| `response` | S | completed | serialized JSON body, asserted ≤ 64 KB |
| `createdAt`, `completedAt` | N | always / completed | epoch seconds |
| `ttl` | N | always | `createdAt + 172800` (48 h, per requirements §12) |

**`pk` refines requirements.md §6.2**, which says `pk` = the client key. 01 namespaces it by the
authenticated `userId`. An unscoped key space lets one user's key collide with another's, and the
collision's failure mode is not a duplicate charge — it is replaying user A's stored response
body to user B. Collision probability is beside the point when the consequence is a cross-account
data leak; the namespace removes it by construction.

---

## 4. Public interface

Every signature is exact. `erasableSyntaxOnly` is in force project-wide: no enums, no namespaces,
no parameter properties, no decorators.

### 4.1 `@app/core`

```ts
declare const MoneyBrand: unique symbol;
export type Money = number & { readonly [MoneyBrand]: 'Money' };

export const MONEY_MAX = 1_000_000_000_000;   // $10,000,000,000.00 in cents
export const MONEY_MIN = -1_000_000_000_000;

export const Money: {
  readonly zero: Money;
  fromCents(n: number): Money;                 // throws MoneyError on non-integer / out of range
  parse(v: unknown): Money;                    // edge parser: number only, no coercion, no strings
  add(a: Money, b: Money): Money;
  sub(a: Money, b: Money): Money;
  neg(a: Money): Money;
  abs(a: Money): Money;
  mulInt(a: Money, k: number): Money;          // k must be a safe integer
  sum(xs: readonly Money[]): Money;
  cmp(a: Money, b: Money): -1 | 0 | 1;
  isZero(a: Money): boolean;
  min(a: Money, b: Money): Money;
  max(a: Money, b: Money): Money;
  percentOfBps(a: Money, bps: number): Money;  // floor toward zero — 07's fee legs
  allocate(a: Money, weights: readonly number[]): Money[];  // largest remainder; sum === a exactly
  format(a: Money): string;                    // "$25.00" — logs and statements only, never input
};
export class MoneyError extends AppError {}    // code 'money_invalid', 400
```

A branded `number` holding **integer cents**. There is no division and no `fromFloat`; those are
the two doors floats walk through. `allocate` and `percentOfBps` exist because 08 (bill splits)
and 07 (fee legs) need exactly them, and the alternative is each split inventing its own
rounding — a second `Money` in all but name.

**Overflow is an error, never a wrap and never a saturation.** Every constructor and operator
asserts `Number.isSafeInteger(r) && MONEY_MIN <= r <= MONEY_MAX` and throws `MoneyError`.
`MONEY_MAX` sits four orders of magnitude below `Number.MAX_SAFE_INTEGER`, so a throw means a bug
or an attack, never a large-but-legitimate amount. Postgres columns are `BIGINT`; `@app/db`
registers a type parser for OID 20 that asserts safe-integer and throws rather than silently
losing precision. *Simplification:* aggregates that could exceed the safe range (a ledger-wide
`sum(amount_cents)`) are computed in SQL and returned as `NUMERIC`, which `pg` hands back as a
string; 11 consumes it that way. Upgrade trigger — the first place needing `Money` arithmetic
above `MONEY_MAX` in JavaScript; `Money` then becomes a branded `bigint`, a one-file change
because no caller does raw arithmetic on it.

```ts
export type IdPrefix = 'wal' | 'txn' | 'acc' | 'fs' | 'mer' | 'dsp' | 'hld' | 'sag' | 'req' | 'evt' | 'hw';
export function newId<P extends IdPrefix>(prefix: P): `${P}_${string}`;
export function isId<P extends IdPrefix>(prefix: P, v: unknown): v is `${P}_${string}`;

export class AppError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  constructor(args: { code: string; httpStatus: number; message: string;
                      details?: Record<string, unknown>; cause?: unknown });
}
export class ValidationError      extends AppError {}   // 400 invalid_request
export class UnauthenticatedError extends AppError {}   // 401 unauthenticated
export class ForbiddenError       extends AppError {}   // 403 forbidden
export class NotFoundError        extends AppError {}   // 404 not_found
export class ConflictError        extends AppError {}   // 409, code supplied by caller
export function toErrorBody(e: unknown, correlationId: string):
  { error: { code: string; message: string; correlationId: string; details?: unknown } };

export interface RequestContext {
  readonly correlationId: string;   // inbound X-Correlation-Id, or minted
  readonly requestId: string;       // unique per attempt; owns the idempotency claim
  readonly principalId?: string;
}
export function runWithContext<T>(ctx: RequestContext, fn: () => T): T;
export function currentContext(): RequestContext | undefined;
export function correlationId(): string;                 // current, or 'unset'

export interface Logger {
  debug(obj: object, msg?: string): void;  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;   error(obj: object, msg?: string): void;
  child(bindings: Record<string, unknown>): Logger;
}
export const log: Logger;                                // pino; merges currentContext() per line

export function canonicalJson(v: unknown): string;
export function sha256Hex(v: string | Uint8Array): string;
export function bodyHash(body: unknown): string;         // sha256Hex(canonicalJson(body))

export interface Clock { now(): Date; nowMs(): number }
export const systemClock: Clock;
```

IDs are 16 characters of lowercase Crockford base32 over 80 bits of `crypto.randomBytes`; the
lengths in requirements §5.1 (`txn_9c1a7d3e`) are illustrative, the generator's is fixed.

`canonicalJson`: object keys sorted by UTF-16 code unit, recursively; arrays keep order;
`undefined`-valued properties dropped; `null` preserved; non-finite numbers throw; no whitespace.
Two splits computing `bodyHash` differently silently breaks replay, so these rules are normative.

`Clock` lives here so 03's and 04's drivable simulators (requirements §8) and 05's saga timeouts
share one notion of time, with `TestClock` as the only double.

### 4.2 `@app/config`

```ts
export interface Config {
  readonly databaseUrl: string;
  readonly db: { readonly poolMax: number; readonly idleTimeoutMs: number;
                 readonly statementTimeoutMs: number; readonly idleInTxTimeoutMs: number;
                 readonly txMaxRetries: number; readonly txRetryBaseMs: number;
                 readonly txRetryCapMs: number };
  readonly aws: { readonly region: string; readonly endpointUrl: string | undefined };
  readonly idempotency: { readonly tableName: string };
  readonly outbox: { readonly busName: string; readonly pollIntervalMs: number;
                     readonly batchSize: number; readonly claimTimeoutMs: number;
                     readonly maxAttempts: number; readonly retentionDays: number };
  readonly auth: { readonly jwtSecret: string; readonly issuer: string; readonly clockSkewSec: number };
  readonly log: { readonly level: 'debug' | 'info' | 'warn' | 'error'; readonly service: string };
  readonly http: { readonly port: number; readonly bodyLimitBytes: number };
  readonly redisUrl: string;        // declared here, client built by 12
  readonly openSearchUrl: string;   // declared here, client built by 09
}

export function initConfig(source?: NodeJS.ProcessEnv): Promise<Config>;  // once, at process start
export function getConfig(): Config;                                      // throws if uninitialized

export function awsClientDefaults():
  { region: string; endpoint: string | undefined; credentials: AwsCredentialIdentity | undefined };
export function dynamoDoc(): DynamoDBDocumentClient;   // all memoized per process
export function eventBridge(): EventBridgeClient;
export function s3(): S3Client;
export function sqs(): SQSClient;
export function sns(): SNSClient;
```

| Env var | Default | Note |
|---|---|---|
| `DATABASE_URL` | — | required |
| `DB_POOL_MAX` | `20` | the write path's real ceiling (requirements §4.2) |
| `DB_STATEMENT_TIMEOUT_MS` / `DB_IDLE_IN_TX_TIMEOUT_MS` | `5000` / `10000` | `SET` on every pooled connection; the second stops a leaked transaction holding account locks |
| `DB_TX_MAX_RETRIES` / `DB_TX_RETRY_BASE_MS` / `DB_TX_RETRY_CAP_MS` | `5` / `20` / `500` | serialization retries, full-jitter bounds |
| `AWS_REGION` | `us-east-1` | |
| `AWS_ENDPOINT_URL` | unset | **the only local/cloud switch** |
| `IDEMPOTENCY_TABLE` | `IdempotencyKeys` | per-worker suffix in tests |
| `EVENT_BUS_NAME` | `wallet-events` | |
| `OUTBOX_POLL_INTERVAL_MS` · `_BATCH_SIZE` · `_CLAIM_TIMEOUT_MS` · `_MAX_ATTEMPTS` · `_RETENTION_DAYS` | `200` · `100` · `30000` · `10` · `7` | |
| `AUTH_JWT_SECRET` / `AUTH_ISSUER` | — / `wallet-local` | secret required; see below |
| `LOG_LEVEL` / `SERVICE_NAME` / `PORT` | `info` / process name / `3000` | |
| `REDIS_URL` / `OPENSEARCH_URL` | `redis://127.0.0.1:56380` / `http://127.0.0.1:59201` | |

The 48 h idempotency TTL is a **constant, not an env var** — requirements §12 resolved it and a
knob invites re-litigating it.

`initConfig` is async for one reason: any variable whose name ends in `_SECRET` may hold a literal
or a `secretsmanager://<name>` reference, resolved at boot. Requirements §9 forbids secrets in
environment variables; the Compose stack has no Secrets Manager, so v1 uses literals. Naming the
reference form now makes the compliance move a value change, not a code change. Upgrade trigger —
the first deployment outside Compose.

```ts
// awsClientDefaults(), in full — this is the entire local/cloud difference in the codebase
const endpoint = getConfig().aws.endpointUrl;
return { region: getConfig().aws.region,
         endpoint,                                       // undefined ⇒ real AWS
         credentials: endpoint ? { accessKeyId: 'test', secretAccessKey: 'test' } : undefined };
// s3() additionally passes forcePathStyle: endpoint !== undefined
```

`credentials: undefined` selects the SDK's default provider chain (IAM role). Both branches derive
from the single switch, which is what non-negotiable 9 requires.

### 4.3 `@app/db`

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
export class NestedTransactionError extends AppError {}  // 500 — see §6.1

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

`Tx` is nominal. `@app/db` exports the type but no constructor, so `enqueueEvent(pool, …)`,
`enqueueEvent(client, …)` and `enqueueEvent({} as any, …)` — the first two by accident, which is
how it actually happens — do not typecheck. That is how "events only via `enqueueEvent(tx, …)`
inside `withTransaction`" is enforced by the compiler instead of by review.

**`TxRolledBack` vs `TxInDoubt` is load-bearing** and 02, 05 and the idempotency middleware all
branch on it. `TxRolledBack`: the failure provably precedes `COMMIT`. `TxInDoubt`: the connection
died with `COMMIT` in flight and the outcome is genuinely unknown, so the only safe assumption is
that it *may* have committed.

### 4.4 `@app/auth`

```ts
export interface Principal { userId: string; scopes: string[] }

export function verifyToken(token: string): Principal;                       // throws UnauthenticatedError
export function signToken(p: Principal, opts?: { ttlSec?: number }): string; // tests, and 03 until it owns issuance
export const authPlugin: FastifyPluginAsync;               // decorates request.principal
export function requireAuth(req: FastifyRequest): Principal;
export function requireScopes(...scopes: string[]): preHandlerHookHandler;
declare module 'fastify' { interface FastifyRequest { principal?: Principal } }
```

HS256 bearer JWT verified with `node:crypto` and a timing-safe compare. `alg` is never read from
the token header — anything but a valid HS256 signature is a 401, which closes `alg: none` and
RS256 confusion by construction. Claims: `sub` → `userId`, `scope` (space-delimited) → `scopes`,
`exp` and `iss` verified, 30 s skew. *Simplification:* symmetric key, no JWKS. Upgrade trigger —
the first real identity provider; `verifyToken` then swaps to `jose` behind the same signature.

Scope vocabulary, fixed here so twelve splits do not each invent one: `wallet:read` (balance,
history, statements) · `wallet:write` (transfers, top-ups, withdrawals, payments, requests) ·
`merchant:write` (merchant onboarding, checkout, payouts) · `support:read` · `support:write`
(freezes, reversals, dispute actions).

### 4.5 `@app/idempotency`

```ts
export function idempotent(): preHandlerHookHandler;    // the M3 protocol; takes no options

export interface IdempotencyRecord {
  readonly pk: string; readonly status: 'processing' | 'completed';
  readonly bodyHash: string; readonly method: string; readonly path: string;
  readonly principalId: string; readonly requestId: string;
  readonly statusCode?: number; readonly response?: string;
  readonly createdAt: number; readonly completedAt?: number; readonly ttl: number;
}
export type ClaimResult =
  | { readonly outcome: 'claimed' }
  | { readonly outcome: 'conflict'; readonly existing: IdempotencyRecord };

export interface IdempotencyStore {
  claim(r: Omit<IdempotencyRecord, 'status' | 'statusCode' | 'response' | 'completedAt' | 'ttl'>): Promise<ClaimResult>;
  complete(pk: string, requestId: string, statusCode: number, response: string): Promise<void>;
  release(pk: string, requestId: string): Promise<void>;
  get(pk: string): Promise<IdempotencyRecord | undefined>;   // tests and support tooling
}
export function dynamoIdempotencyStore(): IdempotencyStore;
export const IDEMPOTENCY_TTL_SECONDS = 172_800;             // 48 h, fixed
```

### 4.6 `@app/outbox`

```ts
export interface DomainEvent {
  readonly eventId: string; readonly type: string; readonly aggregateId: string;
  readonly payload: unknown; readonly correlationId: string; readonly occurredAt: string;
}

export function enqueueEvent(
  tx: Tx, e: { type: string; aggregateId: string; payload: unknown }): Promise<void>;

export interface EventPublisher { publish(events: readonly DomainEvent[]): Promise<readonly string[]> }
export function eventBridgePublisher(): EventPublisher;     // returns eventIds actually accepted
export function setPublisher(p: EventPublisher): void;      // @app/test-support only
export function runPublisher(opts?: { readonly signal?: AbortSignal }): Promise<void>;
export function publisherTick(): Promise<{ claimed: number; published: number; failed: number }>;
```

`enqueueEvent` returns `void` deliberately: the caller never learns the `event_id`, because
nothing inside a transaction may branch on it. It reads `correlationId` from ambient context.
Type names are `<aggregate>.<past-tense-verb>`, DB-enforced; the vocabulary belongs to producers.

### 4.7 `@app/test-support`

```ts
export interface TestDb { readonly schema: string; readonly pool: Pool; truncateAll(): Promise<void> }
export function useTestSchema(): TestDb;            // describe-scope; wires beforeAll/afterEach/afterAll
export function useTestDynamoTable(): { readonly tableName: string };
export function useTestServer(routes?: FastifyPluginAsync): { readonly app: FastifyInstance; readonly url: string };
export function authHeader(p?: Partial<Principal>): Record<string, string>;
export function idempotencyHeader(key?: string): Record<string, string>;
export class TestClock implements Clock {
  constructor(start?: Date); now(): Date; nowMs(): number; advance(ms: number): void; set(d: Date): void;
}
export function capturingPublisher(): { publisher: EventPublisher; events: DomainEvent[]; clear(): void };
export function drainOutbox(): Promise<number>;     // publisherTick() until the backlog is empty
export function waitFor(pred: () => boolean | Promise<boolean>,
                        opts?: { timeoutMs?: number; intervalMs?: number }): Promise<void>;
export function resetConfig(env: NodeJS.ProcessEnv): Promise<Config>;
```

Importable only from `*.test.ts` and `infra/`. Lint rule checked in CI: nothing under
`services/**` or `packages/*/src/**` may import it.

---

## 5. HTTP surface

01 owns one route.

| Method & path | Auth | Response |
|---|---|---|
| `GET /healthz` | none | `200 {"status":"ok"}` when `SELECT 1` answers within 1 s, else `503 {"status":"degraded"}`. Compose and integration-test startup gate on it. |

Everything else 01 contributes applies to *other splits'* routes.

### 5.1 The error envelope, on every route in the system

```json
{ "error": { "code": "insufficient_funds", "message": "human-readable, safe to show",
             "correlationId": "req_7f3a…", "details": { "shortfallCents": 500 } } }
```

`AppError` → its own `httpStatus` and `code`. Ajv validation failure → `400 invalid_request` with
the Ajv path in `details`. Anything else → `500 internal_error`, the original message logged and
**never** serialized to the wire. `X-Correlation-Id` is echoed on every response.

### 5.2 Status codes contributed by `idempotent()`

Mounted on every money-moving POST (`/v1/topups`, `/v1/withdrawals`, `/v1/transfers`,
`/v1/payments`, plus 07/08/10's equivalents). It adds no path and no body — it adds these
outcomes to whatever route it wraps.

| Condition | Status | `error.code` |
|---|---|---|
| `Idempotency-Key` absent | `400` | `idempotency_key_required` |
| Key not 1–255 printable ASCII | `400` | `idempotency_key_invalid` — extends M3's table; DynamoDB partition keys cap at 2048 bytes and an unbounded header is an availability hole |
| Key exists; `bodyHash`, `method`, `path` or `principalId` differs | `422` | `idempotency_key_reused_with_different_body` — the system does not guess which payload was meant |
| Key exists, `status = processing` | `409` | `request_still_processing`, `Retry-After: 1` |
| Key exists, `status = completed` | stored `statusCode` — `200`, or `202` on hot-account routes (12) | — stored body replayed verbatim plus `Idempotent-Replay: true` |
| Serialization retries exhausted | `503` | `write_conflict`, `Retry-After: 1`; key released so the same key retries cleanly |

### 5.3 preHandler order — a contract, not a convention

```
requestContextPlugin → authPlugin → requireScopes(…) → [03: requireKycApproved] → idempotent() → handler
```

`idempotent()` runs after auth because `pk` is namespaced by `userId`, and after
`requireKycApproved` because a KYC rejection must not burn a key. Being a **preHandler** — which
Fastify runs after body parsing and schema validation — a malformed body is rejected `400` before
any key is claimed, so the client can fix the payload and retry with the same key.

---

## 6. Mechanisms

### 6.1 `withTransaction`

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
          try { await client.query('ROLLBACK') } catch { client.destroy() }
          if isSerializationFailure(e) and attempt < maxRetries:
              await sleep(random(0, min(base * 2^(attempt-1), cap)));  continue
          if isSerializationFailure(e): throw new SerializationFailure(attempts: maxRetries)
          throw e instanceof AppError ? e : new TxRolledBack(cause: e)
      finally:
          client.release()                           # every path, including TxInDoubt
```

| Property | Behaviour |
|---|---|
| Default isolation | `read committed`. Ledger writes pass `{ isolation: 'serializable' }` explicitly — 02's `postEntries` always does. |
| Retried SQLSTATEs | `40001` and `40P01` only. A `23505` unique violation is a real conflict and is rethrown. |
| Backoff | full jitter, `random(0, min(20ms · 2^(n-1), 500ms))`. Worst case at 5 attempts stays inside N3's 800 ms p99 budget. |
| Fresh connection per attempt | reusing the aborted connection is how a "current transaction is aborted" cascade starts. |
| Connection lifetime | held for the whole callback. Pool exhaustion, not vCPU, is the write path's ceiling (requirements §4.2), so `poolMax` and p99 are read together. |
| Per-connection setup | `SET statement_timeout`, `SET idle_in_transaction_session_timeout` on `pool.on('connect')`. |
| Nesting | throws. A silent join makes the retry loop re-run only the inner half of the work. Callers pass `tx` down explicitly — which is why every 02/05 primitive takes `tx` first. |

**Two rules the callback must obey, because it can run more than once.** (1) **No non-database
side effects inside `fn`** — no rail call, no SQS publish, no cache write. `enqueueEvent` is the
sanctioned way to cause an external effect, and it is safe precisely because it is a row that
rolls back with everything else. (2) **No blocking on an external system inside `fn`** — holding
a pooled connection across a `BankRail` call converts one slow partner into total pool exhaustion.
This is the rule 05's saga is shaped around: reserve in a transaction, call the rail *outside* it,
confirm in a second transaction.

### 6.2 M3 — idempotency under concurrency

States: **absent → processing → completed**. `processing` exists for exactly one reason: a retry
arriving while the first attempt is still inside its database transaction must be turned away,
not raced into the ledger.

```
preHandler:
  key = req.headers['idempotency-key']
  if !key                    -> 400 idempotency_key_required
  if !/^[\x20-\x7E]{1,255}$/ -> 400 idempotency_key_invalid
  principal = requireAuth(req);  pk = `${principal.userId}#${key}`;  hash = bodyHash(req.body)

  res = await store.claim({ pk, bodyHash: hash, method, path,
                            principalId: principal.userId, requestId: ctx.requestId, createdAt: now })
  if res.outcome === 'conflict':
      e = res.existing
      if e.principalId !== principal.userId or e.bodyHash !== hash
         or e.method !== method or e.path !== path -> 422 idempotency_key_reused_with_different_body
      if e.status === 'processing'                 -> 409 request_still_processing (Retry-After: 1)
      -> reply.status(e.statusCode).header('Idempotent-Replay','true').send(e.response)
  # claimed: fall through with req.idempotency = { pk, requestId }
```

`claim` is a single conditional write, so there is no read-then-write window to lose:

```ts
PutItem { TableName: config.idempotency.tableName,
          Item: { pk, status: 'processing', bodyHash, method, path, principalId, requestId,
                  createdAt, ttl: createdAt + 172_800 },
          ConditionExpression: 'attribute_not_exists(pk)',
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD' }
```

On `ConditionalCheckFailedException` the existing item arrives in the exception, so the conflict
branch needs no second round trip and cannot observe a different item than the one that beat it.

**Completion** runs in an `onSend` hook, where the final status and serialized body are known:
`UpdateItem` with `ConditionExpression: '#s = :processing AND requestId = :rid'`. The `requestId`
guard means a slow, superseded attempt can never overwrite a newer one's record. If this write
fails the response is **still sent** and the key is **not** released — the money may have moved,
and a stuck key is recoverable while a double-post is not; it logs at `error` and increments
`idempotency_complete_failed`.

**Release** is `DeleteItem` under the same condition. Whether to release is decided entirely by
whether anything could have committed:

| Handler outcome | Key | Wire |
|---|---|---|
| `2xx` | `completed`, response stored | as returned |
| deterministic `4xx` (`insufficient_funds`, `not_found`, …) | `completed`, error body stored | as returned; a retry replays the same `4xx` |
| `409` / `429` | **released** | as returned |
| `503 write_conflict` (`SerializationFailure`) | **released** | `503`, `Retry-After: 1` |
| `500` from `TxRolledBack` or any pre-transaction throw | **released** | `500 internal_error` |
| `500` from `TxInDoubt` | **not released** | `500 internal_error` |
| process killed after `claim`, before `onSend` | stays `processing` until TTL | later retries get `409` |

**The deliberate simplification, stated plainly.** A hard crash between claim and completion
leaves the key `processing` for up to 48 hours, and every retry of that key gets `409`. v1 accepts
that: it is safe (it can never double-post), it is bounded, and 10's support tooling can inspect
the record by `pk`. It is not pleasant. Upgrade trigger — the first incident where stuck keys are
customer-visible. The fix is a `leaseExpiresAt` attribute treated as absent once expired, and it
is sound **only** once the caller derives its ledger `ref_id` deterministically from the
idempotency key, so a takeover's re-post collides on `ledger_entries`' unique `ref_id` index
instead of posting twice. Adding the lease before that derivation exists trades a stuck key for a
lost cent.

`withTransaction`'s serialization retries happen *inside* the claimed window, so a `40001` storm
never releases and re-claims the key; it just takes longer.

### 6.3 Outbox — enqueue, and the publisher loop

`enqueueEvent` is one insert on the caller's `tx`:

```sql
INSERT INTO outbox_events (type, aggregate_id, payload, correlation_id) VALUES ($1,$2,$3::jsonb,$4);
```

It is invisible to every other connection until the caller's transaction commits and disappears if
that transaction rolls back. That single property is the whole reason the outbox exists: there is
no ordering of "write the ledger" and "publish the event" that can fail halfway.

`services/outbox-publisher` runs one loop, 200 ms between ticks.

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
RETURNING event_id, type, aggregate_id, payload, correlation_id, created_at;
```

`FOR UPDATE SKIP LOCKED` makes N publishers safe without coordination; the 30 s claim timeout
makes a crashed publisher's rows re-eligible without a reaper process.

**2 — publish**, outside any transaction, chunked to EventBridge's 10-entry `PutEvents` limit:
`Source = 'wallet'`, `DetailType = event.type`, `EventBusName = config.outbox.busName`,
`Detail = { eventId, type, aggregateId, payload, correlationId, occurredAt }`. `PutEvents` reports
per-entry failures; only entries whose response element carries an `EventId` are marked, the rest
keep `published_at IS NULL` and their `last_error` and return after the claim timeout.

**3 — mark**: `UPDATE outbox_events SET published_at = now(), last_error = NULL WHERE event_id = ANY($1)`.
**4 — sweep**, every 300 ticks: delete up to 1000 rows with `published_at < now() - retentionDays`.

| Property | Value |
|---|---|
| Delivery | **at-least-once.** Publish then mark; a crash between them republishes. |
| Consumer contract | **dedupe on `event_id`**, stable across every redelivery. A consumer without a dedupe step is incorrect, not merely inefficient. 06, 09 and 12 each own theirs. |
| Ordering | claimed and published in `seq` order; **delivery order is not guaranteed** and consumers must be order-insensitive. Upgrade trigger — a consumer that genuinely needs per-aggregate order routes that type to an SQS FIFO queue with `MessageGroupId = aggregate_id`, the mechanism 12 already builds. |
| Poison events | `attempts >= 10` drops out of the claim predicate and counts as `outbox_poison_total`. 13 alarms on it; it never blocks the queue behind it. |
| Backpressure | unpublished backlog exported as `outbox_lag` — the single signal that events are stuck. |
| Shutdown | `SIGTERM` aborts the signal, the in-flight batch finishes claim→publish→mark, then exit. |

One bus (`wallet-events`) with per-consumer EventBridge rules routing to each consumer's own SQS
queue. The publisher therefore knows nothing about consumers, and a new consumer is a rule rather
than a publisher change.

### 6.4 Migration runner

```
migrate({ dir = 'infra/migrations', schema = 'public' }):
  client = await pool.connect()
  await client.query(`SET search_path TO ${ident(schema)}`)
  await client.query('SELECT pg_advisory_lock(4919170001)')     # session lock, whole run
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
      await client.query('SELECT pg_advisory_unlock(4919170001)'); client.release()
```

| Property | How |
|---|---|
| Ordering | four-digit zero-padded filename prefix; lexicographic order is numeric order. |
| Idempotence | applied versions are skipped. A re-run on a current database applies nothing and returns `{ applied: [], skipped: [...] }`. |
| Drift detection | a changed checksum on an applied file is a **hard error**, never re-applied and never auto-repaired. Editing an applied migration is the mistake; a new file is the fix. |
| Atomicity | each file runs in its own transaction. Postgres DDL is transactional, so a failing migration leaves no half-applied schema. |
| Concurrency | a session advisory lock: two API tasks and eight Vitest workers starting at once apply each migration exactly once. |
| Direction | forward only. No `down` migrations; a mistake is corrected by a new forward file. |

*Simplification:* every migration runs in a transaction, which excludes `CREATE INDEX
CONCURRENTLY`. Against an empty local database that costs nothing. Upgrade trigger — the first
migration that must run against a populated table; a `.no-tx.sql` suffix then runs that file
outside a transaction.

**Clean schema for tests.** `useTestSchema()` creates `test_<8 hex>`, opens a pool whose
connection string carries `options=-c search_path=test_xxx`, runs `migrate({ schema })` into it,
rebinds `@app/db`'s process pool to it, and drops the schema in `afterAll`. `truncateAll()` runs
`TRUNCATE <every table except schema_migrations> RESTART IDENTITY CASCADE` between tests.

**There is no `withRollback` helper and there will not be one.** Wrapping a test in an outer
transaction rolled back at the end would make 02's `Promise.all` concurrency tests meaningless:
two connections cannot observe each other's `FOR UPDATE` contention or each other's committed rows
inside one uncommitted transaction. Tests commit for real; isolation comes from the schema and
cleanup from `TRUNCATE`. Upgrade trigger — if per-file migration time passes ~1 s, switch to
`CREATE DATABASE … TEMPLATE` against a template built once in global setup, same helper name and
same semantics.

### 6.5 Config, logging, correlation IDs

`initConfig()` reads `process.env` **once**, in the only file permitted to touch it
(`packages/config/src/env.ts`), validates and coerces every variable, resolves
`secretsmanager://` references, freezes the result and memoizes it. A missing required variable
throws at boot naming the variable — never at the first request that needs it.

`requestContextPlugin` (an `onRequest` hook) reads `X-Correlation-Id` or mints `newId('req')`,
mints a separate `requestId` for the attempt, and runs the rest of the request inside
`runWithContext`. `log` merges `{ correlationId, requestId, principalId, service }` into every
line with no call site passing them; the response echoes `X-Correlation-Id`.

Across the async boundary: `enqueueEvent` copies `correlationId()` into
`outbox_events.correlation_id`, the publisher copies it into `Detail.correlationId`, and a
consumer re-enters `runWithContext` with it. 01 provides that chain; 13 owns proving it holds end
to end and extending it to spans.

Pino `redact` paths, fixed here so no split has to remember: `req.headers.authorization`,
`req.headers["idempotency-key"]`, `*.token`, `*.accessToken`, `*.pan`, `*.cardNumber`, `*.cvv`,
`*.ssn`, `*.taxId`, `*.dob`, `*.accountNumber`, `*.routingNumber`. No column can hold a PAN (M6,
split 04); log redaction is the second layer.

### 6.6 The `AWS_ENDPOINT_URL`-only check

Three mechanisms, because the rule is worth more than one:

1. **ESLint `no-restricted-properties`** — `process.env` is an error everywhere, with one
   file-scoped override in `packages/config/src/env.ts`.
2. **ESLint `no-restricted-syntax`** — the identifiers `NODE_ENV`, `isLocal`, `IS_LOCAL`,
   `isProduction`, `isTest`, `LOCALSTACK` are errors under `packages/**` and `services/**`.
3. **`packages/config/test/aws-endpoint-url-only.test.ts`** — greps the tracked source tree for
   `NODE_ENV`, `localhost:4566`, `127.0.0.1:4566`, `amazonaws.com`, `isLocal` and asserts zero
   hits outside `packages/config/src/env.ts` and `infra/`. A lint rule can be disabled inline; a
   failing test shows up as a broken build.

### 6.7 Docker Compose

Ports are manifest §2's — **`55433`** Postgres · **`54567`** LocalStack · **`56380`** Redis ·
**`59201`** OpenSearch — all bound to `127.0.0.1` so a native Postgres or Redis on the machine
does not collide and nothing is reachable off-host.

```yaml
# infra/compose.yaml
name: wallet
services:
  postgres:
    image: postgres:16-alpine
    command: ["postgres", "-c", "max_connections=200", "-c", "fsync=on"]
    environment: { POSTGRES_USER: wallet, POSTGRES_PASSWORD: wallet, POSTGRES_DB: wallet }
    ports: ["127.0.0.1:55433:5432"]
    volumes: ["pgdata:/var/lib/postgresql/data"]
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U wallet -d wallet"], interval: 2s, retries: 30 }
  localstack:
    # 4.14: last token-free tag; >=4.0 required — ReturnValuesOnConditionCheckFailure
    # (M3's claim mechanism, §6.2) silently no-ops on 3.x. CalVer tags need an auth token.
    image: localstack/localstack:4.14
    environment: { SERVICES: "dynamodb,sqs,sns,events,s3,kms", DEBUG: "0" }   # kms per manifest §9.4
    ports: ["127.0.0.1:54567:4566"]
    volumes: ["localstack:/var/lib/localstack"]
    healthcheck:
      test: ["CMD-SHELL", "curl -sf localhost:4566/_localstack/health | grep -q '\"dynamodb\": \"available\"'"]
      interval: 3s
      retries: 40
  redis:                       # declared by 01, used by 12
    image: redis:7-alpine
    ports: ["127.0.0.1:56380:6379"]
    healthcheck: { test: ["CMD", "redis-cli", "ping"], interval: 2s, retries: 20 }
  opensearch:                  # declared by 01, used by 09
    image: opensearchproject/opensearch:2
    environment:
      discovery.type: single-node
      DISABLE_SECURITY_PLUGIN: "true"
      OPENSEARCH_JAVA_OPTS: "-Xms512m -Xmx512m"
    ports: ["127.0.0.1:59201:9200"]
    healthcheck:
      test: ["CMD-SHELL", "curl -sf localhost:9200/_cluster/health | grep -qE '\"status\":\"(green|yellow)\"'"]
      interval: 5s
      retries: 40
volumes: { pgdata: {}, localstack: {} }
```

`max_connections=200` because `DB_POOL_MAX=20` times a handful of local processes exceeds
Postgres' default 100, and that failure looks like a bug in the ledger rather than in the stack.

`npm run infra:up` starts Compose and waits for all four healthchecks. `npm run infra:bootstrap`
creates the `IdempotencyKeys` table with TTL enabled and the `wallet-events` bus, swallowing
`ResourceInUseException` / `ResourceAlreadyExistsException` so a second run is a no-op.
`npm run db:migrate` runs the migration runner against `public`.

---

## 7. Events

**01 publishes no domain events.** It defines the envelope every other split's events travel in
and the contract consumers implement.

```json
{ "eventId": "0d5cf1e2-…", "type": "transfer.completed", "aggregateId": "txn_9c1a7d3e",
  "payload": { }, "correlationId": "req_4x8b…", "occurredAt": "2026-07-27T18:42:03.114Z" }
```

On the wire: bus `wallet-events`, `Source = "wallet"`, `DetailType = type`, `Detail =` the above.

| Contract | Binding on |
|---|---|
| Events are produced **only** by `enqueueEvent(tx, …)` inside `withTransaction`. There is no other publish path; `Tx`'s nominal type makes any other call site a compile error. | every producer |
| Delivery is **at-least-once**; consumers **dedupe on `event_id`**, which is stable across redeliveries. | 06, 09, 12 |
| Delivery order is not guaranteed. Consumers are order-insensitive, or they route through FIFO (12). | 06, 09, 12 |
| `payload` is a JSON object owned by the producing split; the envelope keys are 01's and are stable. | all |
| Type names are `<aggregate>.<past-tense-verb>`, DB-enforced. | all |

---

## 8. Failure modes

| # | Failure | Detection | Behaviour | Blast radius |
|---|---|---|---|---|
| 1 | Serializable transactions conflict | `40001` / `40P01` | retried up to 5× with full jitter on a fresh connection | invisible below the retry limit |
| 2 | Retries exhausted | 5 consecutive `40001` | `503 write_conflict`, `Retry-After: 1`, key released | client retries the same key and succeeds |
| 3 | Connection dies during `COMMIT` | connection error while `committing` | `TxInDoubt`: no rollback, no retry, key **not** released, `500` | one ambiguous request instead of one double-post |
| 4 | Pool exhausted | `pool.connect()` timeout | `503`; `db_pool_wait_ms` and `db_pool_waiting` exported | requests queue; this is the metric the fleet autoscales on (§4.2) |
| 5 | Leaked transaction | `idle_in_transaction_session_timeout` | backend killed, locks released | one request fails instead of every writer on that account blocking |
| 6 | Retry arrives mid-transaction | `claim` condition fails with `status = processing` | `409 request_still_processing` | **the whole point of M3** — the ledger sees one attempt |
| 7 | Same key, different body / method / path / principal | stored-attribute mismatch | `422` in all four cases, identical response so the key space is not an existence oracle | client bug surfaced, never guessed at; no cross-account leak |
| 8 | Crash between claim and completion | key stuck `processing` | `409` on every retry until the 48 h TTL | one key; §6.2 names the upgrade |
| 9 | `complete` write to DynamoDB fails | `UpdateItem` error in `onSend` | response **still sent**, key left `processing`, `idempotency_complete_failed` counted | client correct, key stuck — the safe direction |
| 10 | DynamoDB unavailable at claim | SDK error before the handler | `503`; **no ledger work started** | fails closed; nothing moves without a key |
| 11 | Publisher crashes after `PutEvents`, before mark | claim timeout expires | event republished | duplicate delivery, absorbed by `event_id` dedupe |
| 12 | EventBridge rejects an entry | per-entry `ErrorCode` in the response | that row stays unpublished with `last_error`; batch siblings are marked | one event delayed, not a batch |
| 13 | An event fails 10 times | `attempts >= 10` | leaves the claim predicate, counted and alarmed by 13 | one event; the queue behind it keeps draining |
| 14 | Publisher process down | `outbox_lag` grows monotonically | ledger writes keep succeeding; events accumulate durably | reads and notifications (09) lag; **no money affected** |
| 15 | Applied migration file edited | checksum mismatch | `MigrationChecksumMismatch` at boot; the process does not start | fails loudly at deploy, never silently on a diverged schema |
| 16 | Two processes migrate at once | advisory lock | second waits, then finds everything applied | none |
| 17 | Forged / expired token, missing scope | signature, `exp`, `iss`, scope checks | `401 unauthenticated` / `403 forbidden` | none |
| 18 | Money arithmetic overflows | safe-integer + range assertion | `MoneyError` → `400`; the transaction never begins | no silent wrap, ever |

---

## 9. Test plan

Vitest. Tests marked *(int)* run against the live Compose stack — Postgres and LocalStack, never
a mock. TDD order throughout: the failing test first.

**`@app/core`** — `money.test.ts`: `fromCents` rejects `1.5`, `NaN`, `Infinity`, `2**53`; `parse`
rejects `"100"`, `null`, `{}`; `add`/`sub`/`mulInt` throw at `MONEY_MAX ± 1` instead of wrapping;
`allocate(1000, [1,1,1]) === [334,333,333]` and sums exactly to the input across 1000 randomized
weight vectors; `percentOfBps(2500, 290) === 72`; `format(2500) === "$25.00"`.
`canonical-json.test.ts`: input key order does not change the hash (property test over 1000
shuffles), `undefined` dropped, `null` kept, non-finite throws. `ids.test.ts`: prefix round-trips,
100k IDs unique. `context.test.ts`: context survives `await`, `Promise.all` and `setTimeout`, and
concurrent `runWithContext` calls do not leak into each other. `logger.test.ts`: every line
carries `correlationId`/`requestId`; `authorization` and `cardNumber` redacted.

**`@app/config`** — `env.test.ts`: a missing `DATABASE_URL` throws at `initConfig` naming the
variable; `getConfig()` before `initConfig()` throws; documented defaults land.
`aws-clients.test.ts`: with `AWS_ENDPOINT_URL` unset — `endpoint === undefined`,
`credentials === undefined`, `forcePathStyle === false`; with it set — endpoint applied, static
credentials, `forcePathStyle === true`; nothing else differs between the two.
`aws-endpoint-url-only.test.ts`: the §6.6 source-tree grep asserts zero hits.
`secret-refs.test.ts` *(int)*: `secretsmanager://` resolves, a literal passes through.

**`@app/db` — migrations** — `migrate.test.ts` *(int)*: applies in numeric order into a fresh
schema; a second run applies nothing; an edited applied file throws `MigrationChecksumMismatch`; a
failing migration leaves both the schema and `schema_migrations` untouched.
`migrate-concurrent.test.ts` *(int)*: **`Promise.all([migrate(), migrate(), migrate()])`** against
one empty schema applies every migration exactly once with no duplicate-object error escaping.

**`@app/db` — `withTransaction`** — `with-transaction.test.ts` *(int)*: commits on return; rolls
back on throw and the row is absent from a second pool; `AppError` subclasses pass through
unwrapped while others arrive as `TxRolledBack`; `pool.idleCount` recovers on both paths;
`statement_timeout` cancels a `pg_sleep(10)`. `serializable-retry.test.ts` *(int)*: **two
`withTransaction({isolation:'serializable'})` callbacks launched with `Promise.all`** on the same
two rows — both return, at least one reports `tx.attempt > 1`, and the final state reflects both
writes; no sleeps and no sequencing between the calls. `retry-exhaustion.test.ts` *(int)*: a
callback forcing `40001` every attempt throws `SerializationFailure` after exactly `txMaxRetries`
attempts and the pool drains back to idle. `in-doubt.test.ts` *(int)*: a second connection issues
`pg_terminate_backend` while `COMMIT` is in flight — the result is `TxInDoubt`, not
`TxRolledBack`, and no retry was attempted. `nesting.test.ts` *(int)*: nested `withTransaction`
throws `NestedTransactionError`. `tx-nominal.type-test.ts`: a `tsc --noEmit` fixture asserting
`enqueueEvent(getPool(), …)` and `enqueueEvent(await pool.connect(), …)` are **compile errors** —
the compiler is the enforcement mechanism, so the test must be a compile test.

**`@app/outbox`** — `enqueue.test.ts` *(int)*: the row is invisible to a second connection before
commit, present after, and **absent after a rollback** — the test that proves an event can never
outlive a failed ledger write; `correlation_id` populated from ambient context; a malformed type
rejected by the check constraint; an `UPDATE` of `payload` rejected by the immutability trigger.
`publisher-tick.test.ts` *(int)*: claim → publish → mark marks exactly the claimed rows; a publish
failure leaves `published_at IS NULL` with `last_error` and the row is reclaimed after the claim
timeout; `attempts >= maxAttempts` stops selection; the sweep deletes only published rows past
retention. `publisher-concurrent.test.ts` *(int)*: 200 enqueued events and **`Promise.all` of
three concurrent `publisherTick()` calls** — no `event_id` claimed by two ticks in the same round,
and the union of published IDs is the full 200. `at-least-once.test.ts` *(int)*: a publisher that
publishes then throws before marking redelivers a byte-identical `event_id` on the next tick.
`partial-batch.test.ts` — **unit test, stubbed `EventPublisher`**: a `PutEvents` response with
one failed entry marks the nine successes and leaves the failure unpublished. Not *(int)*:
LocalStack does not emulate per-entry PutEvents failures (returns `FailedEntryCount: 0`) nor
enforce the 10-entry limit, so batching and partial-failure handling are proven against a
stubbed response, and the chunking rule gets its own unit test.

**`@app/idempotency`** — `m3-protocol.test.ts` *(int)*: requirements-§M3's four rows, one test
each — missing header `400`; different body `422`; `processing` `409`; completed replays the
stored status and a byte-identical body with `Idempotent-Replay: true`. Plus a 300-character key
→ `400 idempotency_key_invalid`. `m3-race.test.ts` *(int)*: **`Promise.all` of two identical
requests carrying the same `Idempotency-Key`** against a handler that holds a serializable
transaction open for 200 ms — exactly one `200`, exactly one `409`, and the handler body executed
exactly once (asserted on a row count written inside that transaction), repeated 50× so a lucky
interleaving cannot pass by accident. **This is the test M3 exists for.**
`release-on-failure.test.ts` *(int)*: `TxRolledBack` releases the key and an immediate retry with
the same key returns `200`; `TxInDoubt` does **not** release and the retry gets `409`; an
`insufficient_funds` `4xx` is stored and replayed. `principal-scoping.test.ts` *(int)*: the same
key used by two principals — both proceed independently, neither sees the other's response.
`ttl.test.ts` *(int)*: the stored `ttl` equals `createdAt + 172800`.
`store-unavailable.test.ts` *(int)*: a claim failure returns `503` and the handler never runs.

**`@app/auth`** — `jwt.test.ts`: valid token yields the `Principal`; expired, wrong issuer,
tampered payload, `alg: none`, and an RS256-shaped header over an HMAC body all → `401`.
`plugin.test.ts` *(int)*: no token `401`; missing scope `403`; `request.principal` populated
before `idempotent()` runs.

**Stack and `@app/test-support`** — `test-schema.test.ts` *(int)*: `useTestSchema()` yields a
migrated empty schema; parallel workers do not see each other's rows; `truncateAll()` empties
every table but preserves `schema_migrations`; **a row committed inside the suite is visible from
an independently opened pool** — the assertion proving tests are not running inside a rolled-back
outer transaction. `bootstrap.test.ts` *(int)*: `infra:bootstrap` run twice creates the table and
bus once and does not throw the second time. `healthz.test.ts` *(int)*: `200` against a live pool,
`503` once the pool is closed.

---

## 10. Definition of done

1. `npm run infra:up && npm run infra:bootstrap && npm run db:migrate && npm test` succeeds from a
   clean checkout with nothing on the host but Node ≥ 24.12 and Docker.
2. Seven `packages/*` and two `services/*` exist, each exporting exactly §4's surface. No build
   step: Node runs `.ts` directly — type stripping is default since 22.18 and stable in 24.12,
   so no flag appears in any script — and `tsc --noEmit` is clean
   under `strict`, `erasableSyntaxOnly`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`
   and `allowImportingTsExtensions`.
3. `Money` is the only money representation in the repo; no float arithmetic on an amount
   anywhere; overflow throws.
4. `withTransaction` retries `40001`/`40P01`, distinguishes `TxRolledBack` from `TxInDoubt`, and
   throws on nesting — each proven by a genuinely concurrent integration test.
5. `enqueueEvent(pool, …)` is a **compile error**, demonstrated by a checked-in `tsc --noEmit`
   fixture.
6. The M3 race test passes 50 consecutive runs: two concurrent identical requests yield exactly
   one `200`, one `409`, and one handler execution.
7. The idempotency record carries a 48 h `ttl` and a principal-namespaced `pk`.
8. The publisher survives a kill mid-batch and redelivers a stable `event_id`; `outbox_lag` and
   `outbox_poison_total` are exported.
9. The migration runner is idempotent, checksum-guarded, and safe under `Promise.all`.
10. The `AWS_ENDPOINT_URL` check passes: zero `process.env` reads outside
    `packages/config/src/env.ts`, zero `NODE_ENV`/`isLocal` anywhere, and the only local/cloud
    branches are the two `endpoint !== undefined` expressions in §4.2.
11. Compose binds `55433` / `54567` / `56380` / `59201` on `127.0.0.1` and all four services report
    healthy.
12. A downstream split can import `Money` from `@app/core`, `withTransaction` from `@app/db`,
    `enqueueEvent` from `@app/outbox`, `Principal` from `@app/auth` and `idempotent()` from
    `@app/idempotency`, and register a route in `services/api`, without editing any 01 package.

---

## 11. Open questions for the plan

1. **Who issues access tokens?** 01 verifies them and ships `signToken` for tests. Requirements
   §6.2 lists `sessions` in DynamoDB, but no split in manifest §3 claims a session or login
   endpoint. Either 03 takes `POST /v1/sessions` and the `sessions` table as part of onboarding,
   or `signToken` remains the only issuer and `sessions` is dropped as unclaimed scope. Settle it
   in 03's plan; the change to 01 is nil either way.
2. **Where does the degradation ladder's read-only switch live?** Requirements §9 and N5 require
   "read-only — serve cached balances, block new money movement", owned by 13. Enforcing it
   centrally means either a check inside 01's `withTransaction` or a shared preHandler 13 adds to
   `services/api`. 01 ships neither. If 13 wants the `withTransaction` variant, that changes a
   signature twelve splits already import, so it should be decided before 02 is built rather than
   after.

---

## 12. Amendment appendix — review round 1 (2026-07-27)

**This appendix is authoritative: where it conflicts with §1–§11 above, the appendix wins.**
It integrates the Opus plan review (`reviews/iteration-1-opus.md`) and closes the manifest §9
obligations (R7–R12) that §1–§11, written before manifest §9 existed, never absorbed.
`claude-integration-notes.md` records the reasoning per item.

### 12.1 Manifest §9 obligations now owned by 01

- **`users` (R7).** `infra/migrations/0002_users.sql`: `users (id TEXT PK — 'usr_'-prefixed,
  handle TEXT UNIQUE, phone_e164 TEXT UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`
  with CHECKs on id/handle/phone shape. 02 reads it via its `WalletDirectory` port; 03 keys
  KYC tables to `users.id`. `IdPrefix` gains `'usr'`.
- **Roles and grants (R11).** `infra/migrations/0003_roles_grants.sql` creates NOLOGIN roles
  `app_rw`, `read_side_ro`, `notifier_rw`, `wallet_audit_reader`, `wallet_ops`,
  `wallet_recon` (idempotent `DO $$ … duplicate_object $$` guards) and baseline grants;
  later splits grant their own tables in their own migrations. 13 verifies.
- **`@app/clock` (R9).** New package: `interface Clock { now(): Date; nowMs(): number }`,
  `class SystemClock`, `const systemClock`, `class TestClock` (`advance`, `set`). §4.1's
  Clock lines and §4.7's TestClock line are superseded — core no longer exports a clock;
  test-support re-exports `TestClock` from `@app/clock` for convenience.
- **`redis()` (R10).** Added to `@app/config`'s factories: memoized `redis(): RedisClient`
  built from `REDIS_URL` (its own switch — Redis is not AWS and does not consult
  `AWS_ENDPOINT_URL`). 01 does not *use* it; 06 does, in group A.
- **Scope registry (R12).** `@app/auth` exports `SCOPES` (const object) and
  `type Scope = keyof typeof SCOPES`, seeded with §4.4's five plus 06/10's known additions:
  `risk:read`, `risk:write`, `recon:read`, `recon:write`. `requireScopes` takes `Scope`,
  not `string`. Adding a scope = editing this one registry; 13's coverage check reads it.
- **Token issuance (R8), recorded delta.** `signToken`/`verifyToken` in `@app/auth` are the
  system's only issuer — owned by 01, minimally, per R8. No `POST /v1/sessions` ships in 01:
  there is no credential store until 03, and an endpoint minting tokens for whoever asks is
  auth theater. 03's plan decides the login flow on top of the existing primitive.

### 12.2 TxInDoubt carrier (S3)

`@app/idempotency` additionally exports
`setIdempotencyDisposition(req: FastifyRequest, d: 'retain' | 'release'): void`.
The shared error handler (`@app/http`) calls it with `'retain'` when
`err instanceof TxInDoubt`, before serializing. General release rule, binding on every
split's routes: **store** 2xx and deterministic 4xx (except 409/429); **release** 429, 409,
and 5xx — except `TxInDoubt`, which is never released.

### 12.3 Metrics, minimally (S4)

`@app/core` exports a `metrics` module: named counters/gauges
(`counter(name).inc(n?)`, `gauge(name).set(v)`) held in-process and emitted as one
structured log line every 30 s and at shutdown. No prom-client, no `/metrics` route — 13
owns any scrape surface. Named series 01 must emit: `db_pool_wait_ms`, `db_pool_waiting`,
`idempotency_complete_failed`, `outbox_poison_total`, `outbox_lag`. **`outbox_lag` is the
age in ms of the oldest unpublished event** (`min(created_at) WHERE published_at IS NULL`),
sampled every 10th publisher tick — not a per-tick `count(*)`.

### 12.4 DoD 1 corrected (S5)

The clean-checkout sequence is
`npm install && npm run infra:up && npm run infra:bootstrap && npm run db:migrate && npm test`.
`infra:up` copies `.env.example` → `.env` when `.env` is absent. Every script that boots a
process runs Node with `--env-file=.env`. `.env` stays gitignored. `.env.example` ships
working local values for all required vars, including a ≥ 32-char dev
`AUTH_JWT_SECRET`.

### 12.5 §6.6 check, scoped so it can pass (S6)

The grep test scans only `*.ts` under `packages/*/src/**` and `services/*/src/**`, excluding
`packages/config/src/env.ts`. It assembles its needle strings from fragments
(`'NODE' + '_ENV'`) so it never matches itself. ESLint `process.env` ban carries overrides:
`**/*.test.ts`, `**/test/**`, `infra/**`, `vitest.config.ts`.

### 12.6 `event_seq` on the wire (S7, manifest §9.4)

`outbox_events.seq` is selected in the claim `RETURNING`, carried as
`DomainEvent.eventSeq: number`, and published in the EventBridge `Detail` as `eventSeq`.
Semantics, normative for every consumer: **insertion-ordered with gaps; NOT monotonic in
delivery order** (a long transaction's rows publish after later-committed rows). It is valid
as a **per-aggregate** version only because the producing transaction holds the aggregate's
row lock across `enqueueEvent` — 02's fixed-order `FOR UPDATE` provides that; any producer
that doesn't hold the lock cannot claim per-aggregate ordering. `created_at` is transaction
start (`now()` = `transaction_timestamp()`), not commit time.

### 12.7 Replay fidelity (S8)

Replay sets `Content-Type: application/json` explicitly (Fastify would otherwise send a
stored string as `text/plain`); `m3-protocol.test.ts` asserts it. `onSend` completion guards:
non-string payloads (stream/Buffer) are not stored — skipped and counted in
`idempotency_complete_failed`; a > 64 KB body takes the same path **by design** (response
sent, key left `processing`, metric). Route authors on keyed routes must never
`reply.hijack()` or write `reply.raw`.

### 12.8 Request decoration typing (S9)

Module augmentations, part of the public surface:
`principal: Principal | null` (§4.4 supersedes `principal?: Principal`) and
`idempotency: IdempotencyContext | null` where
`IdempotencyContext = { pk: string; requestId: string; disposition?: 'retain' | 'release' }`.
Both decorated `null` per Fastify v5; `requireAuth` narrows.

### 12.9 `@app/http` (S10)

New package owning `buildServer(opts?: { routes?: FastifyPluginAsync }): FastifyInstance`,
`requestContextPlugin`, the §5.1 error handler, and `/healthz`. `services/api` becomes
`initConfig → buildServer(routes).listen(PORT)`. `useTestServer` calls the same
`buildServer` — tests assert against the production envelope by construction. Package count:
**nine** `packages/*`, two `services/*` (supersedes DoD 2's "seven").

### 12.10 Context propagation mechanism (S11)

`requestContextPlugin` uses `AsyncLocalStorage.enterWith(ctx)` inside a **non-async**
`onRequest` hook (an async hook's `run()` scope dies with the hook). New integration
assertion: `currentContext()` is populated in the handler, inside `withTransaction`'s
callback, and in `onSend`.

### 12.11 Migration runner fixes (S12)

Advisory lock is two-arg: `pg_advisory_lock(4919170001, hashtext(current_schema))` — schema
runs don't contend globally. The migration connection runs `SET statement_timeout = 0`.
`/healthz` uses a per-query 1 s timeout, not the pool default. `.gitattributes` pins
`*.sql text eol=lf` (checksums are over bytes). `SET search_path TO <schema>, public`.

### 12.12 `canonicalJson` edge rules (S13)

`bodyHash(undefined) === bodyHash(null)` (absent body ≡ null body). `undefined` in arrays
serializes as `null` (JSON semantics). `toJSON` honored before key sorting (Dates become ISO
strings). `-0` normalizes to `0`. `BigInt`, `Map`, `Set`, functions, symbols throw. Sort
comparison is by UTF-16 code unit including non-BMP keys (test case required).

### 12.13 5xx messages never reach the wire (S14)

`toErrorBody` emits a fixed generic message for any error with `httpStatus >= 500`,
regardless of class — `TxRolledBack`/`TxInDoubt` causes carry pg constraint names. The real
message goes to the log only. Companion contract: an `AppError` message is client-visible by
definition; never construct one from a driver error string.

### 12.14 Test mechanisms pinned (S16)

Outbox reclaim/at-least-once suites run with `OUTBOX_CLAIM_TIMEOUT_MS=100` via
`resetConfig`, which **also disposes memoized AWS clients and the Redis client** (else a
table/endpoint change doesn't take). `store-unavailable.test.ts` points `IDEMPOTENCY_TABLE`
at a nonexistent table. §5.2 gains a row: DynamoDB unavailable at claim → `503`
`idempotency_store_unavailable`, `Retry-After: 1`, handler never runs.

### 12.15 Money semantics pinned (S18)

`percentOfBps` **truncates toward zero** (not floor — they differ for negatives, and refund
fee legs are negative; negative-amount test required). `allocate(a, weights)`: requires
`a ≥ 0`, weights nonnegative safe integers with at least one positive, else `MoneyError`;
largest-remainder method with **earliest-index tie-break**; result always sums exactly to
`a`.

### 12.16 Ingress hardening (S19)

`verifyToken` validates `sub` against `^[a-z]{2,3}_[0-9a-z]{16}$` (a `#` in a forged sub
would collide the idempotency `pk` namespace). `initConfig` rejects `AUTH_JWT_SECRET`
shorter than 32 chars. Inbound `X-Correlation-Id` must match `^[A-Za-z0-9_.:-]{1,64}$` or a
fresh ID is minted instead. `outbox_events.correlation_id` gains `CHECK (length(…) <= 64)`.

### 12.17 Research corrections promoted to amendments (S20)

Binding, superseding §4.2/§6.1/§6.4 inline text: `statement_timeout` and
`idle_in_transaction_session_timeout` are **Pool config options** (pg ≥ 8.20), not
`connect`-event `SET`s; test-schema `search_path` is passed via the **config-object
`options`** field, never the URL form.

### 12.18 DoD updated

DoD 1 per §12.4. DoD 2: **nine** packages, two services. DoD 8: metrics per §12.3. DoD 12
is discharged by a concrete fixture test that imports the five primitives and registers a
route through `buildServer`. The M3 50× requirement is both an in-test loop and 50
consecutive suite invocations (`npm run test:m3`) at the final audit.
