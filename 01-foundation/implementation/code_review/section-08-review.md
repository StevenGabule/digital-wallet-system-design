# Section 08 — code review (subagent)

Verified sound: ALS propagation, the correlation echo, the 5xx generic message on the wire,
and the TxInDoubt disposition write are all genuinely proven. The 404 path does get a real
context (Fastify copies root hooks into the 404 context at `preReady`, after the fp-wrapped
`requestContextPlugin` installed its `onRequest`).

## HIGH
- **Every Fastify 4xx framework error was reported as 500.** The classifier was
  `validation → AppError → else 500`, but `FST_ERR_CTP_BODY_TOO_LARGE` (413),
  `FST_ERR_CTP_INVALID_MEDIA_TYPE` (415) and the `SyntaxError` from malformed JSON (400) are
  none of those and already carry a correct `statusCode`. **The `bodyLimit` deliverable had
  no correct wire behaviour at all.** Client garbage polluted the 5xx SLO, and a 500 tells
  clients to retry something that can never succeed.
- **`throw null` crashed the handler and dropped the envelope.** `(err as {code?}).code` on
  null throws inside the error handler; Fastify falls back to its own shape, so the one
  response in the system with no `error.code` and no `correlationId` also carried the
  internal TypeError text.
- **`/healthz` called `getPool()` outside the try**, so a config or pool-construction failure
  answered 500 instead of the contracted 503.
- **`services/api`'s shutdown chain had unhandled rejections** (`.finally` after `.catch`,
  whole chain `void`-ed) — a rejecting `closePool()` would abort the process mid-drain,
  killing the requests it was draining. Two SIGTERMs ran the teardown twice.
- **Signal handlers were registered before `await listen`**, so a signal in that window
  closed a not-yet-listening instance and made `listen()` reject. No `try/catch` on `listen`
  either: `EADDRINUSE` exited with a bare stack trace and no cleanup.

## MEDIUM
- The principalId fold-in had **zero** coverage — the test named for it never sent an
  `Authorization` header and never read `current_setting('wallet.principal_id')`. Deleting
  the whole preHandler left the suite green.
- The healthz 503 test repointed process-wide config at a dead port with **no `try/finally`**:
  one failed assertion would have left `DATABASE_URL` broken for the truncate, the next test
  and teardown.
- "Logs the real message" **never exercised the handler** — it built a fresh logger and
  logged directly. A test of pino.
- "Does not touch the idempotency context" was **vacuous**: the route never installed a
  context, so it would hold even if the handler marked `retain` unconditionally.
- `correlationId` was asserted only as `toBeTypeOf('string')`, so a regression shipping the
  literal `'unset'` would pass — on exactly the responses where it matters most.
- The deadline abandons the query rather than cancelling it, and the pool has no
  `connectionTimeoutMillis`; `/healthz` therefore reports degraded when the *pool* is busy
  even if Postgres is healthy. Fine for readiness, a restart loop for liveness.
- 4xx logged at `error` level.
- Undeclared workspace deps: `services/api` imports `@app/db`; test-support imports
  `@app/core`.

## LOW
- The recorded ALS limit is fair, but the sync-hook mandate is now enforced by a comment
  alone; under Node 24's AsyncContextFrame the async variant's behaviour is version-dependent.
- `enterWith` on a keep-alive socket means the store outlives the request — a stale
  `principalId` is a *wrong* audit attribution, worse than a missing one.
- The validation message hardcoded "body" though `validationContext` may be params/query/headers.
- No `reply.sent` guard.
- `useTestServer` could leak a listening socket if `address()` threw after `listen`.
- `authHeader()` at describe scope throws `ConfigError`, not the §S23 message.
- `idempotencyHeader` minted a `req_` prefix, colliding visually with requestIds.
- The healthz timeout upper bound (5 s) would not catch a regression to a 4 s deadline.
- Never covered: bodyLimit/413, `www-authenticate`, `retry-after`, headers-already-sent,
  `err` null/undefined, and `services/api` in its entirety.
