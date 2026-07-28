# Section 04 — `infra/bootstrap.ts` + `useTestDynamoTable` (Plan Stage D)

## Purpose and placement

This section creates the two LocalStack-hosted resources every later integration test assumes exist, plus the test-support helper that gives each Dynamo-touching test suite its own isolated table:

1. **`infra/bootstrap.ts`** — creates the `IdempotencyKeys` DynamoDB table (TTL enabled on the `ttl` attribute) and the `wallet-events` EventBridge bus. Re-running it is a no-op.
2. **`useTestDynamoTable()`** in `@app/test-support` — per-suite DynamoDB table lifecycle for integration tests.
3. **`secret-refs.test.ts`** *(int)* — the integration half of the `secretsmanager://` reference resolution built in section-03.

**Why this section runs *before* the outbox section (deliberate ordering):** LocalStack returns `FailedEntryCount: 0` for a `PutEvents` call against a **nonexistent** bus. If outbox integration tests ran before the bus existed, the publisher would mark rows published while publishing nothing — green tests, zero delivery, a silent false green. Creating the bus here, with its own test proving it exists, is what makes the later outbox tests meaningful. This is the highest-value ordering correction in the plan and the reason this section must not be deferred.

**Dependencies:** requires section-03 (`@app/config`: `initConfig`/`getConfig`, `awsClientDefaults()`, `eventBridge()`, the `secretsmanager://` resolver, and the `resetConfig` dispose-and-reinit mechanism per spec §12.14). Requires the section-01 scaffold (Compose stack running, `infra:bootstrap` npm script slot, vitest unit/integration projects, ESLint rules).
**Blocks:** section-06 (outbox — needs the bus) and section-09 (idempotency — needs `useTestDynamoTable` and the table shape). May be implemented in parallel with sections 05 and 07.

## Background facts you need

**Environment (from the section-01 Compose stack and `.env.example`):**

- LocalStack `localstack/localstack:4.14` listens at `127.0.0.1:54567` (mapped to container port 4566); `AWS_ENDPOINT_URL` in `.env` points at it. Its `SERVICES` list is `dynamodb,sqs,sns,events,s3,kms` — note **Secrets Manager is not in the enabled-services list**; this matters for `secret-refs.test.ts` below.
- LocalStack ≥ 4.0 is mandatory for the project because `ReturnValuesOnConditionCheckFailure` (used by section-09) no-ops before 4.0.
- Relevant config values (read via `getConfig()`, never `process.env`): `IDEMPOTENCY_TABLE` (default `IdempotencyKeys`; per-worker/per-suite suffix in tests), `EVENT_BUS_NAME` (default `wallet-events`), `AWS_REGION` (default `us-east-1`), `AWS_ENDPOINT_URL` (unset ⇒ real AWS — **the only local/cloud switch**).
- `awsClientDefaults()` from `@app/config` returns `{ region, endpoint: string | undefined, credentials: AwsCredentialIdentity | undefined }` — endpoint and static `test`/`test` credentials when `AWS_ENDPOINT_URL` is set, both `undefined` otherwise. All AWS clients in this section must be constructed from it. No literal endpoints anywhere: the §6.6 grep test fails the build on `localhost:4566`, `127.0.0.1:4566`, or `amazonaws.com` appearing in `packages/*/src/**`.

**`IdempotencyKeys` table shape (spec §3.3 — the control-plane subset needed here):**

- `KeySchema`: `pk` (HASH, type S). That is the only attribute in `AttributeDefinitions` (DynamoDB is schemaless beyond the key).
- `BillingMode`: `PAY_PER_REQUEST`.
- TTL enabled on attribute `ttl`.
- No GSIs.

The data attributes (`status`, `bodyHash`, `requestId`, etc.) are section-09's concern; this section only guarantees the container exists with the right key, billing mode, and TTL.

**Event bus:** one bus named `wallet-events` (from `EVENT_BUS_NAME`). Rules/targets are later splits' concern; 01 only creates the bus.

**Lint/typing constraints in force (from sections 01–03):**

