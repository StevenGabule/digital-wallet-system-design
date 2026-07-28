# Section 08 — review triage + interview

## Asked the user

Nothing. Every finding was a defect against the plan's own text or a verifiable wire
behaviour.

## Verified before fixing

Probed the real envelope over HTTP:

```
oversized body      500  {"error":{"code":"internal_error", …}}      <- should be 413
malformed JSON      500  {"error":{"code":"internal_error", …}}      <- should be 400
throw null          500  {"statusCode":500,"error":"Internal Server Error",
                          "message":"Cannot read properties of null (reading 'code')"}
```

The third is the worst: no `error.code`, no `correlationId`, and the internal TypeError text
on the wire — the single response in the system that escaped the §5.1 envelope.

## Mutation-checked (each fails against the unfixed code)

| Mutation | Result |
|---|---|
| framework 4xx falls through to 500 | 2 failed |
| remove the null guard in the classifier | 1 failed |
| mark `disposition = 'retain'` unconditionally | 1 failed |

Plus, from earlier in the section: swapping `enterWithContext` for `runWithContext` kills all
three context-propagation cases.

## Fixed

| Finding | Fix |
|---|---|
| Framework 4xx → 500 | `classify()` honours a 400–499 `statusCode` on a non-AppError, with a **fixed** message per status (never `err.message`, which can carry internals) and a mapped code: 413 `payload_too_large`, 415 `unsupported_media_type`, 400 `invalid_request`, … `toErrorBody` still fails closed above 500, so this cannot become a leak. |
| `throw null` | `asRecord()` guards property access; a non-object throw classifies as 500 with the envelope intact. |
| `/healthz` 500 | `getPool()` moved inside the try. |
| api shutdown | A `shuttingDown` guard, `await`ed teardown with per-step `.catch`, and handlers registered only **after** `listen` resolves. `listen` wrapped: a structured `log.error` and `exit(1)`. |
| 4xx at error level | `log[httpStatus >= 500 ? 'error' : 'warn']`. |
| Headers already sent | `if (reply.sent \|\| reply.raw.headersSent) return;` — after the §12.2 disposition write, which must happen regardless. |
| Validation message | Uses `err.validationContext` (body/params/querystring/headers). |
| `useTestServer` leak | `app` assigned immediately after `listen`, before anything that can throw. |
| `idempotencyHeader` | `idem_`-prefixed. |
| Deps | `@app/db` declared on `services/api`; `@app/core` on test-support. |
| Keep-alive caveat | Documented next to `enterWithContext`: the store outlives the request on a keep-alive socket, so `currentContext()` is only meaningful *inside* a request — a stale `principalId` is a wrong audit attribution, worse than a missing one. |

## Tests fixed and added (16 envelope cases, was 11)

Three of my own tests were not testing what they claimed:

- **"logs the real message"** built a fresh logger and logged to it — a test of pino.
  Now spies the real `log` singleton through a real request. (It failed at first for a
  second reason: `mockRestore()` also resets `mock.calls`, so I was reading after the reset.)
- **"does not touch the idempotency context"** hit a route that never installed one, so it
  would have held even if the handler marked `retain` unconditionally. The route now installs
  a context and throws an ordinary error.
- **`correlationId`** was asserted as `toBeTypeOf('string')`, which the literal `'unset'`
  satisfies. Now asserted equal to the echoed header on both the 500 and 404 paths.

New: the framework-4xx family (413/400), `throw null`, `www-authenticate: Bearer` on 401,
`retry-after: 1` on `SerializationFailure`, and 4xx-logs-at-warn. The healthz timeout upper
bound is tightened to 2 s and the config repoint is now in a `finally`.

## Verified by running the service

`start:api` on a free port: `/healthz` → `200 {"status":"ok"}` with a minted
`x-correlation-id`; an unmatched route → the §5.1 envelope with a 404; SIGTERM → clean
`exit=0` with `api shutting down` logged.

## Deferred

- **The principalId fold-in still has no end-to-end proof.** The honest test needs a route
  that authenticates and reads `current_setting('wallet.principal_id')` from inside
  `withTransaction`. That is section-09 territory (it owns the authenticated preHandler chain
  and `prehandler-order.test.ts`); recorded there as a hand-off rather than papered over.
- **`connectionTimeoutMillis` on the pool** — the healthz deadline abandons rather than
  cancels, so a saturated pool reads as degraded. A pool-wide config decision, and §4.2 has
  no knob; carried forward from section 05's same finding.
- **A unit test pinning async-vs-sync `onRequest`.** The mandate is currently a comment.
  Node 24's AsyncContextFrame makes the async variant's behaviour version-dependent, so a
  test asserting today's behaviour would pin an implementation detail rather than a contract.
  The sync hook stays because §12.10 mandates it.
