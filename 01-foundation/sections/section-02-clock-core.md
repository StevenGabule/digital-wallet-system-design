# Section 02 — `@app/clock` + `@app/core`

**Plan stage:** B · **Depends on:** section-01-scaffold (package skeletons, tsconfig, ESLint, Vitest config, `verify` script) · **Blocks:** section-03-config and everything after it.

## Goal

Implement the two foundation packages every later package imports:

- **`@app/clock`** (`packages/clock/`) — `Clock`, `SystemClock`, `systemClock`, `TestClock`.
- **`@app/core`** (`packages/core/`) — the `AppError` family + `toErrorBody`, `Money`, ids, `canonicalJson`/`sha256Hex`/`bodyHash`, `RequestContext` on `AsyncLocalStorage`, the pino logger, and the `metrics` module.

Everything in this section is **pure unit work — no Docker stack, no integration tests**. TDD: write the failing tests below first, then implement, then `npm run verify` green, then one commit carrying the stage letter **B** in its message.

## Normative context (you must know this before writing code)

- The project spec is normative and its amendment appendix (§12) **outranks** the base spec where they conflict. Every signature below is **exact — byte-for-byte**; twelve later splits were specced against these signatures. Do not rename, reorder, or "improve" them. Additional non-conflicting exports are permitted where noted.
- Compiler flags in force (set by section-01): `strict`, `erasableSyntaxOnly` (no enums, no namespaces, no parameter properties, no decorators), `verbatimModuleSyntax` (use `import type` for type-only imports), `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` (build optional properties with conditional spread, never explicit `undefined`), `allowImportingTsExtensions`. There is **no build step** — Node ≥ 24.12 runs `.ts` natively; `tsc --noEmit` is the type gate.
- Relative imports carry the `.ts` extension. Each package's `"exports"` points at `./src/index.ts`; `"type": "module"`.
- `process.env` is banned everywhere except `packages/config/src/env.ts` (ESLint rule + a later grep test). Nothing in clock or core may read it. The banned identifiers `NODE_ENV`, `isLocal`, `IS_LOCAL`, `isProduction`, `isTest`, `LOCALSTACK` must not appear in these packages.
- Non-negotiable: **money is integer cents; one `Money`; never a float.**
- Package dependency order: `clock → core → config → db → {http, auth, outbox} → idempotency → services`. Build clock first (trivial), then core in the internal order given below.

## Tests first

Write these before the implementations. Suggested location: `packages/clock/test/` and `packages/core/test/`. Vitest is already configured (section-01) with unit and integration projects; all of these are unit tests.

### `packages/clock/test/clock.test.ts`

- Test: `TestClock` starts at its seed; `advance(ms)` moves `now()`/`nowMs()` exactly; `set` jumps.
- Test: `systemClock.now()` tracks real time (coarse, no sleeps — two successive calls are non-decreasing).

### `packages/core/test/money.test.ts`

- Test: `fromCents` rejects `1.5`, `NaN`, `Infinity`, `2**53`; `parse` rejects `"100"`, `null`, `{}`.
- Test: `add`/`sub`/`mulInt` throw `MoneyError` at `MONEY_MAX ± 1` — no wrap, no saturation.
- Test: `percentOfBps(2500, 290) === 72`; **a negative amount truncates toward zero** (§12.15 — truncation and floor differ for negatives).
- Test: `allocate(1000, [1,1,1]) === [334, 333, 333]` (earliest-index tie-break).
- Test (property): 1000 randomized weight vectors — `allocate`'s parts always sum exactly to the input.
- Test: `allocate` rejects negative total, all-zero weights, float weights (`MoneyError`).
- Test: `format(2500) === "$25.00"`.

### `packages/core/test/canonical-json.test.ts`

- Test (property): input key order never changes the hash (1000 shuffles).
- Test: `undefined`-valued property dropped; `null` kept; `undefined` inside an array serializes as `null` (§12.12).
- Test: `bodyHash(undefined) === bodyHash(null)` (absent body ≡ null body).
- Test: `toJSON` honored **before** key sorting (a `Date` becomes its ISO string).
- Test: `-0` normalizes to `0`; `BigInt`/`Map`/`Set`/function throw; non-finite numbers throw.
- Test: non-BMP keys sort by UTF-16 code unit (explicit test case required by §12.12).

