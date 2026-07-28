# Section 09 — code review (subagent, adversarial)

Reviewer independently verified as sound, with reasoning: the `requestId` fence (minted
server-side, never client-steerable, and DynamoDB evaluates a condition on a missing item as
false so `UpdateItem` cannot phantom-create after a release); the `pk` namespace (§12.16
guarantees no `#` in a sub, so the split is unambiguous even though the key charset allows
`#`); §12.2 hook ordering (the error handler's disposition write lands strictly before
`onSend`, and Fastify's error path preserves `retry-after`); the onSend re-entry WeakSet;
byte-identical replay (a pre-set `application/json` makes Fastify pass a string through
unserialized); and `unmarshall(e.Item)` being correct because the doc client does not
translate error payloads.

## HIGH
- **H1 — DOUBLE-SPEND. A 5xx raised *after* the handler's transaction committed released the
  key.** `shouldStore = status < 500 …` else release. A `preSerialization` hook throwing, a
  response-schema serializer rejecting, or a payload the serializer chokes on all produce a
  500 *after* the ledger committed. The key was deleted, the client retried, the handler ran
  again. **Reproduced: `handler runs: 2`, "DOUBLE EXECUTION".** A status code carries no
  information about commit state.
- **H2 — the route PATTERN, not the resource.** `path = routeOptions.url` is identical for
  `/wallets/wlt_A/transfers` and `/wallets/wlt_B/transfers`, and drops the query string. Same
  key + same body against a different wallet would be **replayed wallet A's response** — a
  transfer the caller never requested, reported as a 200. Invisible to every test in the
  section because all test routes were static.
- **H3 — a malformed record fabricated a success.** `existing.statusCode ?? 200` /
  `existing.response ?? ''` turned a corrupt `completed` record into a 200 with an empty body
  on a money-moving POST. `toRecord` compounded it: `String(undefined)` yields `"undefined"`,
  and any unrecognized status mapped to `processing` — a silent 48-hour wedge.

## MEDIUM
- **M1** No deadline around the store write in `onSend`: a wedged store blocks an
  already-committed money response indefinitely.
- **M2** The completion hook is registered at root scope, so it observes the *first* payload;
  any later payload-transforming `onSend` would silently break §12.7.
- **M3** Node joins duplicate headers with `", "`, so `Idempotency-Key: A` twice becomes the
  key `"A, A"` — a **different pk**. An intermediary that drops one duplicate maps the same
  retry to two namespaces and executes twice. The `string[]` guard was dead code.
- **M4** `instanceof ConditionalCheckFailedException` is brittle across duplicated SDK copies;
  a false negative degrades every key conflict from a safe 409 to a 503 outage.
- **M5** `idempotent()` is inert without the completion hook — mounted on a hand-rolled
  server it works once per key then 409s for 48 hours with no error anywhere.
- **M6** Package graph: a spurious `@app/idempotency` dep on test-support (creating a cycle),
  and two undeclared deps on idempotency itself.

## Test gaps
- The 422 uniformity requirement covers only two of four variants; the `principalId` branch is
  unreachable in tests, so deleting that defence-in-depth clause would pass everything.
- The §5.2 `SerializationFailure → 503 write_conflict + Retry-After + released` row had **no
  test**.
- The entire payload-guard block (non-string, >64 KB) was unexercised — deleting both guards
  passed all seven suites.
- onSend re-entry: removing the WeakSet passed all seven suites.
- `complete` throwing, the 429 branch, and concurrent *different* keys: untested.
- `hookTimeout` was left at 10 s while `testTimeout` was raised to 300 s, so
  `useTestDynamoTable`'s beforeAll would intermittently fail the M3 gate for reasons
  unrelated to M3.