- `process.env` is an ESLint error everywhere except `packages/config/src/env.ts`, with overrides for `**/*.test.ts`, `**/test/**`, `infra/**`, and `vitest.config.ts` (spec §12.5). So `infra/bootstrap.ts` *could* legally read it but should not — it uses `initConfig()`/`getConfig()` like any other process. `packages/test-support/src/**` gets **no** override: `useTestDynamoTable`'s implementation must not touch `process.env` (see the integration note below).
- `exactOptionalPropertyTypes` is on: when passing `awsClientDefaults()`'s possibly-`undefined` `endpoint`/`credentials` into AWS SDK client constructors, use **conditional spread**, never an explicit `undefined` property. Section-03's factories already model this pattern.
- ESM throughout; relative imports carry `.ts`; no enums/namespaces (`erasableSyntaxOnly`).
- `@app/test-support` is importable only from `*.test.ts` files and `infra/` (lint-fenced). `infra/bootstrap.ts` importing test-support is therefore *legal*, but keep bootstrap self-contained (see below).

---

## Tests first

Write these failing tests before implementing. Both are integration suites against the live Compose stack (run `npm run infra:up` first). Place them in the integration project per the vitest convention section-01 established.

### 1. `packages/test-support/test/bootstrap.test.ts` *(int)*

Imports the exported `bootstrap()` function from `infra/bootstrap.ts` (relative import — test files may reach into `infra/`).

- **Test: creates `IdempotencyKeys` with TTL enabled on `ttl` and the `wallet-events` bus.** Run `bootstrap()`, then assert via the SDK:
  - `DescribeTableCommand` → table exists, key schema is `pk`/HASH/S, billing mode `PAY_PER_REQUEST` (LocalStack reports it under `BillingModeSummary`).
  - `DescribeTimeToLiveCommand` → `TimeToLiveStatus` is `ENABLED` (or `ENABLING`) with `AttributeName === 'ttl'`.
  - `DescribeEventBusCommand` (name `wallet-events`) → resolves, `Name` matches.
