# 11 — Implementation plan (reconciled against shipped 01–10)

## 1. Deltas / open questions resolved

**D1 (Q1) — 04's shipped formats are CSVs, richer than feared.** `ach_settlement.csv` carries
`trace_number`, direction, amounts, `effective_date`, `status(open|settled|returned)`, and the
ledger `ref_id`; `card_settlement.csv` carries `network_reference_id`, `record_type
(sale|refund|chargeback)`, gross + interchange + network fee + **net**, and `ref_id`. P2 is
implementable. Parsers: `rail_reference` = trace/network reference; rows with `status='open'`
(in flight at the rail) are SKIPPED — matching them would settle prematurely; `returned` rows
become `record_type='return'` (code from the raw row when present, else `R--`).

**D2 (Q2) — settlement posting is `settleRef`.** 02 shipped it (for 05): released-mirrors +
settled legs under the derived `${ref}_settle`, family-netted, replay-absorbing. The four-leg
construction in §6.5 is deleted. **Crucially, 05's webhook path already settles the same way,
so file-settle and webhook-settle COMMUTE** — whichever runs first posts; the other is a
recorded no-op. `postingsMade` counts only real posts.

**D3 — expectation wiring.** One call site covers top-ups, cash-outs, AND merchant payouts:
05's `post_pending` step (the same tx that posts the pending legs), by which point
`saga.rail_reference` is already set (submit precedes post_pending) — so the expectation is
born WITH its rail reference and `attachRailReference` is a spec-surface export with no
shipped caller (recorded). `saga.rail_reference` holds the rail-op id, not the trace — the
wiring reads the op's `trace_number`/`network_reference_id` at submit time onto the saga's
step detail… simpler: `recordExpectation` at post_pending queries `rail_operations` by
`ref_id` for the trace/network reference (read-only, same DB). `batchReference`: the sim nets
nothing (one op per payout) — P4 is exercised by fixtures (recorded).

**D4 (Q3) — four-eyes stays local** per the spec's own §6.7 (10's primitive is
reversal-shaped, not generic). **D5 (Q4) — drift runs on the primary** with REPEATABLE READ
per-chunk snapshots (spec-blessed alternative); the lagging-replica failure mode is N/A and
its test is recorded out. Drift sums mirror `resumAccount`'s exact semantics (pending includes
`released` mirrors) — the shipped ground truth.

**D6 — conventions.** Roles: the seeded `recon:read` / `recon:write` scopes (spec's
`finance_ops` naming); 403s surface `forbidden_scope` (01's shipped error). Prefixes
`rcf,rcr,rrd,exp,brk,rrs,drf,dfn` join the registry (re-pin #7); `rcn_<24hex>` refs are
DERIVED, never `newId`. `recon_resolutions` immutability uses raise-triggers, not
`DO INSTEAD NOTHING` RULEs — 10's audit store already established that a store that lies about
accepting a DELETE is worse than none (spec §3.6's RULEs are overridden by that precedent).
Service `services/reconciliation`; routes mounted at `/v1/ops/reconciliation`.

**D7 — bounded scope.** `runNightlyIngest` lists the bucket by 04's key layout
(`{rail}/{fileType}/{businessDate}/…`); missing-file detection compares against the rails'
expected cadence. The §6.1 04:15/06:00 cron split rides the service tick.

**D8 — sweeper breaks have no run.** `stale_pending` comes from `sweepStalePending`,
not a file run, so `detected_by_run_id` is nullable exactly for that class
(`recon_breaks_sweeper_or_run` CHECK pins it).

**D9 — four-eyes parks the proposal on the break.** `recon_resolutions` is strictly
one-immutable-row-per-break, so a pending proposal cannot live there;
`recon_breaks.pending_action` (jsonb, CHECK-tied to `state = 'pending_approval'`,
PAN-guarded) holds it until the second operator approves.

**D10 — build-time discoveries.** 02's `chk_entries_ref_prefix` learns the `rcn_` ref
vocabulary (the only ledger-contract touch). Returns never enter matching passes — a
return carries the SAME trace as the movement it undoes and would otherwise settle an
expectation the rail just bounced. The settlement CSV's `returned` rows are skipped
(the NACHA file, with R-codes, is the single return source — else one return ingests
twice as two different normalized records). `postings_made` increments in each
posting's own transaction so a crashed attempt keeps its count. The drift checker
skips non-quiescent accounts (entries inside the settling lag) — comparing an older
sum against a live cache is a false positive by construction; they are checked on the
next quiet night, checkpoints untouched.

## 2. Stages

- **A** — migration 0017 (eight tables, §3 verbatim modulo D6); prefix re-pin; pure core:
  `matchRecords` (P0–P6, staged, order-independent), deterministic `rcn_` ref derivation,
  both CSV parsers (all-or-nothing, trailer-checked, PAN-dropping); unit batteries (§9
  matching table + parser edges).
- **B** — expectations (+05 wiring), ingest pipeline (hash → register → parse → match →
  settle/suspense → classify, four idempotence layers), breaks queue + resolutions +
  local four-eyes, drift check, routes + service; integration suites (headline idempotence
  trio, break classes, suspense discipline, drift battery incl. one-cent corruption +
  concurrent-writes cleanliness, queue races); DoD audit; verify-gated commit.
