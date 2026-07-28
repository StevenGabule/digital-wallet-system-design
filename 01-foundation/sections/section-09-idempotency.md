# Section 09 — `@app/idempotency` (Plan Stage I)

## Overview

Build `@app/idempotency`: the M3 protocol that makes money-moving POSTs idempotent under concurrency. States: **absent → processing → completed**. `processing` exists for exactly one reason — a retry arriving while the first attempt is still inside its database transaction must be turned away (`409`), not raced into the ledger. This is non-negotiable 3 of the whole project, and the section's gate is the test M3 exists for: two identical concurrent requests → exactly one `200`, one `409`, one handler execution.

Deliverables:

1. **`dynamoIdempotencyStore()`** — conditional-write claim (`PutItem` + `attribute_not_exists(pk)` + `ReturnValuesOnConditionCheckFailure: 'ALL_OLD'`), `requestId`-guarded `complete`/`release`, `get` for tooling.
2. **`idempotent()`** — the preHandler implementing spec §5.2's status table, including the `503 idempotency_store_unavailable` row.
3. **`onSend` completion** — stores or releases per the §12.2 disposition rule; replay-fidelity guards per §12.7.
4. **`setIdempotencyDisposition`** + the `idempotency: IdempotencyContext | null` request augmentation (§12.2, §12.8).
5. The seven Stage-I integration suites, including **`m3-race.test.ts`** with its in-test ×50 loop.

**Dependencies (must exist before starting):**

- **section-04**: `infra/bootstrap.ts` (the `IdempotencyKeys` table shape) and `useTestDynamoTable()` in `@app/test-support` (per-suite Dynamo table; `resetConfig` re-points `IDEMPOTENCY_TABLE`). LocalStack **≥ 4.0 is mandatory** — `ReturnValuesOnConditionCheckFailure` silently no-ops on 3.x (the stack pins `localstack/localstack:4.14`).
- **section-08**: `@app/http`'s `buildServer` envelope, the §5.1 error handler, `requestContextPlugin`, registered `authPlugin`; test-support's `useTestServer`, `authHeader(p?)`, `idempotencyHeader(key?)`.
- Indirectly: section-07 (`requireAuth`, `Principal`, `signToken`), section-05 (`withTransaction`, `TxRolledBack`/`TxInDoubt`, `useTestSchema`), section-03 (`getConfig().idempotency.tableName`, `dynamoDoc()`, `resetConfig` disposing memoized clients per §12.14), section-02 (`bodyHash`, `currentContext`, `AppError` family, `metrics`).

**Blocks:** section-10 (final audit: `npm run test:m3` 50 consecutive invocations; DoD 12 fixture imports `idempotent()`).

**Normative sources:** spec §3.3 (table shape), §4.5 (surface), §5.2 (status table), §5.3 (preHandler order), §6.2 (mechanism), §8 rows 6–10 (failure modes), amended by §12.2 (disposition), §12.7 (replay fidelity), §12.8 (decoration typing), §12.14 (store-unavailable row + resetConfig disposal), §12.16 (`sub` grammar upstream), §12.18 (M3 50× is both an in-test loop and 50 consecutive invocations). **§12 outranks §1–§11.** Signatures are byte-for-byte — twelve later splits were specced against them.

---

## Background you need

### The DynamoDB record (spec §3.3)

`IdempotencyKeys`: `KeySchema` `pk` (HASH, S), `PAY_PER_REQUEST`, TTL on `ttl`, no GSIs (the container is section-04's job; the attributes are this section's).

