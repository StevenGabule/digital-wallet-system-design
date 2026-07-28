# Section 03 — code review (subagent)

Confirmed clean: the single-switch invariant (`process.env` only in `env.ts`; no banned
identifier anywhere), every §4.2 row's name/default/coercion, the three fixed no-env-var
fields, no idempotency-TTL knob, the `Config` interface byte-for-byte, §12.16 applied to the
resolved value, `redis()` never consulting AWS_ENDPOINT_URL and not connecting eagerly,
`resetConfig` re-exported from `@app/test-support`.

## HIGH — both load-bearing mechanisms were unguarded
- **H1 `store.ts` — no generation guard.** `clearConfig()` clears `pending` but cannot cancel
  an in-flight `buildConfig`, whose `.then` still writes `current` unconditionally. A
  `resetConfig(NEW)` overlapping an `initConfig(OLD)` resolves with NEW while `getConfig()`
  returns OLD forever — the exact §12.14 silent-non-take, inside the mechanism written to
  prevent it. Sections 04/06/09 would target the wrong table/timeout and pass meaninglessly.
- **H2 `store.ts` — the rejection handler clears a slot it may not own.** Every awaiting
  caller runs the `catch`, so a late rejection can clobber a newer, valid in-flight build.
- **H3 `store.ts` — `initConfig` consulted only `pending`, never `current`,** so any path
  leaving `pending` undefined with `current` set would re-read the environment, breaking
  "resetConfig is the only way to re-read".
- **H4 `aws.ts` — disposal was not atomic.** One throwing `destroy()` aborted the loop, so
  `awsClients.clear()` never ran and redis was never disposed: the process ends up
  uninitialized *and* holding memoized dead clients built against the previous endpoint.

## MEDIUM
- M1 `quit()` on the teardown path drains pending commands and can hang a `beforeEach`.
- M2 the conditional spread keyed on `endpoint !== undefined && credentials !== undefined`,
  failing **open** to real AWS if the two ever disagreed.
- M3 four `endpoint`-checks in three spellings (plan pins two); `forcePathStyle` re-read the
  config independently of the value the S3 client was built with.
- M4 `AwsCredentialIdentity` redefined locally instead of imported from `@aws-sdk/types`,
  dropping `sessionToken`/`expiration` — a pinned-type deviation.
- M5 a comment claimed a `*_SECRET` suffix dispatch that did not exist.
- M6 the one networked step ran before cheap synchronous validation, so a boot missing
  `DATABASE_URL` did a Secrets Manager round trip and blamed `AUTH_JWT_SECRET`.
- M7 the inner `DynamoDBClient` was never registered for disposal — an undocumented
  lib-dynamodb assumption, across hundreds of resets.
- M8 `resolveSecret` was a public escape hatch on the package that owns JWT-secret loading.
- M9 invented `min: 1` bounds rejected legitimate zeroes (`DB_TX_MAX_RETRIES=0`).
- M10 an explicitly-empty variable silently fell through to the default — a hazard for
  section-04's per-worker `IDEMPOTENCY_TABLE` suffix.
- M11 `ConfigError extends Error`, bypassing the `AppError` family; no `@app/core` dep.
- M12 `Number()` accepted `'0x14'`, `'1e3'`, `' 20 '`.
- M13 `deepFreeze` had no `isFrozen` guard, so cyclic input would overflow the stack.

## Tests weaker than the plan required
- T1 only `dynamoDoc` destruction was verified; the other four and redis were not. Every
  other "disposal" assertion was `not.toBe(old)`, which proves only that the memo cleared.
- T2 the "never connected" redis test was vacuous (the guard short-circuits); the
  "was connected" half had no coverage.
- T3 nothing asserted a factory *receives* the endpoint — rewriting `dynamoDoc()` to drop it
  and hit real AWS kept the suite green. Same for `forcePathStyle` on the actual S3 client.
- T4 the secret test proved injection, not routing; the chicken-and-egg constraint the plan
  names (the resolver must not call `getConfig()`) had zero coverage.
- T5 "does not route a non-_SECRET variable" could not fail (see M5).
- T6 the `.env.example` test hardcoded the value instead of reading the file, so shortening
  the real one would not have been caught.
- T7 no coverage at all for H1–H4.
