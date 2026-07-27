# Research — Split 01 Foundation

Web research, 2026-07-27. No codebase research (user's call — plan from spec alone).
Sources cited inline; every claim below was cross-validated by the researcher against
official docs or release notes. Items marked **⚠ spec-impacting** contradict or refine
`spec.md` and must be reflected in the plan.

---

## 1. Node native TypeScript type stripping

| Node version | Status |
|---|---|
| 22.6 | introduced behind `--experimental-strip-types` |
| 22.18 / 23.6 | **on by default, no flag** |
| **24.12 / 25.2** | **stable** |
| 26.0 | `--experimental-transform-types` removed; non-erasable syntax hard-errors |

- **⚠ spec-impacting:** spec §10 pins "Node ≥ 22.6 with `--experimental-strip-types`". As of
  July 2026 the recommended LTS is **Node 24** (24.18 current; 22 is in maintenance). Pin
  `"engines": { "node": ">=24.12" }` and use **no flag** in any script.
- Never rely on `--experimental-transform-types` (gone in 26). `erasableSyntaxOnly` is the
  static guard that keeps us off it — exactly as the manifest already requires.
- tsconfig set recommended by Node's own docs: `noEmit`, `target: esnext`,
  `module: nodenext`, `erasableSyntaxOnly`, `verbatimModuleSyntax` (type imports MUST be
  `import type` or stripping breaks at runtime), plus **one of**
  `rewriteRelativeImportExtensions` / `allowImportingTsExtensions` — pick one, not both.
  Manifest §2 names `allowImportingTsExtensions`; fine for a permanently no-build repo.
- Relative imports must carry `.ts` extensions at runtime.
- **No tsconfig `paths`** — the runtime ignores them. Internal aliases, if any, go through
  package.json `imports` (`#subpath`), which Node resolves natively.
- **Workspace symlink nuance:** Node refuses to strip types under `node_modules`, but the
  check is on the **realpath** — npm-workspace symlinks escape it, so workspace packages may
  set `"exports": { ".": "./src/index.ts" }` and be imported as `@app/*` directly. Two
  consequences: never run with `--preserve-symlinks`; these packages are unpublishable
  (irrelevant here).
- Vitest transforms TS itself (esbuild) — zero Vitest config needed for strip-types repos.
  Since the runtime never type-checks, `tsc --noEmit` in `verify` is the only type gate.

## 2. Fastify v5 — the idempotency middleware's substrate

- Pin **`fastify@^5.10.0`** (5.8.5 was a CVE fix; don't float below), `fastify-plugin@^5`.
- Lifecycle: `onRequest → preParsing → parse → preValidation → validate(400) → preHandler →
  handler → preSerialization → onSend → send → onResponse`. So `preHandler` sees the
  **parsed and schema-validated** body — the spec's §5.3 mount point is correct as written,
  and a malformed body 400s before any key is claimed, as §5.3 claims.
- **`onSend` runs for error responses too** — every 4xx/5xx branch routes through it, and it
  is the only hook that sees the final serialized payload. Spec §6.2's "completion runs in
  `onSend`" is sound for both outcome directions. `onResponse` has no payload param —
  metrics only.
- **⚠ plan-impacting caveats the spec doesn't mention:**
  - An error thrown *inside* `onSend` re-enters error handling and can re-invoke `onSend`
    for the replacement payload → guard the completion write with a per-request
    "already recorded" flag.
  - `reply.hijack()` / `reply.raw` bypass `onSend` entirely — nothing in 01 uses them; note
    as a constraint on route authors.
  - **v5 prohibits `decorateRequest` with reference-type defaults** (shared across
    requests). Decorate with `null` and assign per-request: `decorateRequest('idempotency', null)`.
  - v5 requires full JSON Schemas (`type` mandatory); Ajv 8 with
    `{ coerceTypes: 'array', useDefaults: true, removeAdditional: true }` defaults;
    validation errors carry `FST_ERR_VALIDATION` + `err.validation` + `err.validationContext`.
  - Plugins must be purely async or purely callback — no mixing.

## 3. node-postgres for the SERIALIZABLE write path

- Pin **`pg@^8.22.0`** (needs ≥ 8.20 for `onConnect`).
- Retry pattern confirmed: `err.code ∈ {'40001','40P01'}` → restart the whole transaction.
  **After a successful `ROLLBACK` the connection is reusable** (`release()` back to the
  pool); only when `ROLLBACK` itself throws is the connection dead — `client.release(err)`
  destroys it. This refines spec §6.1's "fresh connection each attempt": correct to
  re-`connect()` per attempt, and the rollback-failure path must destroy, not release.
- **⚠ spec-simplifying:** `statement_timeout` and `idle_in_transaction_session_timeout` are
  **first-class Pool config options** in current pg — no `pool.on('connect')` `SET` hack
  (spec §6.1 table prescribes per-connection `SET`; the config option is the cleaner
  mechanism, same semantics). The `connect` *event* doesn't await async work; if async
  per-connection setup is ever needed, use the `onConnect` pool option (≥ 8.20).
- OID 20 (BIGINT) arrives as string by default. Register the parser **per-pool via the
  `types` config option**, not `pg.types.setTypeParser` globally — a global mutates the
  shared module instance for every consumer in the monorepo. Spec §4.1 wants
  assert-safe-integer-then-number (not BigInt); the per-pool custom parser does that.
  NUMERIC (OID 1700) stays a string — exactly what spec §4.1 says 11 consumes.
- `search_path` per test schema: config-object form `options: '-c search_path=…'` — avoid
  the URL form (`?options=…`), which has a known URL-encoding footgun (node-postgres#2629).
  Spec §6.4 says "connection string carries options" — use the config object instead.
- Always attach `pool.on('error')` — an idle-client error with no listener crashes the
  process.

## 4. LocalStack — DynamoDB + EventBridge fidelity

- **⚠ spec-impacting, highest severity:** spec §6.7 pins `localstack/localstack:3`.
  **`ReturnValuesOnConditionCheckFailure: 'ALL_OLD'` does not work on 3.x** — it landed with
  the DynamoDB Local 2.x upgrade in LocalStack 4.0. Spec §6.2's claim mechanism ("the
  existing item arrives in the exception, no second round trip") silently degrades on `:3`.
  Also relevant: LocalStack abandoned semver after 4.14 (Feb 2026), archived the repo
  2026-03-23, and CalVer images (`2026.x`) require an auth token; pre-2026 tags keep running
  token-free. **Pin `localstack/localstack:4.14`** — last token-free tag, has the DynamoDB
  fix — and note the CalVer+token path as the upgrade trigger.
- **DynamoDB conditional writes**: high fidelity (real DynamoDB Local engine). Trust it.
- **DynamoDB TTL**: expired items are only physically deleted by an optional 60-minute
  sweeper (`DYNAMODB_REMOVE_EXPIRED_ITEMS=1`). **Tests must never await TTL deletion** —
  assert on the stored `ttl` attribute value (which is what spec §9's `ttl.test.ts` already
  does — keep it that way). Mirrors real AWS, where TTL lags up to ~48 h.
- **⚠ spec-impacting:** EventBridge `PutEvents` on LocalStack **does not enforce the
  10-entry limit and does not produce per-entry partial failures** (returns
  `FailedEntryCount: 0` for invalid entries; both filed upstream, unresolved at archive
  time). Spec §9's `partial-batch.test.ts` *(int)* cannot run against LocalStack — it must
  be a **unit test with a stubbed `EventPublisher`/mocked SDK response**, and the 10-entry
  chunking is enforced (and unit-tested) in our client wrapper.
- EventBridge rules → SQS targets: supported by the native provider. If event patterns stay
  trivial (match on `detail-type`), the default engine is fine; `EVENT_RULE_ENGINE=java`
  exists if parity on complex patterns ever matters.
- Health check: `GET /_localstack/health` is current — spec §6.7's healthcheck is correct.
- SDK v3 against LocalStack needs only `endpoint` + `region` + static `test`/`test`
  credentials; `forcePathStyle` is **S3-only** — spec §4.2 already scopes it that way.

---

## Testing setup (protocol requirement)

New project; conventions locked by manifest §2 and spec §9: **Vitest**, integration tests
against the live Compose stack (Postgres 16, LocalStack 4.14, Redis 7, OpenSearch 2),
`useTestSchema()` per suite + `truncateAll()` between tests, no rolled-back-transaction
isolation, concurrency claims proven with `Promise.all`. TDD order: failing test first.

## Version pins the plan should carry

| Dependency | Pin | Why |
|---|---|---|
| Node | `>=24.12` engines; no flags | stripping stable; 22 in maintenance |
| TypeScript | `^5.8` | `erasableSyntaxOnly` |
| fastify | `^5.10.0` | CVE floor; v5 lifecycle facts above |
| fastify-plugin | `^5` | matches v5 |
| pg | `^8.22.0` | `onConnect`, timeout config options |
| pino | `^9` | current major |
| @aws-sdk/* (v3) | `^3.6xx` current | DynamoDBDocumentClient, EventBridge, S3, SQS, SNS |
| vitest | `^3` | current major |
| localstack image | **`4.14`** | last token-free tag; ≥4.0 required for `ALL_OLD` |
| postgres image | `16-alpine` | manifest §2 |
