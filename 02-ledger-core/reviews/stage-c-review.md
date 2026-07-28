# Stage C — inline code review

Run in the main context, no subagent. Reviewed `fe90511` (`postEntries` + the concurrency
proof). Five findings; four fixed, one documented as a constraint on future work.

Stage C is the split's heart, and its first version had already survived one near-miss (the
negative control that did not deadlock, caught during implementation). This pass looked
specifically for assertions that could be true for the wrong reason.

---

## 1. HIGH — the deadlock test was vacuous if everything failed *(fixed)*

`opposite-direction transfers on the same pair never deadlock` asserted: zero deadlocks, all
rejections are `SerializationFailure`, balances conserved, whole-table sum zero.

**Every one of those is satisfied when no transfer succeeds at all.** Zero work produces zero
deadlocks, no unexpected rejection types, perfect conservation and a zero sum. If
`postEntries` regressed into rejecting everything — a bad isolation assert, a broken
validation branch — this test would have stayed green.

**Fix:** a vacuity guard as the first assertion, `succeeded > 50` of 100, with the failure
message spelling out why. Measured range is 81–98 successes, so the threshold has real
headroom without being a contention assertion in disguise.

This is the same shape as the Stage A finding (a hand-listed set that silently stops
covering) and the Stage B findings (hard-coded lists). Different mechanism, same underlying
error: **an assertion that passes when the system does nothing is not an assertion.**

## 2. HIGH — `pg_stat_database.deadlocks` is shared across all eight test workers *(documented, assertion strengthened)*

The counter is **per database**, not per schema. Vitest runs eight workers against the same
Postgres database, so:

- the positive test's exact `toBe(before)` could fail because an unrelated suite deadlocked;
- the negative control's `toBeGreaterThan(before)` could **pass on someone else's deadlock**,
  which would quietly destroy the proof.

Sound today, and only today: this file is the sole thing in the repo that can deadlock, since
everything else locks in sorted order through `postEntries`. That is a property of the current
code, not a guarantee.

**Fix:** documented the constraint at the helper, including the remedy if it is ever violated
— a dedicated database for the deadlock suite, **not** a loosened comparison. Added a second,
per-test witness: `clientVisibleDeadlocks(results)` inspects the rejections for a 40P01 cause,
which cannot be contaminated by another worker. Kept the counter too, because
`withTransaction` retries 40P01 and a retried deadlock never reaches the client at all — so
neither witness alone is sufficient.

## 3. MEDIUM — duplicate-refId protection rests entirely on SSI, and was untested *(fixed)*

`ledger_entries.ref_id` **cannot** carry a unique constraint: a refId legitimately spans two
to four legs. So `RefIdAlreadyPostedError` depends on the pre-check plus SERIALIZABLE.

The existing test posted the same refId twice **sequentially**, which proves only that a
committed row is visible to a later transaction. The interesting case is concurrent:

- **shared accounts** — the row locks serialize the attempts, so the guard is uninteresting;
- **disjoint accounts** — no lock is common to both. SERIALIZABLE's predicate lock on the
  `ref_id` index range is the *only* thing preventing one causal event from being posted
  twice.

Nothing tested the second case, so "someone drops the isolation level to READ COMMITTED for
throughput" would have produced a double posting with a green suite.

**Fix:** `concurrent postings sharing a refId: exactly one lands, even on disjoint accounts`,
asserting one success and exactly two legs under that refId. The mechanism is now written out
at the pre-check in `post-entries.ts` rather than left implicit.

## 4. LOW — `occurredAt` silently defaulted to epoch 0 *(fixed)*

`const occurredAt = inserted.rows[0]?.created_at ?? new Date(0)` — unreachable in practice,
since `validateShape` guarantees at least two legs and the INSERT uses `RETURNING`. But the
fallback puts `1970-01-01` into a domain event that every downstream consumer carries forward
as fact. Now throws.

A default that can only ever be wrong is worse than a crash: the crash is one bad request, the
default is a permanently wrong record in the outbox.

## 5. LOW — `InsufficientFundsError.details.requestedCents` can mislead *(accepted, no change)*

Computed as `-delta.settled`. When the failure comes from the *pending* side — a posting whose
settled delta is zero or positive but which drives `available` negative through
`pending_cents` — the reported "requested" is zero or negative and reads oddly in a log.

Not fixed: the field is diagnostic, the error's `code` and `httpStatus` are what the client
acts on, and the accurate alternative (reporting both deltas plus the pre-state) is more
surface than the diagnosis warrants. Recorded so the next person reading a confusing log line
knows it is a known limitation rather than a bug in the arithmetic.

---

## Verified, not assumed

- **The vacuity guard has teeth.** Success counts observed across runs: 81–98 of 100. A
  threshold of 50 fails loudly on a real regression without asserting anything about
  contention.
- **`ref_id` has no unique index** — checked the migration directly rather than trusting the
  design note. Only `idx_entries_ref`, non-unique, which is correct for a multi-leg key.
- **The negative control still deadlocks after the refactor**: 82s of genuine contention,
  counter strictly increasing.

## Gate

`npm run verify` green: 53 files, **517 tests** (Stage C's concurrency suite went 7 → 8).
