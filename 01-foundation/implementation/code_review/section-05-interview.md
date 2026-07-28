# Section 05 — review triage + interview

## Asked the user

Nothing. Every finding was a defect against the plan's own normative text or a verifiable
property of Postgres/pg. Two spec-level corrections were forced by reality and are recorded
as deviations rather than decisions (see below) — both were verified empirically before
changing anything.

## Verified against the live database, not taken on faith

| Claim | Check | Result |
|---|---|---|
| The spec's `pg_advisory_lock(4919170001, hashtext(current_schema))` | run it | `ERROR: function pg_advisory_lock(bigint, integer) does not exist` — 4919170001 exceeds int4 |
| `GRANT USAGE ON SCHEMA CURRENT_SCHEMA` | run it | syntax error; needs `format(… %I …, current_schema)` |
| Concurrent `CREATE ROLE` raises `duplicate_object` | run migrate-concurrent | raises **23505 unique_violation** on `pg_authid_rolname_index`, not 42710 |
| `SET` on a pooled connection leaks | probe `current_setting` after release | `statement_timeout = 0` and the migration's `search_path` both persisted |
| `RESET` restores the startup-packet values | probe | yes — `5s` / `public` restored exactly |
| A non-existent schema falls back to `public` | `SET search_path TO "nope", public; SELECT current_schema()` | returns `public` |
| A checked-out client has no error listener | `c.listenerCount('error')` after `pool.connect()` | **0** |

The H1 fix is visibly load-bearing: the integration run now logs
`postgres client error during transaction — Connection terminated unexpectedly` where the
process would previously have taken an unhandled `'error'` event.

## Mutation-checked (each fails against the unfixed code)

| Mutation | Result |
|---|---|
| drop the `TxInDoubt` branch | in-doubt test fails |
| never retry serialization failures | serializable-retry fails |
| remove `OR unique_violation` from 0003 | **migrate-concurrent now fails** (it did not before the test was rewritten to use three different schemas) |
| set `committing = true` before the callback | the new "killed while fn is still running" test fails |

## Fixed

**Crash / correctness**

| # | Fix |
|---|---|
| H1 | An `error` listener is attached to every checked-out client in both `withTransaction` and `migrate`, and removed on release so listeners cannot accumulate. |
| H2 | `getPool().connect()` moved inside the try; a failure arrives as `TxRolledBack`. |
| H3 | `makeTx` returns an `invalidate()`; the handle rejects with a clear message once the transaction has ended. |
| H4 | `migrate()` checks `pg_namespace` before `SET search_path` and throws if the schema does not exist. |
| — | `AppError` passthrough moved **before** the serialization check. |
| — | `DB_TX_MAX_RETRIES` minimum raised to 1. |
| — | `RESET ALL` instead of two hand-picked names. |
| — | The advisory lock key is resolved once and reused for the unlock. |
| — | `dir` defaults to a path resolved from `import.meta.url`. |
| — | A migration that manages its own transaction is rejected — with dollar-quoted bodies stripped first, since plpgsql `BEGIN`/`END` would otherwise false-positive (0001 and 0003 both tripped the naive regex). |
| — | All already-applied checksums are verified in a pre-pass before anything is applied. |
| — | `useTestSchema` records the schema name the instant it exists, so a later `beforeAll` failure still drops it. |
| — | `setPoolOverride` refuses a second concurrent install and is narrowed to `Pick<PoolConfig, 'options'>`, spread before the pinned settings. |
| — | `infra/migrate.ts` moves `initConfig()` inside the try. |

**Migrations**

- 0002's id CHECK is now Crockford base32 (`[0-9abcdefghjkmnpqrstvwxyz]`), matching
  `@app/core`'s generator and `isId()` exactly.
- 0001's `correlation_id` CHECK is `BETWEEN 1 AND 64`.
- 0003 carries a comment recording that the role order is load-bearing.

**Tests** — 40 → 61 integration tests in this section's scope:

- migrate-concurrent rewritten to use **three different schemas** (the same-schema case is
  kept as a second test); this is what actually exercises the cross-schema `CREATE ROLE` race.
- checksum test compares against the real original digest.
- RESET test asserts the exact configured value.
- New `pool.int.test.ts`: BIGINT returns a number, throws above `MAX_SAFE_INTEGER`, accepts
  the boundary, leaves NUMERIC a string, and the global `pg.types` registry is untouched.
- New classification suite: killed-mid-callback ⇒ `TxRolledBack`; `23505` not retried; an
  `AppError` coded `'40001'` not retried away; an escaped `Tx` rejects; `57014` asserted
  specifically; pool-state assertions on the in-doubt and error paths.
- test-schema gains cross-suite isolation tests and a real `getPool()` binding assertion.
- The rendezvous is bounded by a 5 s timeout with a clear message.

## Deferred / accepted

- **`isConnectionError`'s substring matching** and the missing `08007`/`ECONNABORTED` codes.
  The list covers every case the suite can produce; widening it without a reproducing test
  is speculative. Recorded in the section doc as a known edge.
- **No `connectionTimeoutMillis`** on the pool. A black-holed socket can still hang
  `connect()` or `ROLLBACK`. Real, but it is a config decision affecting every consumer, and
  §4.2's table has no knob for it — belongs with whoever owns the production pool sizing.
- **The `rendezvous` deviation** from the plan's "no sequencing between the calls". Kept and
  documented: without it the 40001 is timing-dependent, and the alternative is a sleep, which
  the plan forbids more strongly.
