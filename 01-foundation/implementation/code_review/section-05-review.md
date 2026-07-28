# Section 05 — code review (subagent)

Confirmed correct by the reviewer: the `released`-flag structure on all six paths (the
deliberate release discipline the plan demanded), `release(err)` semantics, the retry loop
bounds, `readdirSync().sort()` numeric ordering, checksums over Buffer not string, 0001's
immutability trigger having no NULL-comparison hole, the E.164 regex, the `options:
'-c search_path'` mechanism, `truncate()`'s full qualification, and the reasoning behind the
`duplicate_object OR unique_violation` change.

## HIGH
- **H1 No `error` listener on the checked-out client → process crash.** pg-pool removes its
  idle-error listener on acquire; with zero listeners a hard socket death (`client.emit
  ('error')` with no preceding ErrorMessage) is an unhandled 'error' event that takes the
  process down — in exactly the scenarios `TxInDoubt` exists for. `pool.on('error')` covers
  only *idle* clients. The in-doubt test passes today only because `pg_terminate_backend`
  sends a FATAL ErrorMessage first; a server OOM-kill or LB reset takes the crashing path.
- **H2 `pool.connect()` sat outside the try.** A pool timeout, ECONNREFUSED or auth failure
  escaped as a raw driver error — neither `TxRolledBack` nor `TxInDoubt`, which is what
  §12.2's middleware and splits 02/05 branch on. It is provably "nothing committed".
- **H3 A `Tx` handle stayed live after the transaction ended.** `const t = await
  withTransaction(async tx => tx); await t.query('DELETE …')` ran on a connection that now
  belonged to someone else, in autocommit. The nominal brand stops the wrong type going in;
  nothing stopped a live handle coming out.
- **H4 A non-existent schema silently fell back to `public`.** `SET search_path TO "typo",
  public` *succeeds* — Postgres skips missing entries — so `current_schema()` returns
  `public`, the advisory lock keys on public, and 0001–0003 create money-adjacent tables in
  the shared schema while reporting success.

## MEDIUM
- The `committing = true` placement was pinned by no test; only the in-doubt direction was
  mutation-checked, not "an error before COMMIT is still TxRolledBack".
- `isSerializationFailure(e)` was evaluated **before** the `AppError` passthrough, so a
  `ConflictError` carrying a caller-supplied code of `'40001'` would be retried five times
  and replaced by `SerializationFailure`.
- `DB_TX_MAX_RETRIES=0` was a valid config and made the loop body never execute — a silent
  no-op transaction in a money system.
- The RESET was an allowlist of two names; a migration may `SET` role, lock_timeout,
  timezone, anything.
- The advisory unlock recomputed `hashtext(current_schema)`; if a migration changed
  search_path the keys differ, `pg_advisory_unlock` returns false with only a WARNING, and
  the connection returns to the pool still holding a session lock that (with
  `statement_timeout = 0`) blocks forever.
- `dir` defaulted to a cwd-relative path; the test's `URL.pathname` is percent-encoded.
- A migration file containing its own `BEGIN`/`COMMIT` silently broke the atomicity wrapper.
- Checksums were verified lazily, so a tampered later file could leave the schema
  half-migrated.
- 0003's role order is load-bearing (concurrent runners creating roles in different orders
  deadlock) and unrecorded.
- 0002's id CHECK was laxer than `@app/core`'s Crockford alphabet — the DB accepted ids
  `isId()` rejects.
- 0001's `correlation_id` had no lower bound, so background-service events would persist
  empty correlation ids.
- `useTestSchema` leaked its schema whenever `beforeAll` failed after `CREATE SCHEMA`.
- `setPoolOverride` is process-global with no reentry guard.
- The override spread last, able to clobber `max`, the timeouts and the BIGINT parser.

## Tests weaker than the plan required
- The checksum test asserted `/^[0-9a-f]{64}$/` — true of the *tampered* digest too.
- **migrate-concurrent used ONE schema, so the advisory lock serialized all three calls and
  only one ever ran `CREATE ROLE`. Deleting `OR unique_violation` left it green** — the fix
  I had just made was uncovered.
- The RESET test used `not.toBe('0')`, true for `'0s'` and for `undefined`.
- The leak test double-counted idle clients and its only surviving assertion could never
  fail; the rollback-failed, retry-continue and in-doubt paths had no pool assertion at all.
- No test that `23505` is *not* retried; none for `40P01`.
- **Zero tests for the OID-20 BIGINT parser** — the plan calls it non-negotiable 1's
  enforcement at the driver boundary.
- The statement_timeout test never asserted SQLSTATE `57014`.
- The plan's "parallel workers do not see each other's rows" test was missing entirely.
- `expect(getPool()).toBeDefined()` passes against a pool bound to `public` — the exact bug
  it was named for.
- The `rendezvous` helper is the "sequencing between the calls" the plan forbids, and could
  hang the suite if either party failed before the gate.
