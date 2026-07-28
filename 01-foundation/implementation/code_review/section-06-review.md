# Section 06 — code review (subagent)

Reviewer confirmed correct: the claim genuinely commits before publish (autocommit `query`);
the `UPDATE … WHERE event_id IN (SELECT … ORDER BY seq FOR UPDATE SKIP LOCKED LIMIT $n)` form
really does take the locks it intends (the LIMIT blocks subquery pullup, so the rowmark
survives and no self-deadlock is possible); `attempts` in RETURNING is post-increment, so the
poison filter triggers exactly once per event; `rows.sort` is safe because of the OID-20
parser; short/missing `Entries` is correctly treated as failure; index-positional matching of
PutEvents responses is the only option AWS allows; and the compile fixture is a real gate.
No path was found where a well-behaved publisher loses an event.

## HIGH
- **Validate-first had four holes.** `isPlainObject` guards the JS shape but the DB validates
  the *serialization*: a payload with a NUL byte, a lone surrogate, a `toJSON` returning a
  non-object, or a BigInt each passed JS validation and then aborted the caller's ledger
  transaction as an opaque `TxRolledBack` — precisely the failure mode validate-first exists
  to prevent. (BigInt/circular additionally threw a bare `TypeError`, not an `AppError`.)
- **`sleep` leaked one AbortSignal listener per tick, forever.** `addEventListener('abort',
  …, { once: true })` is removed only when abort *fires*; on the normal path the timer
  resolves and the listener stays. At a 200 ms poll that is ~432k listeners/day on the single
  long-lived signal in the only daemon in the section.
- **`outbox_lag` was permanently poisoned by poison events.** `min(created_at) WHERE
  published_at IS NULL` includes rows at `attempts >= maxAttempts`, which are never published
  and never swept — so the first poison event pins the metric forever and "the single signal
  that events are stuck" climbs monotonically for the life of the deployment.
- **The mark UPDATE trusted the publisher's return value verbatim.** Any id outside the batch
  stamps `published_at` on an event that was never published — silent, permanent event loss.
  `setPublisher` is a public export.

## MEDIUM
- Neither post-publish UPDATE was scoped to the claim this tick still owns, so a publish
  slower than `claimTimeoutMs` could write `last_error` onto a row another publisher had
  already delivered and marked.
- Per-entry PutEvents failures never record their real error — the pinned
  `publish(): Promise<readonly string[]>` cannot carry per-entry reasons.
- `outbox_poison_total` was in-process, so it never fires for the plan's own primary poison
  scenario (a crash-looping publisher that dies after the claim commits).
- A throw mid-chunk discarded every earlier chunk's successes: safe under at-least-once, but
  it redelivers up to 90 already-published events and burns an attempt on all of them.
- No payload size bound; an oversized payload can only ever become poison.
- Poison rows accumulate permanently in the `published_at IS NULL` partial index.
- `setPublisher` got no lint fence, while its exact analogue `setPoolOverride` did.
- No launch script for `services/outbox-publisher`; as shipped it could not be run.
- `drainOutbox` had no iteration cap — under a short claim timeout plus a failing publisher
  it spins forever, hanging a suite instead of failing it.

## Tests weaker than the plan required
- **`runPublisher` had ZERO tests** — the plan's normative Shutdown row, the sleep/abort
  interaction, and the lag/sweep cadences were entirely uncovered.
- `sampleOutboxLag` and `outbox_poison_total` had zero tests; the poison counter had never
  executed.
- The partial-batch requirement was only half tested: the plan's bullet is about
  `publisherTick`'s MARK step, and no test drove a partial accept through a tick.
- The payload round trip was never asserted end to end.
- Two assertions were near-vacuous: a bare `.catch(() => undefined)` in the rollback test and
  a matcher-less `.rejects.toThrow()` for the §12.16 CHECK.
- The reviewer agreed publisher-concurrent cannot distinguish SKIP LOCKED from plain
  FOR UPDATE — **but showed a test that can**: hold an explicit `FOR UPDATE` on the first
  rows from a second connection, then assert the tick claims the rows *behind* them promptly.
  Under plain FOR UPDATE it blocks to `statement_timeout` and fails.