### `packages/core/test/ids.test.ts`

- Test: `newId`/`isId` round-trip for every prefix (including `'usr'` and `'hw'`); 100k generated IDs are unique.

### `packages/core/test/context.test.ts`

- Test: context survives `await`, `Promise.all`, and `setTimeout`.
- Test: concurrent `runWithContext` calls do not leak into each other.

### `packages/core/test/logger.test.ts`

- Test: every emitted line carries `correlationId`/`requestId`; `authorization` and `cardNumber` are redacted at depth 1.
- Test (**documenting a known limitation, expected to "pass" by asserting the gap**): a `pan` nested two levels deep is **NOT** redacted — fast-redact wildcard paths are single-level. This test documents the limitation rather than fixing it; the real control is the schema-level no-PAN rule owned by split 04.

Capture pino output for assertions by constructing the logger over an in-memory destination/stream (implementation latitude — see logger notes below).

### `packages/core/test/errors.test.ts`

- Test: `toErrorBody` — an `AppError` with `httpStatus < 500` exposes its own message; **any error with `httpStatus >= 500` gets the fixed generic message** and never the cause text (§12.13).

### `packages/core/test/metrics.test.ts`

- Test: `counter`/`gauge` register once per name (calling `counter('x')` twice yields the same series); `inc`/`set` accumulate; the emission line carries all registered series.

## Implementation

### 1. `@app/clock` — `packages/clock/src/index.ts`

Spec §12.1/R9 (supersedes the base spec's placement of `Clock` in core and `TestClock` in test-support — **core no longer exports a clock**; test-support will later re-export `TestClock` from here for convenience, but that is section-06/08's concern, not yours):

```ts
export interface Clock { now(): Date; nowMs(): number }
export class SystemClock implements Clock { /* wraps Date.now() */ }
export const systemClock: Clock;
export class TestClock implements Clock {
  constructor(start?: Date);
  now(): Date;
  nowMs(): number;
  advance(ms: number): void;
  set(d: Date): void;
}
```

`Clock` exists so later splits' drivable simulators and saga timeouts share one notion of time, with `TestClock` as the only double. Four exports, trivial; do this first.

### 2. `@app/core` — build order and file layout

Internal order (each piece test-first): **errors → Money → ids → canonicalJson/bodyHash → RequestContext → logger → metrics.** Suggested files under `packages/core/src/` — `errors.ts`, `money.ts`, `ids.ts`, `canonical-json.ts`, `context.ts`, `logger.ts`, `metrics.ts` — all re-exported from `src/index.ts`. File layout is latitude; the exported surface is not.

### 2a. `AppError` family + `toErrorBody`

```ts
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
```

Rules:

- The envelope shape is the system-wide one: `{ error: { code, message, correlationId, details? } }`. An unknown (non-`AppError`) throw maps to `500` / `internal_error`.
- **§12.13, binding:** `toErrorBody` emits a **fixed generic message for any error with `httpStatus >= 500`, regardless of class**. Later `TxRolledBack`/`TxInDoubt` causes carry Postgres constraint names — those must never reach the wire. The real message goes to the log only (the HTTP error handler in a later section does the logging; `toErrorBody` just must never serialize it). Companion contract worth a code comment: an `AppError` message is client-visible **by definition** — never construct one from a driver error string.
- `exactOptionalPropertyTypes` is on: include `details` via conditional spread, never as an explicit `undefined` property.

