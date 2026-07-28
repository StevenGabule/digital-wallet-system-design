# Section 06 — review triage + interview

## Asked the user

Nothing. One finding is a genuine conflict *inside the plan* rather than a defect, and I
resolved it in favour of the pinned signature — recorded below and in the section doc so it
is visible rather than silently dropped.

## Verified before fixing

The four validate-first holes were run against the real stack. Every one produced an opaque
`TxRolledBack` — the exact outcome the design exists to prevent:

```
toJSON returning a number  -> TxRolledBack
NUL byte                   -> TxRolledBack
lone surrogate             -> TxRolledBack
BigInt                     -> TxRolledBack
```

## Mutation-checked (each fails against the unfixed code)

| Mutation | Result |
|---|---|
| restore the hand-rolled `sleep` with a once-listener | `expected 16 to be less than 5` — 16 leaked listeners in 400 ms |
| drop the `attempts < maxAttempts` filter from the lag query | `expected 3600001 to be +0` — one poison row pinned lag at an hour |
| remove `SKIP LOCKED` | `canceling statement due to statement timeout` |
| trust the publisher's return value verbatim | the foreign-id test fails |
| widen `enqueueEvent`'s `Tx` parameter | `tsc` fails on three unused `@ts-expect-error` directives |

## Fixed

| # | Fix |
|---|---|
| Validate-first | Validation moved onto the **serialized** form: `JSON.stringify` in a try/catch (BigInt/circular → `ValidationError`, not a bare `TypeError`), `undefined`/non-`{`-prefixed rejected, NUL escapes and unpaired surrogates rejected, and a 240 KB bound so an oversized payload cannot silently become poison. |
| Listener leak | `node:timers/promises` `setTimeout`, which removes its own abort listener when the timer settles. |
| `outbox_lag` | `min(created_at) FILTER (WHERE attempts < maxAttempts)`; poison is reported separately. |
| Mark trust | `accepted` is intersected with the claimed set before any UPDATE. |
| Late writes | Both post-publish UPDATEs carry `AND claimed_by = $claimer AND published_at IS NULL`. |
| Poison metric | Now a **database-derived** gauge sampled with the lag, so a crash-looping publisher that never reaches a publish is still visible. Both series are registered eagerly so a dashboard can tell "zero" from "publisher down". |
| Chunk isolation | Each PutEvents chunk is wrapped; a throw on one chunk no longer discards earlier chunks' accepted ids. |
| Fence | `setPublisher` added to the same ESLint `paths` fence as `setPoolOverride`. |
| Launch path | `start:outbox-publisher` script; verified by actually starting the service and sending SIGTERM — it drains and exits 0. |
| `drainOutbox` | Bounded at 200 ticks, throwing rather than hanging a suite. |

### One fix that was mine, found while re-verifying

Attaching the client `error` listener (a section-05 fix) and then removing it on **every**
release path reopened the window it exists to close: on the destroy path the client is
discarded but a trailing socket `error` can still fire, and vitest surfaced it as an
unhandled error. The listener is now detached only on the healthy path, where the client
returns to the pool and a stale listener would accumulate.

## Tests added

`run-publisher.int.test.ts` (7) and `tick-semantics.int.test.ts` (6), plus five new
serialization cases and two tightened assertions in `enqueue.int.test.ts`:

- `runPublisher`: finishes the in-flight batch on abort then resolves; returns promptly when
  already aborted; drains across ticks; does not accumulate abort listeners.
- Metrics: lag excludes poison, zero on an empty table, poison counted from the database.
- A partial accept driven all the way through a tick (the plan's actual bullet).
- The publisher's return value never trusted verbatim; `published` can never exceed `claimed`.
- Payload round trip through jsonb, including `undefined`-key dropping.
- **SKIP LOCKED distinguished from plain FOR UPDATE**, using the reviewer's design.

## Deviations / accepted

- **Per-entry `last_error`.** The plan requires rejected entries to "record their
  `last_error`", but it also pins `EventPublisher.publish(): Promise<readonly string[]>`,
  which structurally cannot carry per-entry reasons. The pinned signature wins — twelve later
  splits were specced against it. The per-entry `ErrorCode`/`ErrorMessage` is logged with its
  `eventId` (so an operator can correlate) and the row records a generic reason. Widening the
  interface is the fix if a later split needs it on the row.
- **Poison rows are never deleted**, so they accumulate in the pending partial index. Deleting
  undelivered events is not something this section should decide; the lag metric no longer
  degrades, which was the acute problem. An admin requeue/purge path belongs with split 13.
- **`publisher-concurrent`'s comment** was corrected before review to stop claiming it proves
  SKIP LOCKED; the reviewer confirmed that reasoning and supplied the test that *does* prove
  it, which is now in `tick-semantics.int.test.ts`.
