# Section 03 — review triage + interview

## Asked the user

Nothing. Every finding was a defect against the plan's own normative text, not a judgement
call. Two items looked like they might need a decision and did not:

- **M5 (`*_SECRET` suffix dispatch).** The plan says *"any variable whose name ends in
  `_SECRET` may hold either a literal or a `secretsmanager://` reference"*. Implementing a
  generic scan over `Object.keys(source)` would be dead code today: `AUTH_JWT_SECRET` is the
  only such variable and `Config.auth.jwtSecret` is the only consumer, so a resolved value
  for any other `*_SECRET` name would have nowhere to go. Fixed by making the comment
  describe what the code does and naming the extension point, rather than building the
  mechanism. The vacuous test that "proved" the dispatch was deleted.
- **M11 (`ConfigError extends Error`).** The plan states the package chain is
  `clock → core → config`, so depending on `@app/core` is the plan's own shape, not a new
  coupling. `ConfigError` now extends `AppError` with `code: 'config_invalid'`,
  `httpStatus: 500`.

## Verified by mutation, not by assertion

Each of the three most important new regression tests was run against the *unfixed* code to
confirm it actually catches the defect:

| Mutation | Result |
|---|---|
| remove the generation guard from `store.ts` (H1) | 1 failed / 25 passed |
| make `disposeClients` destroy without per-client isolation (H4) | 1 failed / 29 passed |
| make `eventBridge()` drop the endpoint (T3) | 1 failed / 29 passed |
| all restored | 56 passed |

## Fixed

| # | Fix |
|---|---|
| H1 | `store.ts` carries a module-level `generation` counter, bumped by `clearConfig()`. A build captures it before starting and installs `current` only if it still matches, so a superseded build cannot overwrite a newer Config. |
| H2 | The rejection handler clears `pending` only when it still owns the slot (`if (pending === p)`). |
| H3 | `initConfig` returns `current` immediately when one exists. |
| H4 | `disposeClients` snapshots and empties both registries *first*, then destroys each client in its own `try/catch`, then disposes redis. A throwing teardown can no longer leave dead clients memoized. |
| M1 | Teardown uses `disconnect()`, not `quit()`. |
| M2/M3 | One predicate, computed once: `clientConfig()` spreads on `endpoint !== undefined` alone, and `s3ClientConfig()` derives `forcePathStyle` from `base.endpoint` — the same value the client is built with, so the two cannot drift. |
| M4 | `AwsCredentialIdentity` imported from `@aws-sdk/types` (added as a dependency). |
| M5 | Comment corrected; extension point named. |
| M6 | `buildConfig` completes every synchronous check before the one potentially-networked step. |
| M7 | The inner `DynamoDBClient` is tracked explicitly and destroyed. |
| M8 | `initConfig`'s public signature is exactly `(source?: NodeJS.ProcessEnv)`. The resolver injection lives on the internal `buildConfig`/`store.initConfig`, which the unit tests import by relative path. |
| M9 | Per-variable minimums: `0` by default, `1` only where a zero is meaningless (`DB_POOL_MAX`, `OUTBOX_BATCH_SIZE`, `_CLAIM_TIMEOUT_MS`, `_MAX_ATTEMPTS`, `_RETENTION_DAYS`, `PORT`). |
| M10 | An explicitly-empty variable is an error for every key except `AWS_ENDPOINT_URL`, where empty means "unset ⇒ real AWS" and is documented as such. |
| M11 | `ConfigError extends AppError`; `@app/core` added as a dependency. |
| M12 | `/^-?\d+$/` guard before `Number()`. |
| M13 | `deepFreeze` skips already-frozen values, making it safe on cyclic input. |
| T1 | All five AWS clients are asserted destroyed, individually. |
| T2 | Both redis halves covered: never-connected, connected (asserting `disconnect()` is used and `quit()` is not), and a throwing `disconnect()`. |
| T3 | New suite asserts what the factories *consume* — each client's resolved `config.endpoint()` and `config.region()`, and `s3().config.forcePathStyle` on the client itself. `clientConfig()` is exported for the absent-vs-explicitly-undefined key assertion. |
| T4 | `secretsManagerConfig(region, endpoint)` is exported and both branches asserted, plus a test that resolution succeeds with the process uninitialized — which is what would catch a regression to `getConfig()` inside the resolver. |
| T5 | Deleted (could not fail). Replaced with "does not resolve a literal at all". |
| T6 | Reads `AUTH_JWT_SECRET` out of `.env.example` on disk. |
| T7 | Three new tests: overlapping reset-vs-init, failed-init-then-recovery, and concurrent `initConfig` calls installing exactly one Config. |

## Deferred

Nothing.
