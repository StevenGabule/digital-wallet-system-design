# Section 08 — `@app/http` + `services/api` (Plan Stage H)

## Overview

Build `@app/http`, the server envelope every route in the system runs inside, and `services/api`, the thin production entrypoint. The package exists as its own unit (amendment §12.9) specifically to kill the test-support ↔ services dependency cycle: `useTestServer` and `services/api` both call the same `buildServer` factory, so tests assert against the production envelope **by construction**, not by imitation.

Deliverables:

- **`buildServer(opts?)`** — Fastify v5 factory: `requestContextPlugin` → `authPlugin` → routes, the shared §5.1 error handler, `/healthz`, `bodyLimit` and (via the caller) `PORT` wired from config.
- **`requestContextPlugin`** — correlation/request-ID ingress on `AsyncLocalStorage`, using `enterWith` inside a **non-async** `onRequest` hook (amendment §12.10 — this exact mechanism, no other).
- **The §5.1 error handler** — `AppError` mapping, Ajv/`FST_ERR_VALIDATION` → 400, generic-message rule for every 5xx (§12.13), and the `TxInDoubt` → retain-disposition write (§12.2).
- **`GET /healthz`** — the one route 01 owns; `SELECT 1` with a per-query 1 s timeout (§12.11).
- **`services/api`** — `initConfig → buildServer(routes).listen(PORT)`. Nothing else.
- **test-support additions** — `useTestServer`, `authHeader`, `idempotencyHeader`.
- **The ALS context-propagation integration test** — the test that catches a broken Fastify↔ALS wiring that core's unit tests cannot see.

**Dependencies:** section-01 (scaffold: `packages/http/` + `services/api/` skeletons, vitest unit/integration projects, ESLint config, Compose stack), section-02 (`@app/core`: `AppError` family, `toErrorBody`, `newId`, `RequestContext`, `runWithContext`/`currentContext`/`correlationId`, the extra `enterWithContext(ctx)` export core added for exactly this section, `log`), section-03 (`@app/config`: `getConfig().http` — `port`, `bodyLimitBytes`; `initConfig`/`resetConfig`), section-05 (`@app/db`: `getPool`, `closePool`, `withTransaction`, `TxInDoubt`, `SerializationFailure`; test-support `useTestSchema` exists), section-07 (`@app/auth`: `authPlugin`, `signToken`, `Principal`).

**Blocks:** section-09 (`idempotent()` mounts inside this envelope; its tests use `useTestServer`). **May run in parallel with** section-06 (outbox).

**Normative sources:** spec §5.1, §6.5, amended by §12.2 (TxInDoubt disposition), §12.8 (decoration typing), §12.9 (`@app/http` package), §12.10 (ALS mechanism), §12.11 (healthz per-query timeout), §12.13 (5xx generic message), §12.16 (correlation-id ingress validation). §12 outranks §1–§11 where they conflict. Spec signatures are **byte-for-byte** — twelve later splits were specced against them.

---

## Tests first (write these, watch them fail, then implement)

All three suites are *(int)* — they run against the live Compose stack (`npm run infra:up` first; Postgres is the only service these need). All go through `useTestServer` (build it early in this section — it is both a deliverable and the test harness). Real HTTP requests against `url` (fetch) or `app.inject` — either works; the envelope, headers, and status codes are what's asserted.

### `packages/http/test/healthz.test.ts` *(int)* — **isolated suite**

The 503 case closes the shared pool, which would poison any sibling test file sharing the process — so this file is its own suite and **re-initializes the pool when done** (`closePool()` clears the memo; the next `getPool()` lazily rebuilds — section-05 built that seam).

- Test: `GET /healthz` → `200 {"status":"ok"}` with a live pool.
- Test: after `closePool()` (and without re-init), `GET /healthz` → `503 {"status":"degraded"}`. Then restore the pool for any following case.
- Test: the 1 s per-query timeout is honored — make `SELECT 1` unable to answer within 1 s (e.g. check out every pool connection and hold each on `pg_sleep`, so the health query queues past the deadline) and assert `503` arrives in ~1 s, not after the sleeps finish. Release the held clients in a `finally`.

### `packages/http/test/envelope.test.ts` *(int)*

Register throwaway routes via `buildServer({ routes })` / `useTestServer(routes)` to provoke each branch:

- Test: a route throwing an `AppError` subclass (e.g. `ConflictError` with a custom code) → its own `httpStatus` and `code` in the §5.1 envelope: `{ error: { code, message, correlationId, details? } }`.
- Test: a route with a body JSON Schema (full schema — v5 requires `type`), invalid body → `400` `invalid_request` with the Ajv path in `details`. (Fastify raises `FST_ERR_VALIDATION` with `err.validation`; the handler maps it.)
- Test: a route throwing `new Error("secret pg detail")` → `500` `internal_error` with the **fixed generic message**; the string `"secret pg detail"` appears nowhere in the response body; the real message is logged (assert via an injectable log destination or spy — core's logger allows a test destination).
- Test: `X-Correlation-Id` echoed — send a valid inbound id (matches `^[A-Za-z0-9_.:-]{1,64}$`), assert the response header carries it back, on success **and** error responses.
- Test: an **invalid** inbound correlation id (illegal chars, or > 64 chars) is not echoed — the response carries a freshly minted `req_…` id instead (§12.16).
- Recommended (latitude): a route that pre-sets `(req as any).idempotency = { pk: 'x', requestId: 'y' }` in a preHandler then throws `TxInDoubt` → assert `disposition === 'retain'` was written onto that object. The full behavioral proof is section-09's `release-on-failure.test.ts`; this just pins the handler's write.

### `packages/http/test/context-propagation.test.ts` *(int)* — **the ALS wiring test (§12.10)**

Core's own context tests can pass while the Fastify wiring is completely broken (an async `onRequest` hook's `run()` scope dies with the hook). This test is what catches it.

- Test: one request through a route that records `currentContext()` at three points — (1) inside the handler, (2) inside a `withTransaction(async (tx) => …)` callback the handler opens, (3) inside an `onSend` hook — all three are defined, all three carry the **same** `correlationId`/`requestId`, and the `correlationId` matches the response's `X-Correlation-Id` header. (`withTransaction` here needs only a working database — plain `SELECT 1` inside the callback is enough.)
- Test (recommended): two concurrent requests get distinct `requestId`s with no cross-leak — each response/handler capture sees only its own context.

---

## Public surface (§12.9 as amended)

`packages/http/src/index.ts` exports:

```ts
export function buildServer(opts?: { routes?: FastifyPluginAsync }): FastifyInstance;
export const requestContextPlugin: /* Fastify plugin */;
```

The §5.1 error handler and `/healthz` are installed *by* `buildServer` — they are behavior, not necessarily separate exports (internal file layout is latitude; exporting them additionally is permitted, renaming `buildServer` is not).

test-support (`@app/test-support`) gains, byte-for-byte per §4.7:

```ts
export function useTestServer(routes?: FastifyPluginAsync): { readonly app: FastifyInstance; readonly url: string };
export function authHeader(p?: Partial<Principal>): Record<string, string>;
export function idempotencyHeader(key?: string): Record<string, string>;
```

## Implementation details

### Files

```
packages/http/
  package.json            # exists from scaffold; deps: @app/core, @app/config, @app/db,
                          #   @app/auth, fastify ^5.10.0, fastify-plugin ^5;
                          #   "type": "module", "exports": { ".": "./src/index.ts" }
  src/
    index.ts              # buildServer, requestContextPlugin re-exports
    build-server.ts       # the factory
    request-context.ts    # requestContextPlugin
    error-handler.ts      # §5.1 handler
    healthz.ts            # /healthz route plugin
  test/
    healthz.test.ts
    envelope.test.ts
    context-propagation.test.ts
services/api/
  package.json            # deps: @app/config, @app/http (+ transitively everything)
  src/main.ts             # thin main, see below
packages/test-support/src/
  use-test-server.ts      # useTestServer
  headers.ts              # authHeader, idempotencyHeader
  index.ts                # add the three exports
```

### `buildServer` (`src/build-server.ts`)

Called **after** `initConfig` (both by `services/api` and `useTestServer`); reads config at call time, not module load, so `resetConfig` takes effect in tests.

