# Split 13 — Definition-of-Done audit

Each §10 item, with the discharging artifact. Deviations reference plan.md (D-numbers).

1. **The coverage audit runs in CI and fails the build.** `npm run verify` ends with
   `coverage:audit` (`infra/coverage/audit.ts`), which loads the map + the run's Vitest JSON
   report, evaluates A1–A3, persists the run and exits non-zero on any gap beyond the
   declared ones. Each failure kind is proven drivable by `coverage.int.test.ts` fixtures
   (unclaimed, undeclared double claim, duplicate role, per-claim A3, missing ≡ failing,
   unknown split/requirement), and the persisted-run test discharges the §6.7 SQL forms
   verbatim, including a broken-A3 control. **Met** (plan D12: a post-`npm test` build step
   rather than a test that reads its own in-flight report — vitest cannot consume a report
   of the run it is inside).
2. **The map covers every parsed F/N/M/X id** — `parseRequirementIds` reads requirements.md
   (F1–F12, N1–N10, M1–M9, X1–X10) and the real-map test fails on any unmapped id. N1, N6,
   N9 and M2 are `shared` with distinct declared roles. **Met.**
3. **Gap rows recorded.** GAP-1 (N3 latency, still unowned-by-test) is a `gap:` row the
   audit reports as declared. The spec's other gaps are CLOSED by shipped evidence and the
   map says so: N4 gained 09's named latency smoke, 12 shipped (GAP-5), N9b's AML/SAR is
   the explicit X10 exclusion (GAP-4), M2/N9/N1/N6 are declared shared (GAP-3/6), and the
   freeze primitive resolved to 10's mechanism with 06's scorer calling it (GAP-7 —
   `risk.scorer` freeze e2e blocks the next transfer via `accounts.status`). **Met with the
   gap list reconciled to the repository, not the spec's pre-build snapshot.**
4. **N8 holds.** `audit-store.int.test.ts`: a genuinely randomized 500-operation mixed run —
   transfers both directions, hold placements, 4-leg settlements and releases, under user
   and system actors — reconciled EXACTLY (entries === the leg count the run performed),
   every entry audited, none unattributed, duplicate-free; txid-grouped before/after;
   chains contiguous under concurrency; the 40001 chain-collision translation proven both
   ways (both postings audit; an uncommittable audit insert aborts the posting). **Met.**
5. **Independence, concretely.** Same schema isolation as 10, `app_rw` holds NOTHING
   (has_table_privilege all-false + live 42501), DB-assigned hashes, no FK leaving the
   audit schema, trigger-only writer, 55006 on UPDATE/DELETE/TRUNCATE even for the owner.
   The off-database copy is SHIPPED (plan D17): `exportLedgerMutationsHour` writes NDJSON
   hourly to the second prefix (`audit-ledger/`) on 10's Object-Locked bucket, idempotently;
   the export test verifies content equality against the table and re-run stability;
   `services/ops` schedules it. **Met.**
