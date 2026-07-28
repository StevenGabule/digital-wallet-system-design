# Section 03 — `@app/config`: env → frozen Config, AWS client factories, `redis()`, reset/disposal

**Plan stage:** C · **Depends on:** section-01-scaffold (repo skeleton, ESLint/vitest config, `.env.example`), section-02-clock-core (`@app/core` exists; package chain is `clock → core → config`) · **Blocks:** section-04-bootstrap-dynamo, section-05-db-migrations, section-07-auth · **Tests:** unit only — no Compose stack needed for this section's gate.

Commit at the end of this section with the stage letter **C** in the message, after `npm run verify` (typecheck && lint && test, sequential) is green.

## 1. Why this package exists (context)

`@app/config` is the single place environment state enters the system, and it enforces the project non-negotiable: **local vs. cloud is `AWS_ENDPOINT_URL` and nothing else** (Redis has its own `REDIS_URL` — Redis is not AWS). Every AWS client in every later split is built from the factories here; the two `endpoint !== undefined` expressions in this package are the *entire* local/cloud difference in the codebase. There is no `NODE_ENV`, no `isLocal`, no per-environment branching anywhere else, and that is lint- and test-enforced (the grep/lint enforcement test itself lands in section-10; the lint rules were installed in section-01).

Authority order: `spec.md` is normative and its **§12 amendment appendix outranks §1–§11**. The relevant amendments for this section are §12.1 (R10 `redis()`), §12.14 (`resetConfig` disposes memoized clients), §12.16 (`AUTH_JWT_SECRET` ≥ 32 chars). Spec signatures must be reproduced byte-for-byte — twelve later splits were specced against them.

Rules inherited from the scaffold that constrain this code:

- `process.env` may be read in exactly **one file**: `packages/config/src/env.ts`. ESLint bans it everywhere else (overrides exist for `**/*.test.ts`, `**/test/**`, `infra/**`, `vitest.config.ts`).
- The identifiers `NODE_ENV`, `isLocal`, `IS_LOCAL`, `isProduction`, `isTest`, `LOCALSTACK` are ESLint errors under `packages/**` and `services/**` — do not write them anywhere in this package.
- tsconfig is `strict` + `erasableSyntaxOnly` (no enums/namespaces/param-properties) + `verbatimModuleSyntax` (`import type` for type-only imports) + `exactOptionalPropertyTypes` + `noUncheckedIndexedAccess`. Relative imports carry `.ts`. The package is `"type": "module"` with `"exports"` → `./src/index.ts` (already scaffolded).
- No build step; Node ≥ 24.12 runs `.ts` natively.

Dependencies to add to `packages/config/package.json`: AWS SDK v3 current (`^3.6xx`) — `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb`, `@aws-sdk/client-eventbridge`, `@aws-sdk/client-s3`, `@aws-sdk/client-sqs`, `@aws-sdk/client-sns`, `@aws-sdk/client-secrets-manager` (for `secretsmanager://` resolution), plus `redis@^4` for the R10 factory. `@aws-sdk/types` (or the SDK's re-export) supplies `AwsCredentialIdentity`.

## 2. Files

| Path | Purpose |
|---|---|
| `packages/config/src/env.ts` | **The only file in the repo permitted to touch `process.env`.** Reading, validation, coercion, `secretsmanager://` resolution, freeze + memoize. |
| `packages/config/src/index.ts` | Public exports: `Config`, `initConfig`, `getConfig`, `awsClientDefaults`, `dynamoDoc`, `eventBridge`, `s3`, `sqs`, `sns`, `redis`, `resetConfig`. AWS/redis factories may live in a sibling module (e.g. `aws.ts`) — only the `process.env` exclusivity of `env.ts` is mandated, not internal file layout — but they must **not** read `process.env`; they read `getConfig()`. |
| `packages/config/test/env.test.ts` | Unit tests, written first. |
| `packages/config/test/aws-clients.test.ts` | Unit tests, written first. |
| `packages/test-support/src/index.ts` | Grows alongside: re-export `resetConfig` with the spec §4.7 signature `resetConfig(env: NodeJS.ProcessEnv): Promise<Config>`. test-support is dev-only and lint-fenced to `*.test.ts` and `infra/`. |

Not in this section (reference only): `packages/config/test/secret-refs.test.ts` *(int)* lands in section-04 (it needs the Compose stack workflow); `packages/config/test/aws-endpoint-url-only.test.ts` (the §6.6 source-tree grep) lands in section-10.

## 3. Tests first

Write these, watch them fail, then implement. Both suites are pure unit tests — pass a synthetic env object as `initConfig(source)` / `resetConfig(env)` rather than mutating real `process.env` (the `source?: NodeJS.ProcessEnv` parameter exists for exactly this).

`packages/config/test/env.test.ts`

- Test: missing `DATABASE_URL` throws at `initConfig` **naming the variable** in the error message (boot-time failure, never at first use).
- Test: `AUTH_JWT_SECRET` shorter than 32 chars is rejected (§12.16).
- Test: `getConfig()` before `initConfig()` throws; with a minimal valid env, every documented default from the §4.2 table (reproduced below) lands in the returned `Config`.
- Test: a `secretsmanager://<name>` value in a `*_SECRET` variable is detected and routed to the resolution path; a literal value passes through untouched. This is the **unit half** — assert detection/parsing (e.g. via an exported reference-parser helper or observable routing behavior), not actual LocalStack resolution; the integration half is section-04's `secret-refs.test.ts`.

`packages/config/test/aws-clients.test.ts`

- Test: `awsClientDefaults()` with `AWS_ENDPOINT_URL` unset → `endpoint === undefined`, `credentials === undefined`; with it set → the endpoint is applied and credentials are the static `test`/`test` pair; **nothing else differs** between the two returns. Assert on `awsClientDefaults()`'s return value, not on AWS SDK client internals (the SDK's resolved-config shape is not a stable assertion target).
- Test: `s3()` alone gets `forcePathStyle` when the endpoint is set (`forcePathStyle === false`/absent when unset); `redis()` ignores `AWS_ENDPOINT_URL` entirely — it is built from `REDIS_URL` only.
- Test: `resetConfig` disposes memoized clients — after `resetConfig` with a changed `IDEMPOTENCY_TABLE` and/or changed `AWS_ENDPOINT_URL`, freshly obtained config/clients reflect the new values; the pre-reset memoized instances are not returned (§12.14).