1. `Fastify({ bodyLimit: getConfig().http.bodyLimitBytes, logger: false })` — Fastify's built-in logger stays off; all logging goes through `@app/core`'s `log`, which owns the §6.5 redact list and the context mixin. (Fastify v5's default Ajv config — full JSON Schemas with mandatory `type`, `coerceTypes: 'array'`, `useDefaults`, `removeAdditional` — is used as-is; a constraint on route authors, not something to override here.)
2. Register `requestContextPlugin` (must be first — everything downstream reads the context).
3. Register `authPlugin` (section-07; fastify-plugin-wrapped, decorates `principal: Principal | null`).
4. Recommended (latitude, but it makes §6.1's `wallet.principal_id` audit value real): a **non-async** root preHandler after auth that, when `req.principal` is non-null, calls `enterWithContext({ ...currentContext()!, principalId: req.principal.userId })` so `withTransaction`'s `set_config` and the log mixin see the principal.
5. Register the `/healthz` route plugin.
6. Register `opts?.routes` when provided (this is how section-09's tests, the DoD 12 fixture, and every later split mount routes).
7. `setErrorHandler` with the §5.1 handler.

`buildServer` does **not** listen — callers do. The §5.3 preHandler-order contract this envelope establishes: `requestContextPlugin → authPlugin → requireScopes(…) → idempotent() → handler`.

### `requestContextPlugin` (`src/request-context.ts`)

The mechanism is pinned by §12.10 and is the entire point of the file:

- A **non-async `onRequest` hook** — signature `(req, reply, done)` — that builds the context and calls core's `enterWithContext(ctx)` (which wraps `AsyncLocalStorage.enterWith`). An async hook would scope the store to the hook's own promise chain and every later hook/handler would see `undefined`. Do not use `runWithContext` here — it cannot span Fastify's hook chain.
- Context construction (§6.5 + §12.16): read the `x-correlation-id` header; if present **and** matching `^[A-Za-z0-9_.:-]{1,64}$`, use it as `correlationId`; otherwise mint `newId('req')`. Always mint a separate fresh `requestId = newId('req')` per attempt — it is what owns the idempotency claim in section-09. `principalId` is left unset at ingress (auth hasn't run yet).
- Echo: set the `x-correlation-id` response header here (the resolved/minted value), so success and error paths both carry it with no other code remembering to.
- Wrap with `fastify-plugin` so the hook applies at root scope. The plugin *registration* function may be async or callback (v5: never a mix); the **hook** must be non-async.

### The §5.1 error handler (`src/error-handler.ts`)

`setErrorHandler((err, req, reply) => …)`. Order of operations:

1. **TxInDoubt disposition (§12.2):** if `err instanceof TxInDoubt` and the request carries an idempotency context, mark it retained **before** serializing. `@app/http` cannot import `@app/idempotency` (package order is `db → {http, auth, outbox} → idempotency` — the import would be a cycle), so the handler writes the decoration structurally: the shape is §12.8's public `IdempotencyContext = { pk: string; requestId: string; disposition?: 'retain' | 'release' }`, decorated `null`; access via a local structural cast and set `disposition = 'retain'` when non-null. Section-09's exported `setIdempotencyDisposition` performs the identical write; section-09's `release-on-failure.test.ts` proves the end-to-end behavior (TxInDoubt key never released).
2. **Classify:**
   - Fastify validation failure (`err.code === 'FST_ERR_VALIDATION'` / `err.validation` present) → `400` `invalid_request`, Ajv instance path in `details`.
   - `err instanceof AppError` → its own `httpStatus` and `code` (this covers `TxRolledBack`/`TxInDoubt` 500s, `SerializationFailure` 503 `write_conflict`, auth 401/403, `MoneyError` 400, …).
   - Anything else → `500` `internal_error`.
3. **Serialize** via core's `toErrorBody(err, correlationId())` — it already enforces §12.13: any `httpStatus >= 500` gets the **fixed generic message**, never the cause text (pg constraint names ride on `TxRolledBack` causes; they must not reach the wire). Do not re-implement the rule here; delegate.
4. **Log** the real error (`log.error`) — the only place the original message goes.
5. Recommended (latitude): `reply.header('retry-after', '1')` when `err instanceof SerializationFailure` — §8's failure-mode table pairs the 503 with `Retry-After: 1` and the shared handler is the natural owner for non-keyed routes; section-09 handles its own 409/503 headers.
6. Send with the mapped status. The correlation header is already set by `requestContextPlugin`.

Optional for envelope consistency (latitude): a `setNotFoundHandler` emitting the same envelope shape with `404 not_found`.

### `/healthz` (`src/healthz.ts`)

Spec §5 — the one route 01 owns; no auth:

- `SELECT 1` against `getPool()` with a **per-query 1 s timeout** (§12.11 — explicitly *not* the pool's default `statement_timeout`). Mechanism: race the query against a 1 s timer (`Promise.race`); on timeout or any error reply `503 {"status":"degraded"}`, else `200 {"status":"ok"}`. Don't let the losing promise produce an unhandled rejection — attach a no-op catch.
- Compose and integration-test startup gate on this route; keep it dependency-minimal (config + db only).

### `services/api` (`src/main.ts`)

Thin by mandate (§12.9):

```ts
await initConfig();
const app = buildServer(/* { routes } — 01 ships none beyond healthz */);
await app.listen({ port: getConfig().http.port, host: '0.0.0.0' });
```

Plus a SIGTERM/SIGINT handler calling `app.close()` (latitude, but symmetric with the publisher's drain). Launched with `node --env-file=.env` per the root scripts; no `process.env` reads anywhere in the service (ESLint-enforced; config is the single reader).

### test-support additions

- **`useTestServer(routes?)`** — describe-scope helper, same shape discipline as `useTestSchema`: wires `beforeAll` (ensure config is initialized — `initConfig()`/`resetConfig` as the suite requires — then `buildServer(routes)` and `listen({ port: 0, host: '127.0.0.1' })`) and `afterAll` (`app.close()`). Returns `{ app, url }` as **lazy getters that throw before `beforeAll` has run** (the §S23 pattern section-05 established for `TestDb`). Because it calls the real `buildServer`, every test using it exercises the production envelope, error handler, and plugin chain — that is the design, never hand-roll a Fastify instance in tests.
- **`authHeader(p?)`** — `{ authorization: `Bearer ${signToken({ userId, scopes })}` }` with defaults filled in: `userId` defaults to `newId('usr')` (satisfies §12.16's `sub` grammar by construction), `scopes` defaults to a sensible test set (e.g. `['wallet:read', 'wallet:write']`). `Partial<Principal>` overrides merge in.
- **`idempotencyHeader(key?)`** — `{ 'idempotency-key': key ?? <random printable-ASCII key ≤ 255 chars> }` (e.g. a `newId`-style random string).

test-support remains dev-only and lint-fenced: importable only from `*.test.ts` and `infra/`; nothing under `services/**` or `packages/*/src/**` may import it.

### Cross-cutting rules in force

- No build step; relative imports carry `.ts`; `import type` for all type-only imports (`FastifyInstance`, `FastifyPluginAsync`, `FastifyRequest`, `FastifyReply`) — `verbatimModuleSyntax`.
- `exactOptionalPropertyTypes`: build the context object with conditional spread (`principalId` only when present), never explicit `undefined`.
- No `process.env` in `packages/http/src/**` or `services/api/src/**`; no `NODE_ENV`/`isLocal`-style identifiers (both ESLint-banned and grep-tested at section-10).
- Route authors on keyed routes must never `reply.hijack()` or write `reply.raw` (bypasses `onSend`, §12.7) — document in a code comment where routes register; 01 itself has no such route.
- Connection budget: these int suites share the test-profile `DB_POOL_MAX`; the healthz pool-exhaustion case must release everything it holds.

## Out of scope for this section (reference only)

- `idempotent()`, `dynamoIdempotencyStore`, the public `setIdempotencyDisposition`, the `idempotency` module augmentation, and every M3 test — section-09 (which consumes this section's `useTestServer`).
- The auth wire-level cases (no token → 401, missing scope → 403) and the preHandler-order test — section-09's `prehandler-order.test.ts` exercises the full chain; section-07 owns the unit halves.
- `capturingPublisher`, `drainOutbox`, `waitFor` — section-06. `useTestDynamoTable` — section-04.
- The DoD 12 downstream-import fixture — section-10 (it registers a route through this `buildServer`).

## AS BUILT (post-implementation)

`npm run verify` green: **416 tests** repo-wide, 22 integration in this section. The service
was run for real: `/healthz` → `200 {"status":"ok"}` with a minted `x-correlation-id`, an
unmatched route → the §5.1 envelope with 404, SIGTERM → clean `exit=0`.

```
packages/http/src/{build-server,request-context,error-handler,healthz,index}.ts
packages/http/test/{healthz,envelope,context-propagation}.int.test.ts   3 + 16 + 3
packages/test-support/src/use-test-server.ts    useTestServer, authHeader, idempotencyHeader
services/api/src/main.ts                        + the start:api script
```

### The error handler was wrong for an entire family of client errors

Probed over real HTTP before fixing:

| Request | Was | Should be |
|---|---|---|
| body over `bodyLimit` | `500 internal_error` | `413 payload_too_large` |
| malformed JSON | `500 internal_error` | `400 invalid_request` |
| `throw null` | `500` with Fastify's **own** shape and the text `Cannot read properties of null` | the §5.1 envelope |

The classifier was `validation → AppError → else 500`, but Fastify's framework errors are
neither and already carry a correct 4xx `statusCode`. Consequences: **the `bodyLimit`
deliverable had no correct wire behaviour at all**; client garbage polluted the 5xx SLO; and
a 500 tells a client to retry a request that can never succeed — which, once section 09
mounts `idempotent()`, becomes pointless key churn. `throw null` was worse still: it crashed
inside the handler, so Fastify's fallback shipped the one response in the system with no
`error.code`, no `correlationId`, and an internal message on the wire.

`classify()` now honours a 400–499 `statusCode` with a **fixed** message per status (never
`err.message`), and guards property access so a non-object throw keeps the envelope.

### Other correctness fixes

- `/healthz` called `getPool()` outside its try, so a config or pool-construction failure
  answered 500 instead of the contracted 503.
- `services/api`'s shutdown chain had unhandled rejections (`.finally` after `.catch`, the
  whole chain `void`-ed): a rejecting `closePool()` would abort the process **mid-drain**,
  killing the requests it was draining. Two SIGTERMs ran the teardown twice. Signal handlers
  were also registered *before* `await listen`, so a signal in that window closed a
  not-yet-listening instance; and an `EADDRINUSE` exited with a bare stack trace.
- 4xx was logged at `error` level, so a malformed body could page someone.
- No `reply.sent` guard; the validation message hardcoded "body" though `validationContext`
  may be params/query/headers; `useTestServer` could leak a listening socket.

### Three of my own tests were not testing what they claimed

- **"logs the real message"** built a fresh logger and logged to it — a test of pino, green
  even with the handler's log call deleted. Now spies the real singleton through a real
  request. (It then failed for a second reason: `mockRestore()` also resets `mock.calls`.)
- **"does not touch the idempotency context"** hit a route that never installed one, so it
  would have held even if the handler marked `retain` unconditionally.
- **`correlationId`** was asserted as `toBeTypeOf('string')` — which the literal `'unset'`
  satisfies, on exactly the responses where it matters most. Now pinned to the echoed header.

### What the ALS test does and does not prove

Mutation-checked: swapping `enterWithContext` for `runWithContext` kills all three cases, so
the `enterWith`-over-`run` half is real. It does **not** distinguish a non-async `onRequest`
hook from an async one — `enterWith` propagates out of an awaited hook on Fastify 5, so the
async variant passes. The sync hook is kept because §12.10 mandates it, and the limit is
recorded in the test file rather than left as an implied guarantee.

Also documented in `request-context.ts`: `enterWith` mutates the frame rooted at the
connection, so on a keep-alive socket the store **outlives the request**. Per-request
correctness holds, but `currentContext()` is only meaningful inside a request — a stale
`principalId` would be a *wrong* audit attribution, which is worse than a missing one.

Four defences are mutation-checked: framework-4xx classification, the null guard, the
conditional disposition write, and the ALS mechanism.

### Deferred — hand-offs to section 09

- **The principalId fold-in has no end-to-end proof.** Deleting the preHandler leaves this
  section green. The honest test needs an authenticated route reading
  `current_setting('wallet.principal_id')` from inside `withTransaction`; section 09 owns the
  authenticated chain and `prehandler-order.test.ts`.
- **`connectionTimeoutMillis`** on the pool — the healthz deadline abandons rather than
  cancels, so a saturated pool reads as degraded even when Postgres is healthy. Fine for a
  readiness gate; a liveness probe wired to it would restart-loop under load. Same finding as
  section 05's; §4.2 has no knob for it.
- A unit test pinning async-vs-sync `onRequest` would pin a Node-version implementation
  detail rather than a contract; not added.

## Gate (definition of done for this section)

`healthz.test.ts` (isolated 503 handling — the closed pool must not poison sibling suites), `envelope.test.ts` (including the 5xx-generic-message and invalid-correlation-id cases), and `context-propagation.test.ts` (context visible in handler, inside `withTransaction`'s callback, and in `onSend`) all green against the live stack. `useTestServer`, `authHeader`, `idempotencyHeader` exported from `@app/test-support`. `npm run verify` (typecheck && lint && test, sequential) green. One commit, stage letter **H** in the message.