6. **One correlation ID spans the chain.** `spans.int.test.ts` drives request → posting →
   audit rows → outbox row → consumer with ONE id across all artifacts and two linked
   traces (producer/consumer), plus hop 1 (adopt/mint) and hop 3 (GUC = request id, audit
   row carries it). The GUCs are 01's shipped `wallet.*` names (plan D2). The full top-up
   ride-along is SHIPPED (`topup-ridealong.int.test.ts`): a real top-up through 04's
   simulated rail and a real signed webhook, two simulated business days, asserting the API
   root span, the webhook's fresh trace, the saga anchor, the hop-7 rejoin link to the
   ORIGINATING trace, both postings audited and attributed, and §6.1's headline — ONE
   correlation id (the one the client's 202 carried) on every audit row of both postings
   and on every saga outbox event. That required a conformance fix in 05 (plan D19):
   `money_sagas` now persists the originating correlation id and the worker/webhook-apply
   re-enter it, because §6.1 forbids re-minting mid-chain and 05's worker was re-minting
   per drain turn. **Met.**
7. **A transfer's span tree answers where the time went.** `instrumentPostEntries` produces
   `ledger.postEntries` + `tx.attempt[n]`; the genuinely-concurrent conflict test observes
   `tx.attempt[2]` with `pg_code=40001` on the first attempt. Per-statement spans
   (`accounts.lock`, …) are a stated simplification (plan D6) — attempt-level spans carry
   the failing pg_code, which is what locates the wait. **Met with stated deviation.**
8. **The ladder is enforced twice.** Edge: table-driven 503 service_read_only on money
   moves, reads/nonfinancial/corrections per §6.4, outage semantics, webhooks always pass.
   Database: 0021 blocks a direct postEntries at 55006 with the plugin nowhere in sight;
   `reverses_ref_id` passes. The full-surface test composes ALL sixteen shipped route
   plugins (every `services/*` mount), walks the composed Fastify route table, and fails
   the build on any mutating route that is neither classified nor matched — unmatched
   mutations default to money_move (fail-closed). **Met** (plan: ops tables are
   schema-local `ops_*` — a global `ops` schema would let one suite's flip break every
   parallel suite; production shape is §3.2's minus the dot).
9. **outage → full refused** — 409 illegal_mode_transition, one rung at a time, both
   intentions in the history; version race yields exactly one winner. **Met.**
10. **N5 computed.** Real per-minute buckets, ON CONFLICT arithmetic converging across
    concurrent flushers, 4xx-good/500-bad/declared-503-good rules, minutesMissing reported
    apart, ≤90-day windows, and the ledger_write counter agreeing with the span wrapper
    over a 200-operation concurrent run with retries riding along (exactly one SLI event
    per logical call, exhaustion counted bad). **Met.**
11. **Alarms.** The 21-row catalogue each with a runbook line; the name-sweep test proves
    every raised name is catalogued (with a regex negative control). EVERY row is proven
    from its owning split's REAL signal: `ledger_deadlock` from the database's own
    `pg_stat_database.deadlocks` raised by a genuine 40P01 cycle; `outbox_lag` from a real
    unpublished backlog; `risk_gate_fail_open` from 06's real gate under a stalled Redis;
    `indexer_lag` from 09's Redis gauge (absent-means-stopped AND high-p99); `hot_queue_age`
    from 12's gauge over a real aged row; `suspense_growing` from a real suspense posting;
    `recon_match_rate_low` + `drift_check_stale` from 11's bookkeeping and its silence;
    `availability_burn` from real minute buckets; `mode_degraded` from the mode row; the
    event-driven rows (drift, breaks, saga stuck/abandoned, chain broken, mode change)
    end-to-end through the bus consumer in `consumer.int.test.ts`, refire-limited, resolving.
    One disclosed bound: `partition_runway`'s FIRING branch is calendar-dependent (a fresh
    schema always has ≥ next month's partitions, so a real sub-14-day runway cannot be
    manufactured deterministically); the test proves the real reporter → gauge → evaluator
    path and the threshold comparison on the same machinery every other row fires through.
    `evaluateMetricAlarms` runs on a 60 s tick in `services/ops`. **Met.**
12. **By-construction claims with negative controls.** Role inventory pinned to shipped
    reality (app_rw ≡ wallet_app; wallet_recon posts on the app posture); the
    GRANT-in-rolled-back-transaction control proves the grant assertions can fail; four-eyes
    constraints + unique index present after all migrations; ledger-write import ban;
    PutEvents/SNS.publish/SQS SendMessageCommand bans with data-driven allow-lists and
    non-vacuity regex controls (a fixture string for each pattern must match); screening
    generalisation proven by seeding log-v1 profiles with a bypass negative control;
    panGuard mounted at the client-text ingresses (including `services/ops`'s
    PUT /ops/mode, with an HTTP 400 pan_in_request_body control); no route accepts the
    raw-posting shape. **Met.**
13. **13 holds no ledger grant, sits on no write path, adds no import to any other split's
    source.** `wallet_ops` has zero ledger privileges (asserted); instrumentation and
    plugins are registered only in `services/*` mains; the only cross-split source touches
    are composition roots and the two narrowly scoped, spec-traceable 05 changes: plan D19
    (§6.1 saga-correlation persistence — a conformance fix, not new behavior) and the
    `RETURNING saga_id` needed for §7's `rail.event_received` payload shape. The §11 Q1
    change to 01 was already shipped by 01 itself. **Met with the 05 delta disclosed.**
14. **`AWS_ENDPOINT_URL` remains the only switch**; no NODE_ENV/isLocal anywhere in 13;
    integration green against the Compose stack. **Met.**

## Verification record

- Focused reruns after the D19 fix: `topup-ridealong` (1/1), `consumer` (6/6, including
  the new early-webhook anchor-ordering pin), `audit-store` (11/11 with the 500-op N8),
  `spans` (7/7), full `packages/money-movement` integration + unit (25 + 17) — all green.
- Host-environment remediation recorded (not a product change): the Colima VM's RTC had
  drifted ~2.5 s fast and a periodic in-VM restore loop kept re-asserting it, breaking
  baseline suites that mix host-clock and DB-clock comparisons (09's history search window,
  08's expiry gates). Fixed by stepping the VM clock to host time and writing it back to
  the RTC (`date -s` + `hwclock -w` in a privileged container); offset stable at ~90 ms
  after. One test-only change rode along: audit-store's completeness windows now come from
  the DATABASE clock (the clock that stamps the rows), not `Date.now()`.
- The first full-suite pass surfaced a real coverage-audit defect the fixture tests could
  not see: the vitest JSON reporter's `fullName` joins with a SPACE (jest-compat) while
  the map uses the on-screen `' > '` form, so a real-report run matched almost nothing.
  `loadTestReport` now rebuilds names from `ancestorTitles + title`; the audit then passed
  against the real 1226-test report with exactly the one declared gap (GAP-1/N3).
- `npm run verify` (typecheck + lint + smoke + full suite + coverage:audit) against the
  final tree at `--maxWorkers=4` (host isolation): **exit 0, unmasked — 132 files,
  1226/1226 tests, coverage audit ok (41 requirements, 1 declared gap)**. One earlier full
  pass tripped 12's known LocalStack FIFO reorder-under-load flake (demotion cross-wave
  ordering); the suite passed 11/11 in isolation, per 12's documented posture.
