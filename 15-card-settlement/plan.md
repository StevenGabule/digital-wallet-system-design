# 15 — Implementation plan (reconciled against shipped 01–14)

## 1. Deltas / decisions

**D1 — three migrations, 14's shape.**
- `0029_card_settlement_enums` adds `account_kind 'interchange_revenue'` on its own, because Postgres
  refuses to use an enum value in the transaction that added it.
- `0030_card_settlement` re-creates `chk_accounts_owner` `NOT VALID`, seeds
  `acc_interchange_revenue_usd`, widens 11's three rail CHECKs, adds `recon_breaks.card_txn_id` with
  its unique index, re-creates the has-a-side CHECK, and builds `card_settlement_matches`.
- `0031_card_settlement_validate` runs the `VALIDATE` outside 0030's `ACCESS EXCLUSIVE` lock.

The numbers were agreed with the session working in parallel on 14's security fixes, which uses no
migrations.

**D2 — the issuing rail rides 11's pipeline; only the apply step branches.** `ingestSettlementFile`
already owns:
- the file hash, the run claim and its 409;
- crash-resume, rejection and record dedupe;
- run completion and its events.

Duplicating that for a third rail would double the idempotence surface that 11's suites prove. The
branch sits after records are persisted: `card_issuing` hands its still-`unmatched` records, in file
order, to `applyIssuingRecords`, and the expectation matcher never sees them. The parser joins
`PARSERS`. This is 14's spec's own forecast ("11 gains an issuing matcher").