### 2b. `Money`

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
  percentOfBps(a: Money, bps: number): Money;  // truncates toward zero — fee legs
  allocate(a: Money, weights: readonly number[]): Money[];  // largest remainder; sum === a exactly
  format(a: Money): string;                    // "$25.00" — logs and statements only, never input
};
export class MoneyError extends AppError {}    // code 'money_invalid', 400
```

Semantics (spec §4.1 as amended by §12.15):

- A branded `number` holding **integer cents**. There is deliberately **no division and no `fromFloat`** — those are the two doors floats walk through. Do not add them.
- **Overflow is an error — never a wrap, never a saturation.** Every constructor and operator asserts `Number.isSafeInteger(r) && MONEY_MIN <= r && r <= MONEY_MAX` and throws `MoneyError` otherwise. `MONEY_MAX` sits four orders of magnitude below `Number.MAX_SAFE_INTEGER`, so a throw means a bug or an attack, never a legitimate amount.
- `parse` accepts numbers only: no coercion, no strings, no `null`, no objects.
- `percentOfBps` **truncates toward zero** — not `Math.floor`. They differ for negatives, and refund fee legs are negative; the negative-amount test exists precisely for this.
- `allocate(a, weights)`: requires `a ≥ 0` and weights that are nonnegative **safe integers** with at least one positive — else `MoneyError`. Largest-remainder method with **earliest-index tie-break**. The parts always sum exactly to `a`.
- `format` renders `"$25.00"`; it is for logs and statements only, never an input format.

### 2c. ids

```ts
export type IdPrefix = 'wal' | 'txn' | 'acc' | 'fs' | 'mer' | 'dsp' | 'hld'
                     | 'sag' | 'req' | 'evt' | 'hw' | 'usr';
