# Section 09 — review triage + interview

## Asked the user

Nothing. H1 is a defect against the plan's own stated *purpose* (§6.2: "a stuck key is
recoverable, a double-post is not") even though it follows the plan's literal rule, and I
reproduced it before changing anything. The rest were defects against the plan's text.

## Reproduced before fixing

H1, against the real stack, with a `preSerialization` hook throwing after the handler
returned:

```
first  status: 500 | handler runs: 1
record after first: GONE (released)
retry  status: 500 | handler runs: 2
>>> DOUBLE EXECUTION
```

The ledger would have moved twice. (A BigInt payload did *not* reproduce it — fast-json-stringify
coerces — so the first probe was a false negative; the second used a post-handler hook.)

## Mutation-checked (each fails against the unfixed code)

| Mutation | Result |
|---|---|
| release on any 5xx (the pre-fix rule) | the post-commit test fails: `expected 500 to be 409` |
| compare on `routeOptions.url` instead of the resolved url | replay leaks across wallets |
| drop `attribute_not_exists(pk)` | m3-race sees `[200, 200]` and two rows |
| honour `retain` (release on TxInDoubt) | release-on-failure fails |
| drop the `userId#` namespace | principal-scoping fails |
| let the handler run when the store is unavailable | store-unavailable fails |

## Fixed

| # | Fix |
|---|---|
| **H1** | The release rule is inverted where it matters. `onSend` releases only for 409/429 or a 5xx the error handler explicitly marked `'release'`. The error handler marks `'release'` for `TxRolledBack` and `SerializationFailure` — the two errors *known* to have rolled back — `'retain'` for `TxInDoubt`, and leaves everything else unmarked. An unclassified 5xx now RETAINS and logs a warning. This keeps every outcome the §5.2 table names while closing the post-commit hole the table's status-code framing could not see. |
| **H2** | `path` is `request.url` — the resolved path including the query string. Two wallets under one key now hit §5.2's path-mismatch row (422), which is the correct answer for reusing a key across resources, instead of one being handed the other's response. |
| **H3** | A `completed` record missing `statusCode` or `response` raises `idempotency_record_corrupt` (500) instead of synthesizing a 200 with an empty body. `toRecord` throws on a missing string attribute or an unrecognized status rather than coercing. |
| **M1** | A 2 s deadline around the completion write, so a wedged store cannot hold an already-committed money response. |
| **M3** | The `Idempotency-Key` header must appear exactly once, counted from `rawHeaders` — Node joins duplicates with `", "`, giving a different pk. |
| **M4** | `ConditionalCheckFailedException` matched by instanceof **or** name; a missing `Item` now raises a message naming the real cause (LocalStack < 4.0 silently no-ops `ReturnValuesOnConditionCheckFailure`) instead of a mystery 503. |
| **M5** | `idempotent()` asserts `buildServer`'s completion decorator and fails loudly at request time rather than wedging keys for 48 hours. |
| **M6** | Dropped the spurious test-support → idempotency dep (a cycle); declared `@app/db` and `@app/test-support` as devDeps of idempotency. |
| **T8** | `hookTimeout: 60_000` so the M3 gate cannot fail on `useTestDynamoTable`'s table creation. |

## Tests added — 22 → 31 in this package

`completion-rules.int.test.ts` (7) and `resource-identity.int.test.ts` (2):

- The post-commit 5xx retains and does not double-execute.
- `SerializationFailure` → 503 `write_conflict` + `Retry-After: 1` + the same key retries
  cleanly (the §5.2 row that had no test).
- Handler-thrown 409 and 429 release.
- An over-64 KB payload and a non-string payload are not stored, the counter fires, and the
  key is left `processing`.
- The completion runs exactly once when `onSend` is re-entered.
- Two wallets under one key do not replay each other; the same wallet still replays.

## Deviations / accepted

- **The §5.2 "release 5xx" rule is narrowed to "release *known-rolled-back* 5xx".** The table
  frames the decision on status codes, which carry no commit information. Every outcome the
  table names is preserved; only the unclassified 5xx changes, and it changes in the
  direction §6.2 explicitly prefers.
- **`path` is the resolved url, not the route path.** The plan says "the route path, stable
  across replays"; the resolved url is equally stable for an identical replay and strictly
  more discriminating.
- **M2 (hook ordering) is documented, not fixed.** The completion hook is at root scope, so a
  later payload-transforming `onSend` would break §12.7. Making it run last is not
  expressible in Fastify's encapsulation model; it is recorded as a constraint on keyed
  routes, the same class as the existing `reply.hijack()` ban.
- **T1's `principalId` branch stays untested.** It is unreachable by construction — a
  different principal gets a different pk — so it is defence-in-depth against a future pk
  change. Left in place with a comment rather than deleted.