**D3 — one settle posting per line, not one net posting per file.** The per-line unit is what 11's
pipeline already applies, counts (`postings_made` in the posting's own transaction) and resumes.
- A per-file posting would need its own crash story: half the lines matched, no posting yet.
- It would also make an amended file's new lines post a second net under a different ref.

The per-file property, cash equal to the declared net, is asserted as an invariant instead (§9.1 #2).

**D4 — the cash leg is `payout_clearing`; interchange gets a kind of its own.**
- **Cash leg:** `payout_clearing` is already the ledger's counterparty for money leaving the platform
  (05's cash-outs, 07's payouts, 14's holds). 14's D3 kept the unpaid liability out of it; this split
  posts there only when the network has actually taken the cash. A dedicated network-cash kind would
  add a second chart change for no new question finance can ask.
- **Interchange:** it is the card program's revenue line, so it gets `interchange_revenue`. Parking
  it in `fee_revenue` would merge it with merchant fees, the one line finance must see separately.

**D5 — matching is exact on `network_txn_id`, plus kind.** 14 made the network's id unique on
`card_transactions`, so 11's fuzzy passes (P4 batch, P5 composite) have nothing to add. A guess
against a unique key is a break that hasn't been opened yet. There is no row lock on 14's
movement: the `card_settlement_matches` primary key arbitrates, and SERIALIZABLE cancels the second
of two runs racing to settle one movement (its retry sees the first's match row). This also keeps the
reconciliation role at `SELECT` on 14's tables, which is all 0026 granted it.

**D6 — the suspense postings reuse 11's `postSuspense`, always against `payout_clearing`.** They are
two legs, so 11's `suspensePosition` reads them back, and `reclassify_to_account` and `write_off`
resolve issuing breaks with no new code. `match_to_expectation` stays illegal in practice: an issuing
line has no expectation, and 11's resolver already refuses with 422.

**D7 — discovery lists an S3 prefix, not 04's registry.** 11's D7 preferred 04's `settlement_files`
manifest because 04's sims write it. The issuing network is not one of 04's rails; an external network
drops a file into a prefix, so listing it is the honest integration. Missing-file alarms follow 11's
rule.

**D8 — the renderer lives with 14's network simulator.** `packages/cards/src/settlement-report.ts`
sits next to `network-driver.ts` because the report is the network's artifact. It is a new file:
`network.ts` and `processor.ts` were being changed by the parallel security-fix session, and this
split does not touch them.

**D9 — config.** One knob, `RECON_CARD_SETTLE_DAYS` (default 3, minimum 1), in 01's `recon` block.

## 2. Stages

- **A — schema and pure core.**
  - Migrations 0029–0031.
  - The chart of accounts, `SINGLETON_KINDS`, and 02's chart guard.
  - The parser and renderer, with their unit battery.
- **B — pipeline.**
  - `applyIssuingRecords`, with its settle, delta and unexplained postings.
  - Match rows, and auto-resolution of stale breaks.
  - The sweep, nightly discovery and the service tick.
  - Integration suites: the §6.2 table, idempotence, resume, the queue, upgrade.
- **C — proof and docs.**
  - The property test.
  - F14 in requirements, the manifest and the coverage map.
  - README and BUILD-GUIDE counts, the DoD audit, and a green `npm run verify`.

## 3. Deviations found while building

**V1 — 11's run counters over-counted under retry (a latent 11 bug, fixed).**
- **Symptom:** the concurrency test "the same line in two concurrent reports is one line" saw
  `postingsMade` sum to 2 for one posting.
- **Cause:** `countPosting` bumped a JS counter inside a `withTransaction` closure, and a
  serialization retry runs the closure again. `recordsMatched` and `breaksOpened` were counted the
  same way. The database counter, incremented in the posting's own transaction, was always right.
- **Fix:** `IngestResult.postingsMade` is read back from `recon_file_runs` at completion, and the
  other two are added only after their unit commits. Every 11 suite passes unchanged.

**V2 — the network id is guarded the way 14 guarded it.**
- **Symptom:** 11's digit-run PAN pattern refused a digit-heavy `network_txn_id`, an id 14 had
  accepted after its Luhn-checked webhook scan.
- **Fix:** the issuer parser rejects a report with a Luhn-valid card number in any field
  (`containsLuhnValidPan`, 14's check). The id is kept out of `raw`, whose CHECK runs the stricter
  pattern; it lives in `rail_reference`, whose allow-list entry now names this guard.

**V3 — the report format tightened.**
- **Dated trailer:** the trailer carries the business date, so an empty report still names its
  day.
- **No repeated ids:** a report that repeats a `network_txn_id` is rejected. Record dedupe would
  otherwise fold two identical lines into one while the trailer's net counts both.
- **The §1 claim:** stated per first delivery. An amended re-send's repeated lines were paid by
  the file that first carried them (spec §6.3, §9.1 #2).

**V4 — 14's upgrade test pinned its own migrations.**
- **Symptom:** `packages/cards/test/upgrade.int.test.ts` asserted that migrating "to head" applies
  exactly 0025–0028; 0029–0031 broke that.
- **Fix:** its second step now stops at 0028, and this split's upgrade test stops at 0031, so a
  later split cannot break either.

**V5 — the security review of the merged split (2026-12-07).** Two medium findings. A new test
reproduced each before its fix: all four fail on the merged code and pass after.
- **The report was unauthenticated.** 11's other rails only ingest files listed in 04's registry,
  which a trusted component writes. D7 discovers issuer reports by S3 prefix, so anyone who could
  write under it could post a forged report: one that marks movements settled and parks what it
  likes in suspense.
  - **Fix:** the report is signed like 14's webhooks (spec §6.1), with a key derived from
    `CARD_ISSUING_WEBHOOK_SECRET` under a fixed label. No new secret is provisioned, and a webhook
    signature cannot pass as a report signature.
  - **Where the check runs:** in `ingestSettlementFile`, before parsing, so the manual `POST /runs`
    path is covered as well as the nightly run.
  - **On failure:** the file is rejected as `settlement_file_unauthenticated` through 11's existing
    rejected-file path.
- **`match_to_expectation` had no rail check.** Adding a third rail to 11's queue let an operator
  resolve a `card_issuing` break against an ACH or card-acquiring expectation. That settles
  another rail's expectation that no file of that rail ever showed. The same gap already existed
  between 11's two rails.
  - **Fix:** the action is illegal on a rail without expectations, and the expectation must be on
    the break's own rail.
  - **When it is checked:** at proposal, so an over-threshold request is never parked for a second
    operator, and again at execution, so an approval cannot carry a stale one through.
- **Left as is:** 11's `match_to_expectation` still does not compare direction or amount. P5 hands
  exactly those ambiguous cases to an operator, so checking them is 11's design question, not a
  rail-parity gap.

**Coordination.** Built in parallel with three other sessions.
- **6d:** 14's security fixes, PR #5. Agreed to hold `env.ts`, `pan-guard` and 14's files until it
  merged; this split's single `env.ts` hunk was announced first.
- **09 and 00:** split 16, issuer chargebacks, PRs #6 and #7. Its seam with this split is
  16's spec §6.6 and plan D14: new record types dispatched inside `applyLine`, and a 9-field
  trailer that 16 introduces when it lands.