## 4. Public surface (spec §4.2, byte-for-byte)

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

Plus, per §12.1 (R10): memoized `redis(): RedisClient` built from `REDIS_URL`. Plus the reset entry point (see §7 below).

### Environment variable table (spec §4.2 — validation + defaults are normative)

| Env var | Default | Note |
|---|---|---|
| `DATABASE_URL` | — | required |
| `DB_POOL_MAX` | `20` | the write path's real ceiling |
| `DB_STATEMENT_TIMEOUT_MS` / `DB_IDLE_IN_TX_TIMEOUT_MS` | `5000` / `10000` | consumed by `@app/db` (section-05) as **Pool config options** |
| `DB_TX_MAX_RETRIES` / `DB_TX_RETRY_BASE_MS` / `DB_TX_RETRY_CAP_MS` | `5` / `20` / `500` | serialization retries, full-jitter bounds |
| `AWS_REGION` | `us-east-1` | |
| `AWS_ENDPOINT_URL` | unset | **the only local/cloud switch** |
| `IDEMPOTENCY_TABLE` | `IdempotencyKeys` | per-worker suffix in tests (section-04's `useTestDynamoTable` re-points it via `resetConfig`) |
| `EVENT_BUS_NAME` | `wallet-events` | |
| `OUTBOX_POLL_INTERVAL_MS` · `_BATCH_SIZE` · `_CLAIM_TIMEOUT_MS` · `_MAX_ATTEMPTS` · `_RETENTION_DAYS` | `200` · `100` · `30000` · `10` · `7` | |
| `AUTH_JWT_SECRET` / `AUTH_ISSUER` | — / `wallet-local` | secret required; **≥ 32 chars** (§12.16); may be a `secretsmanager://` reference |
| `LOG_LEVEL` / `SERVICE_NAME` / `PORT` | `info` / process name / `3000` | |
| `REDIS_URL` / `OPENSEARCH_URL` | `redis://127.0.0.1:56380` / `http://127.0.0.1:59201` | Compose host ports |

Three `Config` fields have no env var in the table; give them fixed, code-documented defaults (they are not test-asserted): `db.idleTimeoutMs` (suggest `10000`), `auth.clockSkewSec` = `30` (spec §4.4's 30 s skew), `http.bodyLimitBytes` (suggest `1048576`). Do **not** add env knobs for them, and do **not** add an env var for the 48 h idempotency TTL — spec §4.2 pins it as a constant (`172800`, owned by section-09): "a knob invites re-litigating it."

## 5. `initConfig` behavior

- Reads `source ?? process.env` **once**, only in `env.ts`. Validates and coerces every variable per the table (numbers parsed and checked; `log.level` restricted to the union; a missing required variable throws at boot **naming the variable** — never at the first request that needs it).
- Rejects `AUTH_JWT_SECRET` shorter than 32 characters (§12.16). The check applies to the *resolved* secret value.
- `initConfig` is async for exactly one reason: any variable whose name ends in `_SECRET` may hold either a literal or a `secretsmanager://<name>` reference, resolved at boot via a Secrets Manager client. Chicken-and-egg note: this resolution happens *during* `initConfig`, before the frozen `Config` exists, so the resolver must construct its `SecretsManagerClient` directly from the already-parsed `AWS_REGION`/`AWS_ENDPOINT_URL` values (same two-branch shape as `awsClientDefaults`), not via `getConfig()`. The Compose stack has no Secrets Manager service, so local values are literals; naming the reference form now makes the future compliance move a value change, not a code change.
- Freezes the result (deep — the nested objects too) and memoizes it. A second `initConfig` call returns the memoized instance; `resetConfig` is the only way to re-read the environment.
- `getConfig()` throws if `initConfig` has not completed.

## 6. AWS client factories and `redis()`

The normative snippet — this is the entire local/cloud difference in the codebase:

```ts
// awsClientDefaults(), in full — this is the entire local/cloud difference in the codebase
const endpoint = getConfig().aws.endpointUrl;
return { region: getConfig().aws.region,
         endpoint,                                       // undefined ⇒ real AWS
         credentials: endpoint ? { accessKeyId: 'test', secretAccessKey: 'test' } : undefined };
// s3() additionally passes forcePathStyle: endpoint !== undefined
```

`credentials: undefined` selects the SDK's default provider chain (IAM role in cloud). Both branches derive from the single switch. `forcePathStyle` is **S3-only** — no other factory sets it.

- `dynamoDoc()` wraps a `DynamoDBClient` in `DynamoDBDocumentClient` (from `@aws-sdk/lib-dynamodb`); `eventBridge()`, `s3()`, `sqs()`, `sns()` build their respective clients. All are **memoized per process** — one instance each until disposed.
- `exactOptionalPropertyTypes` gotcha: AWS SDK constructor option types declare `endpoint?`/`credentials?` as optional, so you cannot pass explicit `undefined` — use **conditional spread** (`...(endpoint !== undefined ? { endpoint, credentials: … } : {})`) when feeding `awsClientDefaults()`'s return into a client constructor. The `awsClientDefaults()` *return type* keeps the explicit `| undefined` members exactly as spec'd.
- `redis()` (§12.1/R10): memoized `RedisClient` built with `createClient({ url: getConfig().redisUrl })` from `redis@^4`. It is **explicitly not part of the AWS switch** — it never consults `AWS_ENDPOINT_URL`. 01 declares it and does not use it (split 06 does); do not eagerly `connect()` — return the created client and leave connection lifecycle to consumers.

## 7. `resetConfig` — disposal of everything memoized (§12.14)

`resetConfig(env: NodeJS.ProcessEnv): Promise<Config>` clears the memoized `Config`, **disposes every memoized client** — `.destroy()` on each AWS client, and the Redis client (disposal must be safe whether or not `connect()` was ever called) — then re-runs `initConfig(env)` and returns the fresh `Config`.

Why this is load-bearing: a stale memo makes later overrides *silently not take*. Downstream consumers of exactly this behavior: section-04's `useTestDynamoTable` re-points `IDEMPOTENCY_TABLE` per suite; section-06's reclaim/at-least-once suites run `OUTBOX_CLAIM_TIMEOUT_MS=100` via `resetConfig`; section-09's `store-unavailable.test.ts` points `IDEMPOTENCY_TABLE` at a nonexistent table. If a memoized `DynamoDBDocumentClient` (or the frozen config) survives the reset, those tests target the wrong table/endpoint and pass or fail meaninglessly.

Placement: implement the mechanism in `@app/config` (it owns the memo caches) and export it; re-export it from `@app/test-support` with the spec §4.7 signature — test-support is the sanctioned import surface for tests (lint-fenced to `*.test.ts` and `infra/`), and it grows alongside each section.

## AS BUILT (post-implementation)

`npm run verify` green; **194 unit tests** repo-wide, 56 of them in this package. No Docker.

### Files

```
packages/config/src/env.ts     the only process.env reader; Config, validation, secret refs
packages/config/src/store.ts   memoized Config + generation-guarded init
packages/config/src/aws.ts     awsClientDefaults, clientConfig, the six factories, disposal
packages/config/src/index.ts   public surface (§4.2 + redis + resetConfig/disposeConfig)
packages/config/test/env.test.ts          26 tests
packages/config/test/aws-clients.test.ts  30 tests
packages/test-support/src/index.ts        re-exports resetConfig, disposeConfig
```

Dependencies added to `@app/config`: the seven AWS SDK v3 clients, `@aws-sdk/types`,
`redis@^4`, and `@app/core` (the plan's `clock → core → config` chain).

### Correctness fixes found by review

Full detail in `01-foundation/implementation/code_review/section-03-{review,interview}.md`.
Both mechanisms this section exists to deliver were unguarded:

1. **`resetConfig` could silently lose to an in-flight `initConfig`.** `clearConfig()`
   cleared the pending promise but could not cancel the running `buildConfig`, whose `.then`
   still installed its result. A reset overlapping an init resolved with the *new* Config
   while `getConfig()` returned the *old* one forever — precisely the §12.14 silent-non-take,
   inside the mechanism written to prevent it. Fixed with a generation counter.
2. **Disposal was not atomic.** One throwing `destroy()` aborted the loop before
   `awsClients.clear()`, leaving the process uninitialized *and* holding memoized dead
   clients built against the previous endpoint. Registries are now emptied first and each
   teardown isolated.

Also: the `clientConfig` conditional spread keyed on `endpoint && credentials`, which failed
**open** to real AWS if they ever disagreed; `forcePathStyle` re-read the config
independently of the value the S3 client was built with; the inner `DynamoDBClient` was
never disposed; `quit()` on teardown could hang a `beforeEach`; an explicitly-empty variable
silently fell through to its default (a live hazard for section-04's per-worker
`IDEMPOTENCY_TABLE` suffix).

The three most important new regression tests were **mutation-checked** — each was run
against the unfixed code and confirmed to fail.

### Decisions / deviations

| Decision | Rationale |
|---|---|
| `initConfig`'s public signature is exactly `(source?: NodeJS.ProcessEnv)`. The secret-resolver injection lives on the internal `buildConfig` / `store.initConfig`, which unit tests import by relative path. | A public hook for substituting the JWT-secret resolver does not belong on the surface of the package that owns secret loading. Keeps §4.2 byte-for-byte. |
| No generic `*_SECRET` suffix scan. `AUTH_JWT_SECRET` is resolved by name; `resolveSecretValue` is the named extension point. | A scan would be dead code: nothing but `Config.auth.jwtSecret` consumes a resolved secret, so any other `*_SECRET` value would have nowhere to go. The plan's comment was corrected to match. |
| `ConfigError extends AppError` (`config_invalid`, 500) rather than `Error`. | One error hierarchy. The plan's own package chain is `clock → core → config`. |
| An explicitly-empty variable is an error — except `AWS_ENDPOINT_URL`, where empty means "unset ⇒ real AWS". | Silently defaulting an empty `IDEMPOTENCY_TABLE` would collapse section-04's per-worker isolation with no error to show for it. |
| Integer bounds are per-variable: min `0` by default, min `1` only where a zero is meaningless. | `DB_TX_MAX_RETRIES=0` ("no serialization retries") is a legitimate setting section 05 may want. |
| Extra exports beyond §4.2: `clientConfig`, `ClientConfig`, `s3ClientConfig`, `disposeConfig`, `ConfigError`, `isSecretRef`, `parseSecretRef`, `SecretResolver`. `secretsManagerConfig` and `buildConfig` are exported from `env.ts` but **not** from the package index. | `clientConfig`/`s3ClientConfig` let tests assert what the factories actually consume; `secretsManagerConfig` makes the chicken-and-egg constraint directly assertable without a network call. |

### Contracts for later sections

- **Section 04:** `useTestDynamoTable` re-points `IDEMPOTENCY_TABLE` through `resetConfig`,
  which is now safe against both concurrency and a throwing teardown. An empty table name is
  a boot error, not a silent fall-back to the shared table.
- **Section 04's `secret-refs.test.ts`:** the production path is
  `resolveFromSecretsManager` → `secretsManagerConfig(region, endpoint)`. The unit half here
  pins both branches of that config; the integration half is 04's.
- **Sections 06 / 09:** `resetConfig(env)` (also re-exported from `@app/test-support`) is
  safe in a `beforeEach`; every AWS client and the redis client are disposed.
- **Section 08:** `disposeConfig()` is the service shutdown path.
- **Section 10's §6.6 grep:** the only `process.env` read is `realEnv()` in
  `packages/config/src/env.ts`; `realEnv` is deliberately not re-exported from the index.

## 8. Done criteria (gate)

1. `env.test.ts` and `aws-clients.test.ts` green, including the secret-length rejection and the `resetConfig` disposal case. Unit only — no Docker required.
2. `npm run verify` green (typecheck, lint — confirming no `process.env` outside `env.ts` and no banned identifiers — then tests).
3. Exports match spec §4.2 byte-for-byte, plus `redis()` and `resetConfig`; `@app/test-support` re-exports `resetConfig`.
4. One commit, stage letter **C** in the message.