- **Test: second run is a no-op, throws nothing.** Call `bootstrap()` twice (the suite's first test may already have run it once — the binding assertion is that a repeat call resolves without throwing and the resources are unchanged: exactly one table, one bus).

Assert names via `getConfig().idempotency.tableName` / `getConfig().outbox.busName`, not string literals, so the test stays honest under env overrides.

### 2. `packages/config/test/secret-refs.test.ts` *(int)*

The unit half (reference *detection*: `secretsmanager://` values routed, literals not) landed in section-03's `env.test.ts`. This is the integration half. Use `resetConfig` (or fresh `initConfig` with an explicit `source` arg) per case; test files may read `process.env` to build the source env.

- **Test: a literal `AUTH_JWT_SECRET` passes through unchanged** — `initConfig` against the real stack env with a ≥ 32-char literal → `getConfig().auth.jwtSecret` equals the literal exactly.
- **Test: a `secretsmanager://<name>` value is detected and routed to resolution via the endpoint — never used verbatim as the secret.** Per the plan, full Secrets Manager emulation is *not* required (the Compose `SERVICES` list doesn't enable it) — **the reference parser and its routing are what is under test**. The deterministic assertion: `initConfig` with `AUTH_JWT_SECRET=secretsmanager://wallet/test-secret` **rejects** with a resolution error (either LocalStack's service-not-enabled error or `ResourceNotFoundException`, depending on the LocalStack build — both prove the call was routed to the endpoint), and never succeeds with the raw `secretsmanager://…` string as the configured secret. Do not modify `compose.yaml` to enable Secrets Manager — it is §6.7-verbatim and owned by section-01.

### 3. `useTestDynamoTable` — no dedicated gate test in this stage

The plan assigns `useTestDynamoTable` no test of its own; section-09's suites are its consumers and proof. Optionally (non-gating, cheap insurance since section-09 is several sections away) add a smoke case to `bootstrap.test.ts`'s file or its own small *(int)* suite: inside a `describe` using `useTestDynamoTable()`, assert the table exists and `getConfig().idempotency.tableName === handle.tableName`; after the suite, the table is gone. Also assert the handle's `tableName` getter throws if read before `beforeAll` has run.

---

## Implementation

### 1. `infra/bootstrap.ts`

Export an async `bootstrap(): Promise<void>` plus a main-guard so `npm run infra:bootstrap` executes it while tests can import the function without side effects:

```ts
// infra/bootstrap.ts — sketch, not full code
export async function bootstrap(): Promise<void> {
  /** initConfig() if not initialized; then ensure table + bus, idempotently. */
}
// main-guard: run bootstrap() when executed directly (compare import.meta.url
// against process.argv[1]'s file URL), exiting nonzero on failure.
```

Steps inside `bootstrap()`:

1. `await initConfig()` (idempotent if already initialized — it memoizes). All names come from `getConfig()`.
2. **Table**: `new DynamoDBClient({...})` built from `awsClientDefaults()` with conditional spread (the config factory surface only exposes `dynamoDoc()`, a Document client — control-plane commands want the base client; constructing one directly from `awsClientDefaults()` is exactly what that export exists for). Send `CreateTableCommand` with the §3.3 shape above; catch and swallow **`ResourceInUseException`** (already exists). Wait until the table is `ACTIVE` (`waitUntilTableExists` from `@aws-sdk/client-dynamodb`) — `UpdateTimeToLive` on a `CREATING` table fails.
3. **TTL**: check `DescribeTimeToLiveCommand` first; only if status is `DISABLED` send `UpdateTimeToLiveCommand` (`AttributeName: 'ttl'`, `Enabled: true`). The describe-first guard is what makes the second run a no-op — calling `UpdateTimeToLive` on an already-enabled table throws a `ValidationException` that the spec does *not* list as swallowed.
4. **Bus**: `eventBridge()` from `@app/config` (the memoized client is fine here). Send `CreateEventBusCommand` with the configured bus name; catch and swallow **`ResourceAlreadyExistsException`**.
5. Swallow *only* those two already-exists error names — anything else must propagate and fail the script loudly.

Confirm the section-01 script `infra:bootstrap` runs `node --env-file=.env infra/bootstrap.ts`; finalize it here if the scaffold left it stubbed.

### 2. `useTestDynamoTable()` in `@app/test-support`

Public surface (spec §4.7, exact — DoD 2 audits packages against exactly this):

```ts
export function useTestDynamoTable(): { readonly tableName: string };
```

Describe-scope helper, same style as the later `useTestSchema`: called at `describe` level, it wires vitest `beforeAll`/`afterAll` itself and returns a handle whose `tableName` is a **lazy getter that throws if accessed before `beforeAll` has run** (the name doesn't exist until then; this mirrors the §S23 lazy-getter rule applied to `TestDb`).

- **`beforeAll`**: mint a unique per-suite name (e.g., `IdempotencyKeys_test_` + a random suffix — a random suffix subsumes the "per-worker suffix" requirement without reading worker-id env vars, which the lint ban on `process.env` in `packages/*/src/**` forbids). Create the table with the **identical shape bootstrap uses** (pk HASH S, `PAY_PER_REQUEST`, TTL on `ttl`), wait ACTIVE, enable TTL. Then `await resetConfig(...)` with `IDEMPOTENCY_TABLE` re-pointed at the new name. This works **only** because section-03's `resetConfig` also disposes all memoized AWS clients and the Redis client (§12.14) — without disposal the table override silently doesn't take. Rely on that; don't rebuild it.
- **`afterAll`**: `DeleteTableCommand` for the suite's table (LocalStack persists state in a volume — leaked tables accumulate). Restoring config is optional — vitest's per-file worker isolation means the memoized config dies with the file — but harmless.
- Duplicating the ~15-line table-creation call between `bootstrap.ts` and this helper is the accepted trade: test-support's index may export **only** §4.7's surface (DoD 2), so a shared helper has no legal public home. Keep both copies tiny and note the twin in a comment.

**Integration note (resolve against section-03's actual code):** `useTestDynamoTable` lives in `packages/test-support/src/**`, where `process.env` is lint-banned — so it cannot build `{ ...process.env, IDEMPOTENCY_TABLE: name }` itself. Section-03's `resetConfig` mechanism (reset-and-dispose logic in `@app/config`'s `env.ts`, surfaced via `@app/test-support` per §4.7: `resetConfig(env: NodeJS.ProcessEnv): Promise<Config>`) must therefore give it a compliant path: either `resetConfig` merges the given entries over the source env config was last initialized from, or config exposes that retained source internally. Use whichever section-03 shipped; if section-03 left the test-support re-export of `resetConfig` unwritten (test-support "grows alongside"), add the re-export here — the logic itself belongs to `@app/config`.

### 3. Files touched

- `infra/bootstrap.ts` — new.
- `packages/test-support/src/` — new module for `useTestDynamoTable` (+ `resetConfig` re-export if absent), wired into `packages/test-support/src/index.ts`.
- `packages/test-support/test/bootstrap.test.ts` — new *(int)*.
- `packages/config/test/secret-refs.test.ts` — new *(int)*.
- Root `package.json` — only if `infra:bootstrap` needs finalizing.

---

## AS BUILT (post-implementation)

`npm run verify` green: **219 tests** repo-wide (209 unit + 10 integration).
`npm run infra:bootstrap` runs end-to-end against the live stack and is safe to re-run
(verified: exit 0 twice).

### Files

```
infra/bootstrap.ts                                    bootstrap(), ensureTable (exported)
packages/test-support/src/dynamo.ts                   useTestDynamoTable
packages/test-support/src/index.ts                    §4.7 surface, grown
packages/test-support/test/bootstrap.int.test.ts      4 tests (int)
packages/test-support/test/dynamo-table.int.test.ts   3 tests (int)
packages/test-support/test/ensure-table.test.ts       15 tests (unit, recording client)
packages/config/test/secret-refs.int.test.ts          3 tests (int)
test/setup.ts                                         loads .env for the integration project
```

### The section-03 integration point, resolved

The plan (line 113) flagged that `useTestDynamoTable` cannot build
`{ ...process.env, IDEMPOTENCY_TABLE: name }` because `packages/test-support/src/**` is
lint-banned from `process.env`, and offered two options. **Chosen: `@app/config` merges
internally.** A new `resetConfigWith(overrides)` merges over the retained source and returns
the fresh Config; the retained source itself is never handed to a caller.

The first attempt exported a `configSource()` accessor instead — code review correctly killed
it: it returns a full copy of the environment including `AUTH_JWT_SECRET` and `DATABASE_URL`'s
credentials, and ESLint's ban matches only the `process.env` member expression, so it would
have been a lint-clean, grep-clean bypass of the §6.6 fence for every package in the repo.

### Correctness fixes found by review

Full detail in `01-foundation/implementation/code_review/section-04-{review,interview}.md`.
The three that would have surfaced as someone else's bug:

1. **A wrong-shaped pre-existing table was adopted silently.** Swallowing
   `ResourceInUseException` accepted whatever table already existed — and LocalStack persists
   state in a volume, so a leftover with a composite key or PROVISIONED billing would be
   taken, "bootstrap complete" logged, exit 0. Section 09's conditional writes would then
   fail for reasons that look like application bugs. `ensureTable` now verifies the §3.3
   shape and throws. Confirmed against real LocalStack with a deliberately wrong table.
2. **The TTL guard checked status but not the attribute name.** TTL enabled on some other
   attribute passed silently, leaving every idempotency record alive forever with §4.5's
   48-hour expiry unenforced. All four statuses are now handled.
3. **`useTestDynamoTable` leaked its table whenever `beforeAll` threw after CreateTable** —
   one leaked table per failed run, in the very volume the helper exists to keep clean.

Plus: Vitest's default `sequence.hooks` is `'parallel'`, so a section-09 consumer's sibling
`beforeAll` could have read config before the re-point landed and silently bound to the
shared table (now pinned to `'list'`); four client-construction sites re-derived
endpoint+credentials and keyed on both, re-introducing the fail-**open**-to-real-AWS bug
`clientConfig()` exists to prevent; and root `setupFiles` was loading `.env` into unit
workers, making unit results depend on whether `infra:up` had run.

### Testing notes worth carrying forward

- **LocalStack does not reproduce the redundant-`UpdateTimeToLive` `ValidationException`**
  that real DynamoDB raises. Deleting the describe-first guard leaves the integration suite
  green. That is why `ensure-table.test.ts` exists as a **unit** test with a recording client
  — mutation-checked: removing the guard fails it.
- The secret-refs test asserts `AWS_ENDPOINT_URL` is defined *before* acting. Without that,
  a machine with ambient AWS credentials would reach real Secrets Manager, get
  `ResourceNotFoundException`, and the test would pass while proving the opposite of
  "routed via the endpoint".
- The no-op gate compares `TableId`/`CreationDateTime` rather than counting `ListTables`
  (capped at 100 names per page).

### Deviations / decisions

| Decision | Rationale |
|---|---|
| `resetConfigWith(overrides)` added to `@app/config`; `configSource()` stays internal. | See above — the sanctioned "config merges internally" option. |
| `ensureTable` is exported from `infra/bootstrap.ts`. | The TTL guard is unobservable through LocalStack; a unit test with a recording client is the only way to pin it. |
| `test/setup.ts` + `setupFiles` on the **integration project only**. | `npm test` runs `vitest run` with no `--env-file`, so integration suites had no way to reach the stack. The unit project deliberately gets none. |
| `sequence: { hooks: 'list' }`. | Helpers that re-point config in their own `beforeAll` must land before a consumer's sibling hook reads it. |
| `@app/test-support` also exports `disposeConfig` (not in §4.7). | Recorded in the index comment for the DoD-2 audit. |
| A table stuck in `DELETING` still gives an opaque waiter timeout. | Accepted; low frequency, nothing silently wrong. |

### Contracts discharged

- **Section 06** may assume `wallet-events` exists — killing the `FailedEntryCount: 0` false
  green — and that a wrong-shaped table fails loudly rather than silently.
- **Section 09** may assume `useTestDynamoTable()` gives a suite-private table with the §3.3
  shape and TTL on `ttl`, that `getConfig().idempotency.tableName` points at it *inside test
  bodies*, and that the previous name is restored afterwards. Read the name from the handle,
  not from a sibling `beforeAll`.

## Gate (definition of done for this section)

1. `bootstrap.test.ts` *(int)* green: table exists with TTL enabled on `ttl`, bus exists, twice-run is a no-op that throws nothing.
2. `secret-refs.test.ts` *(int)* green: literal passes through; `secretsmanager://` reference is routed to resolution via the endpoint, never used verbatim.
3. `npm run infra:bootstrap` works end-to-end against the running Compose stack and is safe to re-run.
4. `npm run verify` (typecheck && lint && test, sequential) green — in particular, no `process.env` or literal-endpoint lint/grep violations introduced by the new source files.
5. One commit carrying the stage letter **D** in the message.

Downstream contract this section discharges: section-06's outbox integration tests may now assume `wallet-events` exists (killing the `FailedEntryCount: 0` false green), and section-09 may now assume `useTestDynamoTable` and the `IdempotencyKeys` shape.

---

The section content above is the complete output for `/Users/johnpaulgabule/Documents/Project/system-design-projects/digital-wallet-system-design/01-foundation/sections/section-04-bootstrap-dynamo.md`. Key sourcing decisions: the `IdempotencyKeys` control-plane shape comes from spec §3.3, the swallowed error names and script behavior from spec §6.7's prose, the TTL describe-first guard is derived from the "second run throws nothing" gate, the `secret-refs` test is specified per claude-plan.md Stage D's parenthetical (parser routing under test, since Compose `SERVICES` excludes Secrets Manager), and the `resetConfig`/`process.env` lint tension in test-support is flagged as an explicit integration point with section-03.