| Attribute | Type | When | Meaning |
|---|---|---|---|
| `pk` | S | always | `"{principal.userId}#{Idempotency-Key}"` |
| `status` | S | always | `processing` \| `completed` |
| `bodyHash` | S | always | `sha256Hex(canonicalJson(body))` — `@app/core`'s `bodyHash` |
| `method`, `path` | S | always | compared on replay |
| `principalId` | S | always | defence in depth; asserted equal to the caller |
| `requestId` | S | always | the attempt owning the record; guards `complete`/`release` |
| `statusCode` | N | completed | stored response status |
| `response` | S | completed | serialized JSON body, asserted ≤ 64 KB |
| `createdAt`, `completedAt` | N | always / completed | epoch seconds |
| `ttl` | N | always | `createdAt + 172800` (48 h — a **constant**, `IDEMPOTENCY_TTL_SECONDS = 172_800`, never an env var) |

**Why `pk` is namespaced by `userId`** (this refines requirements' "pk = the client key"): an unscoped key space lets one user's key collide with another's, and the collision's failure mode is replaying user A's stored response body to user B — a cross-account data leak. The namespace removes it by construction. Upstream guard: `verifyToken` (section-07) rejects any `sub` failing `^[a-z]{2,3}_[0-9a-z]{16}$`, so a forged `#` in a sub can never split the `pk`.

### The status table `idempotent()` contributes (§5.2 as amended by §12.14)

Mounted on every money-moving POST in later splits; it adds no path and no body.

| Condition | Status | `error.code` |
|---|---|---|
| `Idempotency-Key` absent | `400` | `idempotency_key_required` |
| Key not 1–255 printable ASCII (`^[\x20-\x7E]{1,255}$`) | `400` | `idempotency_key_invalid` |
| Key exists; `bodyHash`, `method`, `path` **or** `principalId` differs | `422` | `idempotency_key_reused_with_different_body` — uniform response for all four variants; the key space must not be an existence oracle |
| Key exists, `status = processing` | `409` | `request_still_processing`, `Retry-After: 1` |
| Key exists, `status = completed` | stored `statusCode` | — stored body replayed verbatim + `Idempotent-Replay: true` + `Content-Type: application/json` (§12.7) |
| Serialization retries exhausted (handler threw `SerializationFailure`) | `503` | `write_conflict`, `Retry-After: 1`; key released so the same key retries cleanly |
| DynamoDB unavailable at claim | `503` | `idempotency_store_unavailable`, `Retry-After: 1`, **handler never runs** (§12.14; failure-mode row 10: fails closed, nothing moves without a key) |

### The completion/release rule (§6.2 table as generalized by §12.2)

Binding on every split's routes: **store** 2xx and deterministic 4xx (except 409/429); **release** 409, 429, and 5xx — **except `TxInDoubt`, which is never released** (the money may have moved; a stuck key is recoverable, a double-post is not). A hard crash between claim and completion leaves the key `processing` until the 48 h TTL; every retry gets `409`. That is the **deliberate, accepted v1 simplification** — safe, bounded, inspectable by `pk`. Do not add a lease/takeover mechanism; §6.2 names why it is unsound before ledger `ref_id` derivation exists.

`withTransaction`'s serialization retries happen *inside* the claimed window — a `40001` storm never releases and re-claims the key; it just takes longer.

### preHandler order (§5.3 — a contract, not a convention)

```
requestContextPlugin → authPlugin → requireScopes(…) → [03: requireKycApproved] → idempotent() → handler
```

`idempotent()` runs after auth because `pk` needs `principal.userId`. Being a preHandler (after body parsing and schema validation), a malformed body is rejected `400` before any key is claimed, so the client can fix the payload and retry with the same key.

---

## Tests first (write these, watch them fail, then implement)

All *(int)*, against the live Compose stack, composed from **`useTestServer`** (registers test routes through the production `buildServer` envelope — auth plugin, error handler, context plugin all real) + **`useTestDynamoTable`** (per-suite table; its `beforeAll` `resetConfig` re-points `IDEMPOTENCY_TABLE`, which works because §12.14's `resetConfig` disposes the memoized Dynamo client). Suites whose handlers touch Postgres also use `useTestSchema`. Build requests with `authHeader()` and `idempotencyHeader()`; sign distinct principals with `signToken` where needed. Place files under `packages/idempotency/test/` in the vitest integration project.

A shared pattern: most suites register a small money-moving-shaped test route (`POST`) whose handler records that it ran (an inserted row or a counter the test can assert on) — "handler never ran" must always be asserted positively, never inferred from status codes alone.

### `m3-protocol.test.ts` *(int)*

Requirements-M3's four rows, one test each, plus key-shape:

- **Missing header → `400 idempotency_key_required`.**
- **Same key, different body → `422 idempotency_key_reused_with_different_body`** — and the method/path/principal variants: same key with a different route path, and with a different principal-vs-stored mismatch surface the **same response body in all four cases** (assert the envelopes are identical across variants — no hint which attribute differed).
- **Key in `processing` → `409 request_still_processing` with `Retry-After: 1`.** (Seed the state via the store directly, or a slow in-flight handler.)
- **Completed key replays**: stored `statusCode`, **byte-identical body** (compare raw payload strings), `Idempotent-Replay: true`, and — asserted explicitly per §12.7 — **`Content-Type: application/json`**.
- **300-character key → `400 idempotency_key_invalid`.**

### `m3-race.test.ts` *(int)* — THE test

The route handler holds a claimed window open the honest way: inside `withTransaction({ isolation: 'serializable' })`, `INSERT` a row into a per-suite table, then `await tx.query('SELECT pg_sleep(0.2)')` — a database await, legal inside the callback (a `setTimeout` would violate the no-external-await rule), then return a JSON body.

- **Test (looped ×50 in-test, fresh `Idempotency-Key` per iteration):** `Promise.all` of two identical requests (same key, body, auth) → the two statuses are exactly `{200, 409}`; the row count written by the handler for that iteration is exactly **1** (the row-count assertion is the "handler body executed once" proof).
- **Then a third request** with a completed iteration's key → replays the stored `200` with `Idempotent-Replay: true`.

Practicalities: 50 iterations × 200 ms of `pg_sleep` needs a raised per-test timeout (vitest defaults are too small — set `testTimeout` for this suite). The suite must be self-contained and re-runnable: section-10's `npm run test:m3` (scaffolded in section-01) invokes this suite 50 consecutive times; confirm the script's filter actually matches this file and fix the script if the scaffold's guess was wrong.

### `release-on-failure.test.ts` *(int)*

Three routes (or one route with switchable behavior), exercising §12.2's disposition path end-to-end through the real error handler:

- **`TxRolledBack` releases the key**: handler throws inside `withTransaction` (non-AppError → `TxRolledBack` → wire `500`); an **immediate same-key retry succeeds** (`200`) — proving `release` happened.
- **`TxInDoubt` does NOT release**: handler throws `TxInDoubt` (constructing/throwing the class directly is legitimate here — the deterministic in-doubt *production* was proven in section-05; this suite tests the middleware's reaction). Retry with the same key → `409`. This passes only if section-08's error handler really calls `setIdempotencyDisposition(req, 'retain')` — this is the wiring test.
- **Deterministic 4xx stored and replayed**: handler throws an `insufficient_funds`-shaped `AppError` (`httpStatus: 422` or similar 4xx, not 409/429); first response is the 4xx; same-key retry **replays the same 4xx** with `Idempotent-Replay: true`.

### `principal-scoping.test.ts` *(int)*

- **Same key, two principals** (two `signToken`ed users): both requests proceed independently (two handler executions), and neither response is the other's — the `pk` namespace in action (DoD 7).

### `ttl.test.ts` *(int)*

- **Stored `ttl === createdAt + 172800`** — read the record via the store's `get(pk)` (or the SDK) and assert the attribute arithmetic only. **Never wait for expiry**: LocalStack's TTL sweep is ~60-minute; the attribute is the contract.

### `store-unavailable.test.ts` *(int)*

- **Nonexistent table → `503 idempotency_store_unavailable`**, `Retry-After: 1`, and **the handler never runs** (assert the side-effect marker is absent). Point `IDEMPOTENCY_TABLE` at a table that does not exist via `resetConfig` (§12.14 — the disposal of the memoized Dynamo client is what makes the override take). Restore config after (own suite or careful ordering so it can't poison siblings).

### `prehandler-order.test.ts` *(int)*

The ordering case moved here from Stage G, now that both halves exist:

- **`request.principal` is populated before `idempotent()` runs.** Two workable assertions (do at least the first): (a) a request without a token to an `idempotent()`-wrapped route → `401` from the auth layer and **no record is claimed** (store `get` finds nothing — a key must not be burned by an unauthenticated probe); (b) an authenticated request's stored record carries `principalId === userId` and a `pk` beginning `"{userId}#"` — only possible if the principal existed when `idempotent()` built the `pk`.

---

## Public surface (byte-for-byte — §4.5, §12.2, §12.8)

`packages/idempotency/src/index.ts` exports exactly:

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

// §12.2
export function setIdempotencyDisposition(req: FastifyRequest, d: 'retain' | 'release'): void;

// §12.8 — module augmentation, part of the public surface
export type IdempotencyContext = { pk: string; requestId: string; disposition?: 'retain' | 'release' };
declare module 'fastify' { interface FastifyRequest { idempotency: IdempotencyContext | null } }
```

(`IdempotencyContext`'s exact §12.8 shape is given inline in the amendment; the augmentation is decorated `null` per Fastify v5.)

---

## Implementation details

### Files

```
packages/idempotency/
  package.json          # exists from scaffold; deps: @app/core, @app/config, @app/auth,
                        # fastify (^5.10.0), @aws-sdk/client-dynamodb, @aws-sdk/lib-dynamodb,
                        # @aws-sdk/util-dynamodb; "type": "module", "exports": { ".": "./src/index.ts" }
  src/
    index.ts            # re-export surface + module augmentation
    store.ts            # dynamoIdempotencyStore, IDEMPOTENCY_TTL_SECONDS
    middleware.ts       # idempotent(), the onSend completion, setIdempotencyDisposition
  test/                 # the seven suites above
```

(Internal file split is free; the export surface is not. `@app/http` is *not* a dependency of this package — the fastify types suffice; the reverse import, http → idempotency, is the §12.2 wiring.)

### `dynamoIdempotencyStore()` (`src/store.ts`)

All calls go through `dynamoDoc()` from `@app/config` and `getConfig().idempotency.tableName`, **read lazily inside each method** — never captured at construction/module scope, or `resetConfig`'s client disposal and table re-point (§12.14) silently don't take and `useTestDynamoTable`/`store-unavailable` break.

- **`claim(r)`** — a single conditional write, so there is no read-then-write window to lose (§6.2, verbatim shape):

  ```ts
  PutItem { TableName: config.idempotency.tableName,
            Item: { pk, status: 'processing', bodyHash, method, path, principalId, requestId,
                    createdAt, ttl: createdAt + 172_800 },
            ConditionExpression: 'attribute_not_exists(pk)',
            ReturnValuesOnConditionCheckFailure: 'ALL_OLD' }
  ```

  On success → `{ outcome: 'claimed' }`. On `ConditionalCheckFailedException`, the existing item arrives **in the exception** — no second round trip, and the conflict branch cannot observe a different item than the one that beat it. *SDK caution to verify at implementation time:* even through `DynamoDBDocumentClient`, the exception's `Item` is typically a raw AttributeValue map (exception payloads are not translated) — unmarshall it (`@aws-sdk/util-dynamodb`) before shaping the `IdempotencyRecord`. Any *other* SDK error propagates untouched — classification into the 503 is the middleware's job.
- **`complete(pk, requestId, statusCode, response)`** — `UpdateItem` setting `status = 'completed'`, `statusCode`, `response`, `completedAt`, with `ConditionExpression: '#s = :processing AND requestId = :rid'`. The `requestId` guard means a slow, superseded attempt can never overwrite a newer attempt's record.
- **`release(pk, requestId)`** — `DeleteItem` under the same condition.
- **`get(pk)`** — plain `GetItem`, tests/tooling only.

`exactOptionalPropertyTypes` is on: build items and `IdempotencyRecord`s with conditional spread for the completed-only fields, never explicit `undefined`.

### `idempotent()` preHandler (`src/middleware.ts`)

Follow §6.2's pseudocode exactly:

```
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

Mechanics and decisions:

- `requestId` and timestamps come from ambient context (`currentContext().requestId` — section-08's `requestContextPlugin` guarantees it's populated in preHandlers) and epoch **seconds**. `path` should be the route path, stable across replays.
- The 400/422/409 rejections throw `AppError` with the exact `code`/`httpStatus` from §5.2 (the base `AppError` constructor takes both; the fixed-code subclasses like `ValidationError` carry the wrong codes — don't use them here). For the two rows needing `Retry-After: 1`, set `reply.header('Retry-After', '1')` before throwing — the section-08 error handler serializes the envelope and the header survives. Keep the 422 body identical across all four mismatch variants.
- **Replay** (§12.7): send the stored `response` string as-is (byte-identical — never re-parse/re-serialize), with `Idempotent-Replay: true` and an explicit `Content-Type: application/json` — Fastify would otherwise send a stored string as `text/plain`.
- **Store failure at claim** (§12.14, failure-mode 10): any store error that isn't the conditional-check conflict → `503` with code `idempotency_store_unavailable`, `Retry-After: 1`. Throwing from the preHandler means **the handler never runs** — fails closed; no ledger work without a key.
- On `claimed`, assign `req.idempotency = { pk, requestId: ctx.requestId }` and register the completion `onSend` (see below). Requests that were rejected or replayed leave `req.idempotency` as `null` — which is exactly what makes the completion hook a no-op for them (a conflicting 409's response must never release the *other* attempt's claim; the `requestId` condition is the second fence).

### `onSend` completion (`src/middleware.ts`)

Runs where the final `statusCode` and serialized payload are known. Scope it to keyed routes — the clean mechanism is `idempotent()` acting only through the request it claimed: a server-level `onSend` (registered by section-08's envelope, or a route-config hook added alongside the preHandler — align with how section-08 structured hooks) that immediately returns when `req.idempotency` is `null`.

Decision procedure, in order:

1. **Already-recorded flag**: `onSend` can be re-invoked (an error thrown later in the send pipeline re-enters it). Keep a per-request boolean on the `IdempotencyContext`; if set, do nothing. Set it before awaiting the store call.
2. **Disposition override**: if `req.idempotency.disposition === 'retain'` (set by the error handler on `TxInDoubt` — §12.2), do **nothing**: not completed, not released; the key stays `processing` until TTL. Never released, by design.
3. **Store** (2xx, and 4xx except 409/429): payload guards first (§12.7) — if the payload is **not a string** (stream/Buffer; a route author used `reply.hijack()`/`reply.raw`, which is forbidden on keyed routes) or is **> 64 KB**, skip completion, increment `idempotency_complete_failed`, and let the response go out — key left `processing` **by design**. Otherwise `store.complete(pk, requestId, statusCode, payload)`.
4. **Release** (409, 429, and 5xx without a `retain` disposition — covers `SerializationFailure`'s `503 write_conflict` and `TxRolledBack`'s `500`): `store.release(pk, requestId)`.
5. **Any store failure here** (complete *or* release): the response is **still sent**, the key is **not** released — log at `error`, increment `@app/core`'s `metrics` counter `idempotency_complete_failed`, and never throw out of `onSend`. The money may have moved; a stuck key is recoverable, a double-post is not (failure-mode 9: the safe direction).

### `setIdempotencyDisposition` and the request decoration — integration points with section-08

- `setIdempotencyDisposition(req, d)` writes `d` into `req.idempotency.disposition` when `req.idempotency` is non-null; no-op otherwise (an unkeyed route can hit `TxInDoubt` too).
- **§12.2 wiring, normative:** `@app/http`'s shared error handler calls `setIdempotencyDisposition(req, 'retain')` when `err instanceof TxInDoubt`, before serializing. Section-08 was planned to include this call; because `@app/idempotency` didn't exist yet when 08 was built, it may have shipped the call stubbed, commented, or deferred. **Resolve it now**: `@app/http` imports the real function from `@app/idempotency` (this import direction is legal — idempotency does not import http, so there is no cycle), and `release-on-failure.test.ts`'s TxInDoubt case proves the wiring end-to-end.
- **Runtime decoration**: §12.8 requires `idempotency` decorated `null` per Fastify v5 (`decorateRequest('idempotency', null)` — reference-type defaults are forbidden). The decoration must exist on every server instance; if section-08's `buildServer` did not already decorate it, add it there now (smallest possible edit), keeping the *type* augmentation in `@app/idempotency`'s index.

### Cross-cutting rules in force

- No build step; relative imports carry `.ts`; `import type` for type-only imports (`FastifyRequest`, `preHandlerHookHandler`, SDK types) — `verbatimModuleSyntax`.
- No `process.env` anywhere in `packages/idempotency/src/**` (ESLint; config is the single reader) and no literal endpoints (`localhost:4566` etc. — the §6.6 grep test in section-10 scans this package).
- `erasableSyntaxOnly` (no enums), `strict`, `noUncheckedIndexedAccess` (header access yields `string | string[] | undefined` — normalize and guard; a `string[]` header is not a valid key).
- Nothing non-database awaits inside `withTransaction` callbacks (relevant to the race test's handler).
- Integration isolation: per-suite Dynamo table + per-suite schema; never rollback isolation.

## Out of scope for this section (reference only)

- `npm run test:m3` 50-consecutive-invocation audit, the §6.6 grep test, and the DoD 12 fixture — section-10 (this section must leave the race suite green and the `test:m3` script pointing at it).
- `buildServer`, error handler, `useTestServer`/`authHeader`/`idempotencyHeader` construction — section-08 (only the two named integration edits — disposition call and `idempotency` decoration — are touched here, and only if 08 left them open).
- Table/bus creation and `useTestDynamoTable` internals — section-04.
- Mounting `idempotent()` on real money routes (`/v1/topups` …) — later splits; 01 ships the middleware and its proof, not the routes.

## AS BUILT (post-implementation)

`npm run verify` green: **447 tests** repo-wide, 31 integration in this package across nine
suites. The M3 gate passes: 50 in-test iterations, each exactly one 200 / one 409 / one row
written by the handler.

```
packages/idempotency/src/{store,middleware,index}.ts
packages/idempotency/test/{m3-race,m3-protocol,release-on-failure,principal-scoping,
                           ttl,store-unavailable,prehandler-order,
                           completion-rules,resource-identity}.int.test.ts
```

§12.2 wiring resolved as the plan directs: `@app/http` imports the real
`setIdempotencyDisposition`, `buildServer` decorates `idempotency` null and registers the
completion `onSend`. `release-on-failure`'s TxInDoubt case proves it end to end.

### A reproducible double-spend

The plan's §5.2 rule is "release 409, 429 and 5xx, except TxInDoubt". Implemented literally,
that reads the decision off a **status code, which carries no information about whether the
handler's transaction committed**. Reproduced against the real stack with a
`preSerialization` hook that throws after the handler returned:

```
first  status: 500 | handler runs: 1
record after first: GONE (released)
retry  status: 500 | handler runs: 2      >>> DOUBLE EXECUTION
```

The ledger would have moved twice. Fixed by narrowing the rule: `onSend` releases only for
409/429 or a 5xx the error handler explicitly marked `'release'`, and the handler marks
`'release'` only for `TxRolledBack` and `SerializationFailure` — the two errors *known* to
have rolled back. Every outcome the §5.2 table names is preserved; an unclassified 5xx now
retains and logs, which is the direction §6.2 explicitly prefers ("a stuck key is
recoverable, a double-post is not").

### Two more that later splits would have inherited

- **`path` was the route PATTERN.** `routeOptions.url` is identical for
  `/wallets/wlt_A/transfers` and `/wallets/wlt_B/transfers` and drops the query string, so the
  same key and body against a *different wallet* would have been replayed the first wallet's
  response — a transfer the caller never requested, reported as a 200. Now the resolved
  `request.url`, which turns it into §5.2's path-mismatch row (422). Invisible to every
  original test because all test routes were static.
- **A malformed record fabricated a success.** `existing.statusCode ?? 200` /
  `existing.response ?? ''` turned a corrupt `completed` record into a 200 with an empty body
  on a money-moving POST. `toRecord` compounded it — `String(undefined)` yields `"undefined"`
  and any unrecognized status mapped to `processing`, a silent 48-hour wedge.

### Other fixes

A 2 s deadline on the completion write (a wedged store could hold an already-committed money
response indefinitely); duplicate `Idempotency-Key` headers rejected (Node joins them with
`", "`, producing a **different pk** — an intermediary dropping one would execute twice);
`ConditionalCheckFailedException` matched by name as well as instanceof (a duplicated SDK copy
would degrade every key conflict from a safe 409 into a 503 outage); `idempotent()` now fails
loudly if the completion hook is absent rather than wedging keys; `hookTimeout` raised so the
M3 gate cannot fail on table creation.

### What the original tests were not covering

Deleting the payload guards, or the onSend re-entry guard, passed all seven original suites.
The §5.2 `SerializationFailure → 503 write_conflict + released` row had no test at all. Two
new suites close those, plus the 429 branch and the resource-identity case.

Six defences are mutation-checked: the release rule, resource identity, the conditional
claim, the retain path, the pk namespace, and failing closed on store-unavailable.

### Deviations / accepted

| Decision | Rationale |
|---|---|
| §5.2's "release 5xx" narrowed to "release *known-rolled-back* 5xx". | The table frames the decision on status codes. Every named outcome is preserved; only the unclassified 5xx changes, in the direction §6.2 prefers. |
| `path` is the resolved url, not the route path. | Equally stable for an identical replay, strictly more discriminating. |
| The completion hook runs at root scope, so a later payload-transforming `onSend` would break §12.7. | Not expressible otherwise in Fastify's encapsulation model. Recorded as a constraint on keyed routes, the same class as the `reply.hijack()` ban. |
| The `principalId` mismatch branch stays untested. | Unreachable by construction (a different principal gets a different pk); kept as defence-in-depth against a future pk change. |

### Hand-offs discharged from section 08

- The principal fold-in now has an end-to-end proof: `prehandler-order` asserts
  `current_setting('wallet.principal_id')` inside `withTransaction` equals the authenticated
  user (§6.1). Deleting `buildServer`'s fold-in fails it.

## Gate (definition of done for this section)

All seven suites green against the live stack: `m3-protocol` (incl. replay Content-Type), **`m3-race`** (one 200 / one 409 / one execution, in-test ×50, third-request replay), `release-on-failure` (release / retain / stored-4xx via the disposition path), `principal-scoping`, `ttl` (attribute-only), `store-unavailable` (503, handler never ran), `prehandler-order`. Full `npm run verify` (typecheck && lint && test, sequential) green. This discharges DoD 6 (pending section-10's 50-consecutive re-run) and DoD 7 (48 h `ttl`, principal-namespaced `pk`). One commit, stage letter **I** in the message.