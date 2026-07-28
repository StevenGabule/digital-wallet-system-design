# Section 04 — code review (subagent)

Reviewer verified the two weak spots I had already self-caught (the recording-client unit
test for the TTL guard, and the tightened secret-refs assertions) are sound, and found more.

## HIGH
- **H1 `configSource()` is a lint-clean bypass of the §6.6 fence.** Exported from the
  `@app/config` index, it returns a full copy of the environment — `AUTH_JWT_SECRET`,
  `DATABASE_URL` with credentials. ESLint only matches the `process.env` member expression
  and section 10's grep only greps for `process.env`, so neither fires. Any package could
  read the JWT secret. The plan sanctioned exposing the retained source *internally*; this
  was a third, unsanctioned shape, and an unsigned-off addition to §4.2.
- **H2 Swallowing `ResourceInUseException` adopts a wrong-shaped table sight unseen.**
  LocalStack persists state in a volume; a leftover `IdempotencyKeys` with a composite key or
  PROVISIONED billing would be accepted, logged "bootstrap complete", exit 0 — and section
  09's conditional writes would then fail for reasons that look like application bugs.
- **H3 The TTL guard checked status only, and only for `DISABLED`.** TTL enabled on a
  *different* attribute passed silently, so every §4.5 idempotency record would live forever
  with the 48-hour expiry unenforced. `DISABLING` was likewise skipped.
- **H4 `useTestDynamoTable` leaked the table whenever `beforeAll` threw after CreateTable.**
  `tableName` was assigned last, so `afterAll` returned early and never deleted — one leaked
  table per failed run, forever, in the volume the helper's own comment says it guards.

## MEDIUM
- M1 Vitest's default `sequence.hooks` is `'parallel'`: a section-09 consumer's sibling
  `beforeAll` could read config before the re-point landed and silently bind to the shared
  table.
- M2 The config re-point was never restored, so a second `describe` in the same file ran
  against a deleted table.
- M3 `lastSource` was recorded before the build, so it retained a poisoned env after a failed
  init — contradicting its own doc comment.
- M4 Four client-construction sites re-derived endpoint+credentials and keyed on both,
  re-introducing the fail-**open** bug `clientConfig()` exists to prevent: a disagreement
  would send CreateTable/DeleteTable to **real AWS**.
- M5 `setupFiles` at the root loaded `.env` into unit workers too, so unit results depended
  on whether `infra:up` had run and an `initConfig()` that should throw would quietly succeed.
- M6 The `vitest.config.ts` comment stated the wrong mechanism for the connection budget.
- M7 `.env` discovery was cwd-relative.
- M8 `ListTablesCommand({})` is capped at 100 names — the no-op gate could go red spuriously
  once test tables accumulate.

## LOW
- L1 The main-guard built a file URL by string concatenation; a `#` or `?` in the repo path
  would silently no-op and exit 0.
- L2 The check-then-act TTL guard was not concurrency-safe.
- L4 `eventBridge()` was never destroyed in the CLI path.
- L5 `Math.random().toString(36).slice(2,10)` can yield a short or empty suffix.
- L6 The index comment claimed "exactly §4.7" while exporting `disposeConfig`.
- L7 Imports not declared as dependencies (npm hoisting only); a nested second copy of
  `@aws-sdk/client-dynamodb` would break the `instanceof ResourceInUseException` check.

## Residual weakness in my own secret-refs fix (reviewer's catch)
Nothing pinned *which* endpoint the call reached. On a machine with ambient AWS credentials
the SDK would hit real Secrets Manager, answer `ResourceNotFoundException`, and the
assertions would match — going green while proving the opposite of "routed via the endpoint".
