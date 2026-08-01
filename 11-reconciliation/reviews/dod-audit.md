# 11 — Definition-of-Done audit

Audited against `spec.md` §10 with plan.md's deltas (D1–D10) applied.

| # | DoD item | Verdict | Evidence |
|---|---|---|---|
| 1 | M7 + this split's half of N1 | **PASS** | Nightly ingest (`runNightlyIngest` over 04's `settlement_files` registry), staged matcher, break queue, idempotent re-run all shipped and tested; the drift alarm fires on a one-cent corruption and every break class posts (or refuses to post) to `suspense` per §6.3 — the discipline test asserts the suspense delta equals exactly the two posting classes' sum. |
| 2 | The headline test and its siblings | **PASS** | `ingest.int.test.ts`: same-bytes re-ingest under a NEW S3 key → `no_op`, `postingsMade 0`, byte-identical balances, zero new breaks/postings, exactly two runs; `Promise.allSettled` double-ingest posts once (loser `run_in_progress` 409 or `no_op`); crash-resume (fault-injected) converges with Σ `postings_made` across attempts = distinct `recon_postings` rows — the counter increments in each posting's own transaction precisely so the crashed attempt keeps its count. |
| 3 | All five classes + suspense discipline | **PASS** | One test per class (mixed-population, P2 fee, both mismatch signs, duplicate, stale-pending incl. auto-close by a late file); suspense touched by exactly `unmatched_in_file` and `amount_mismatch`. |
| 4 | Drift: one cent, no false positives, both events | **PASS** | `drift.int.test.ts`: 1¢ corruption detected with exact cached/resummed values and `recon.drift.detected` enqueued; re-detected next run (checkpoint not advanced); `Promise.all` against 15 live P2P transfers → `clean` (per-chunk REPEATABLE READ snapshot + quiescence skip); `recon.drift.clean` asserted; zero-delta finding rejected by the CHECK. |
| 5 | Every concurrency claim has a `Promise.all` test | **PASS** | Double ingest, double resolve (one resolution row, one posting, loser 409), drift-during-writes. |
| 6 | No ledger UPDATE/DELETE; postEntries/enqueueEvent/Money only | **PASS** | grep over `packages/reconciliation/src` + `services/reconciliation`: zero `UPDATE/DELETE ledger_entries`; `postEntries` called only from `settle.ts`/`breaks.ts` (settleRef + suspense + resolution shapes); zero `newId('rcn')` — every recon ref is derived (`deriveReconRef`), CHECK-pinned `^rcn_[0-9a-f]{24}$` on `recon_postings`. |
| 7 | `recordExpectation` wired at the right point; P1 share | **PASS** | `e2e-wiring.int.test.ts` drives 05's REAL saga (sim rails, signed webhooks): the expectation is born in `post_pending`'s transaction already carrying the rail trace, and the real generated `ach_settlement` file P1-matches it. On the simulated day every settlement record P1-matches (100% share); `attachRailReference` ships for late-reference flows (same-value no-op, different-value conflict — tested). |
| 8 | Finance-ops surface complete, error codes exercised | **PASS** | list (high-severity-first ordering) / detail-with-candidates (`ambiguous` on twins) / assign / resolve / approve / runs / drift over HTTP; codes exercised: `run_in_progress`, `break_version_conflict`, `break_already_resolved`, `resolution_action_invalid_for_class` (table-driven), `approver_must_differ`, `settlement_file_truncated`, `settlement_file_unparsable`, `rail_reference_conflict`, `forbidden_scope` (non-agent with the right scopes). `file_already_ingested` is deliberately NOT an HTTP error — the spec itself makes redelivery a 200/no_op. |
| 9 | Migrations forward-clean | **PASS** | 0017 applies in every suite's fresh schema (hundreds of applications this session) on top of 0001–0016; the runner's single-transaction rule holds (no tx control in-file). |
| 10 | Compose-only, `AWS_ENDPOINT_URL` switch | **PASS** | S3 via `s3()` from config; no other cloud reach; suites run against local Compose exclusively. |

## Reconciliations that shaped the build (plan D1–D10)

- **04's real files beat the spec's imagined ones** (D1): CSVs carry trace/network
  reference, gross+fee+net AND `ref_id`; `status='open'` rows are skipped (settling them
  early is the bug); returns come exclusively from the NACHA file — the same return in
  both files would ingest twice.
- **Settlement is settleRef and it commutes** (D2): whichever of file-ingest and 05's
  webhook runs first posts; the loser is a recorded no-op. Proven end-to-end.
- **One call site covers all expectations** (D3): 05's `post_pending` — the trace is
  already on the saga because submit precedes posting. Payout batches are per-saga in
  the sim, so P4 is exercised by fixtures only.
- **Returns never match** (D10): same trace as the original movement; matching passes
  admit `recordType='settlement'` only, everything else goes to P6 where the
  05-already-handled check closes it silently.

## Deliberate simplifications (ponytail ledger)

- Four-eyes is the LOCAL two-person rule (spec's own §6.7 simplification); upgrade
  trigger: 10's approval primitive generalizing. The parked proposal lives in
  `recon_breaks.pending_action` (D9).
- `route_to_returns` marks the hand-off and emits the resolved event; 05's return
  handler owns the money semantics (spec: recon never re-implements clawback).
- Drift runs on the primary (D5/Q4, spec-blessed): REPEATABLE READ read-only chunks;
  the lagging-replica failure mode and its test are N/A in Compose (no standby).
  Non-quiescent accounts are skipped, not compared (D10) — checked next quiet night.
- `listBreaks` paginates LIMIT/OFFSET behind an opaque cursor — an ops queue of
  thousands, not a feed of millions. Upgrade trigger: keyset when the queue grows.
- P4-shaped `amount_mismatch` (batch short) posts nothing — with no expectation
  settled there is no "known part"; the whole batch waits for a human.
- The §6.1 04:15/06:00 cron split rides one service tick (per-business-date latch).

## Infra findings fixed during the build

- 02's `chk_entries_ref_prefix` admitted only `ref_`; 0017 extends it with the `rcn_`
  vocabulary (plus `_settle`/`_release` family suffixes).
- `panGuard` is a factory — passing it uncalled as a preHandler hangs the route
  forever (fastify waits on a hook that never completes). Found by the queue suite.
- The matcher's own shuffle test caught a real order-dependence in P0's duplicate
  survivor choice; fixed with content-determined (smallest-id) selection.