export function newId<P extends IdPrefix>(prefix: P): `${P}_${string}`;
export function isId<P extends IdPrefix>(prefix: P, v: unknown): v is `${P}_${string}`;
```

The base spec's union plus `'usr'`, added by amendment §12.1 (the `users` table lands in a later section; the prefix lands now). IDs are **16 characters of lowercase Crockford base32 over 80 bits of `crypto.randomBytes`**, rendered `${prefix}_${16 chars}`. Lengths seen in the requirements doc (`txn_9c1a7d3e`) are illustrative only; the generator's length is fixed at 16.

### 2d. `canonicalJson` / `sha256Hex` / `bodyHash`

```ts
export function canonicalJson(v: unknown): string;
export function sha256Hex(v: string | Uint8Array): string;
export function bodyHash(body: unknown): string;         // sha256Hex(canonicalJson(body))
```

Two splits computing `bodyHash` differently silently breaks idempotency replay, so these rules are **normative** (spec §4.1 + §12.12), each one a named test case:

- Object keys sorted by UTF-16 code unit, recursively; comparison holds for non-BMP keys too.
- Arrays keep order; `undefined` **inside an array** serializes as `null` (JSON semantics).
- `undefined`-valued object properties are dropped; `null` is preserved.
- `bodyHash(undefined) === bodyHash(null)` — an absent body is equivalent to a null body.
- `toJSON` is honored **before** key sorting (so a `Date` becomes its ISO string).
- `-0` normalizes to `0`. Non-finite numbers throw. `BigInt`, `Map`, `Set`, functions, and symbols throw.
- No whitespace in the output.

### 2e. `RequestContext` on `AsyncLocalStorage`

```ts
export interface RequestContext {
  readonly correlationId: string;   // inbound X-Correlation-Id, or minted
  readonly requestId: string;       // unique per attempt; owns the idempotency claim
  readonly principalId?: string;
}
export function runWithContext<T>(ctx: RequestContext, fn: () => T): T;
export function currentContext(): RequestContext | undefined;
export function correlationId(): string;                 // current, or 'unset'
```

Backed by a single module-level `AsyncLocalStorage<RequestContext>`. `correlationId()` returns the current context's ID or the literal `'unset'`.

**Forward-compatibility note (do it now, cheap):** section-08's `requestContextPlugin` must use `AsyncLocalStorage.enterWith(ctx)` inside a non-async Fastify `onRequest` hook (an async hook's `run()` scope dies with the hook — amendment §12.10). `runWithContext` alone cannot express that. Export an additional small entry point for it from core now (e.g. `enterWithContext(ctx: RequestContext): void` calling `storage.enterWith(ctx)`), so section-08 does not have to reach into module internals. Extra exports are allowed; renaming the pinned ones is not.

### 2f. Logger

```ts
export interface Logger {
  debug(obj: object, msg?: string): void;  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;   error(obj: object, msg?: string): void;
  child(bindings: Record<string, unknown>): Logger;
}
export const log: Logger;                                // pino; merges currentContext() per line
```

- Built on **pino `^9`**. Every line merges `{ correlationId, requestId, principalId }` from `currentContext()` with **no call site passing them** — use a pino `mixin`. The `service` binding comes from config, which does not exist yet (section-03); leave it to consumers to bind via `child({ service })` or an init hook — core must not read `process.env`.
- **Redact paths, fixed here so no split has to remember them** (spec §6.5): `req.headers.authorization`, `req.headers["idempotency-key"]`, `*.token`, `*.accessToken`, `*.pan`, `*.cardNumber`, `*.cvv`, `*.ssn`, `*.taxId`, `*.dob`, `*.accountNumber`, `*.routingNumber`.
- **Known, accepted limitation:** fast-redact's `*` wildcard is single-level — a sensitive field nested two levels deep is *not* redacted. Do **not** engineer around it; document it with the depth-2 test above and a code comment naming the upgrade trigger (the first log call site that nests payloads two deep; the fix is a ~20-line recursive scrub serializer at per-line cost). Redaction is the second layer behind the schema-level no-PAN rule, which is the real control.
- For testability, allow constructing the logger over an injectable destination (latitude on the mechanism — a factory used by tests, an internal export, etc. — as long as `log` remains the pinned default export).

### 2g. Metrics (§12.3)

A `metrics` module exported from core: named counters and gauges — `counter(name).inc(n?)`, `gauge(name).set(v)` — held **in-process** and emitted as **one structured log line every 30 s and at shutdown**. No prom-client, no `/metrics` route; split 13 owns any scrape surface.

- Registration is idempotent per name: `counter('x')` twice returns the same series (the test asserts this).
- The named series 01 must be able to emit (later sections register/set them; the module just has to support arbitrary names): `db_pool_wait_ms`, `db_pool_waiting`, `idempotency_complete_failed`, `outbox_poison_total`, `outbox_lag`.
- Implementation notes: `unref()` the 30 s interval so it never keeps the process alive; expose a way for the test to trigger/observe an emission (an exported flush/emit function or injectable interval — latitude). Emit through the core logger so the line is structured.

## AS BUILT (post-implementation)

`npm run verify` green: `tsc --noEmit` clean, `eslint .` clean, smoke import clean,
**138 unit tests passing** across 8 files. No Docker stack touched.

### Files

```
packages/clock/src/index.ts                     Clock, SystemClock, systemClock, TestClock
packages/clock/test/clock.test.ts                                              6 tests
packages/core/src/errors.ts                     AppError family, toErrorBody
packages/core/src/money.ts                      Money, MONEY_MAX/MIN, MoneyError
packages/core/src/ids.ts                        ID_PREFIXES, newId, isId
packages/core/src/canonical-json.ts             canonicalJson, sha256Hex, bodyHash
packages/core/src/context.ts                    RequestContext + AsyncLocalStorage
packages/core/src/logger.ts                     Logger, createLogger, log, REDACT_PATHS
packages/core/src/metrics.ts                    counter, gauge, emit/start/snapshot/reset
packages/core/src/index.ts                      re-exports all of the above
packages/core/test/{errors,money,ids,canonical-json,context,logger,metrics}.test.ts
```

`@app/core` gained one dependency: `pino ^9`.

### Correctness fixes found by review (details in
`01-foundation/implementation/code_review/section-02-{review,interview}.md`)

Three were real defects on money / idempotency paths, reproduced numerically before fixing:

1. **`percentOfBps` returned one cent too many, silently.** `a * bps` exceeds 2^53 inside
   the legal domain (`950_000_000_001 × 9999`); the IEEE-754 product rounds *up*, and the
   `/10_000` brings the rounded value back into range so no guard fires. Now computed as
   `BigInt(a) * BigInt(bps) / 10_000n` — BigInt division already truncates toward zero, so
   §12.15's negative-amount rule is preserved.
2. **`allocate` rejected legal input.** Its `a * w` safe-integer guard threw for bps-shaped
   weights on large amounts — `allocate(MONEY_MAX, [9700, 300])`, an ordinary 97/3 fee
   split. The whole largest-remainder computation is now BigInt.
3. **`canonicalJson` recursed unboundedly.** No cycle guard (a self-referencing object threw
   `RangeError`, which is not an `AppError` and escapes every downstream handler) and no
   depth cap. Added a `Set` cycle guard and `MAX_CANONICAL_DEPTH = 64`, both throwing
   `ValidationError`.

Plus: `canonicalJson` switched from a denylist to an **allowlist** (only arrays and objects
whose prototype is `Object.prototype` or `null`) — `Uint8Array([1,2])` was hashing equal to
`{0:1,1:2}`, and class instances to the plain object of their fields, in the value that *is*
the idempotency replay key; `toErrorBody` now fails closed on a malformed `httpStatus`;
metrics handles resolve their series by name so `resetMetrics()` cannot orphan a
module-scope handle.

### Deliberate deviations / decisions

| Decision | Rationale |
|---|---|
| The five `AppError` subclasses take convenience constructors — `(message, details?, cause?)`, and `ConflictError(code, message, details?, cause?)` — rather than inheriting the arg-object constructor the spec's empty `{}` bodies imply. | Section 09 says *"the fixed-code subclasses like `ValidationError` carry the wrong codes"*, which only holds if the subclasses fix their own code. `cause` added so a wrapped Postgres error has somewhere to go — §12.13 assumes 5xx errors carry causes. |
| `createLogger` returns `pino.Logger` (still structurally a `Logger`); `log` stays typed as the narrow pinned `Logger`. | Section 03 needs `level` to apply the configured value; section 08 needs a `FastifyBaseLogger`. Both would otherwise need a cast. |
| `REDACT_PATHS` is exactly the 12 §6.5 paths — no bare top-level aliases. | `*.foo` is one level under the root. A top-level `cardNumber` is therefore *not* redacted; the tests were written to match the pinned list rather than the list widened to match the tests. |
| The metrics emitter is not auto-started at import. `startMetricsEmitter()` is explicit and returns a stop function that emits the at-shutdown line. | Auto-starting would put a stray timer in every unit test. Services start it. |
| Extra exports beyond the pinned surface: `ID_PREFIXES`, `GENERIC_5XX_MESSAGE`, `ErrorBody`, `MAX_CANONICAL_DEPTH`, `createLogger`, `LoggerOptions`, `REDACT_PATHS`, `snapshotMetrics`, `resetMetrics`, `emitMetrics`, `startMetricsEmitter`, `METRICS_INTERVAL_MS`, `metrics`, `Counter`, `Gauge`. | The plan permits additional non-conflicting exports. No pinned name was renamed or reordered. |

### Contracts for later sections

- **Section 03:** `createLogger({ level })` returns a `pino.Logger`, so the configured level
  can be applied. Core must never read `process.env`; `service` is bound by the consumer via
  `child({ service })`.
- **Section 08:** `enterWithContext(ctx)` is the §12.10 entry point, tested with **no**
  enclosing `runWithContext` (the real Fastify non-async `onRequest` shape) and for
  sibling-scope non-contamination.
- **Section 08 must verify:** whether pino's default destination flushes synchronously
  before `process.exit()`. If not, the at-shutdown metrics line — half of §12.3 — is lost.
  Deliberately left to 08, which owns the shutdown hook.
- **Sections 05/06:** `resetMetrics()` is test-only but safe to call between tests even when
  a module-scope handle already exists.
- **Anyone hashing a body:** `canonicalJson` now *throws* on non-plain objects. Bodies that
  arrive via `JSON.parse` are unaffected; hand-built payloads containing class instances,
  typed arrays or `Map`s must be converted first.

## Gate (definition of done for this section)

- All Stage-B tests above green: `money` (including the negative `percentOfBps` and `allocate` edge cases), `canonical-json` (including every §12.12 case), `ids`, `context`, `logger` (including the depth-2 documentation case), `errors`, `metrics`, `clock`.
- Pure unit — the Compose stack is not required and must not be touched.
- `npm run verify` (typecheck && lint && test) green.
- One commit, stage letter **B** in the message.