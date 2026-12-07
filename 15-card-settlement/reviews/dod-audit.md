# Split 15 — Definition-of-Done audit

Each §10 item, with the artifact that discharges it. D- and V-numbers refer to plan.md (V = a deviation
found while building). Test names are the Vitest `suite > name` form the coverage map uses.

1. **0029–0031 apply fresh and over 0028.** Fresh: every integration suite migrates a new schema to
   head. Over a live database: `card-settlement-upgrade.int.test.ts` migrates to 0028 and inserts
   accounts and reconciliation rows on both existing rails. It then applies exactly 0029–0031 and
   asserts:
   - the re-created `chk_accounts_owner`, the three rail CHECKs and `recon_breaks_has_a_side` are
     validated against the rows already there;
   - `acc_interchange_revenue_usd` is seeded;
   - `recon_breaks.card_txn_id` and `card_settlement_matches` exist.

   02's chart-of-accounts guard (`ledger.schema.int.test.ts`, "seeds exactly the six USD internal
   singletons") names the new row. **Met** (D1; V4 pinned both upgrade tests to their own ranges).
2. **The report parser is all-or-nothing, trailer-checked, rejects fee lines and PANs, and round-trips
   with the renderer.** `card-settlement-report.test.ts`, "issuer settlement report (§6.1)":
   - the renderer's output parses back to one record per line, with the trailer net as the declared
     total, and the renderer's header is the parser's;
   - an empty report still names its business date, from the trailer (V3);
   - thirteen mutations are each rejected whole: an unknown header, a short row, a fee line, a
     non-USD line, interchange equal to the amount, a zero amount, a line dated for another day, a bad
     `cleared_at`, a Luhn-valid card number in any field, a missing trailer, and a trailer count,
     total or net that disagrees;
   - a repeated `network_txn_id` is rejected (V3);
   - a digit-heavy id that is not a card number is accepted and kept out of `raw` (V2).

   **Met.**
3. **Every §6.2 case posts exactly §6.3's legs, and the declared net reaches `payout_clearing`.**
   `card-settlement-report.test.ts` tables the classifier and the legs. `card-settlement.int.test.ts`,
   "issuer settlement (§6.2–§6.3)", drives real 14 traffic through each case and asserts balances,
   breaks and the cash posted:
   - an exact report: `card_settlement` paid down, interchange earned, the declared net paid out;
   - no movement, wrong kind, and an already-settled movement: `unmatched_in_file`, net in suspense;
   - the network moving more and less than the ledger, for a purchase and for a refund;
   - a ledger amount at or under the interchange settles nothing.

   Every one of these asserts the file's `payout_clearing` legs equal its declared net. **Met.**
4. **A redelivered report posts nothing; an amended one posts only its new lines; a crashed run
   resumes to the same totals.** "idempotence and crash-resume (§6.6)":
   - the same bytes twice: the second run is a `no_op` with zero postings;
   - an amended report settles only its new lines;
   - a fault injected mid-report, then a resume, ends at the totals of one clean run with no line
     half-applied;
   - two different reports racing on one movement settle it once, and both cash movements post;
   - one line in two concurrent reports applies once, and `postingsMade` matches the
     `recon_postings` count (V1).

   **Met** (V1: 11's counters now read the database, not a retried closure).
5. **Unsettled movements open `stale_pending` breaks idempotently, and a later match auto-resolves
   them.** "unsettled card movements (§6.4)": a movement past `RECON_CARD_SETTLE_DAYS` opens one
   break across two sweeps, with no suspense posting; a later report matches it and resolves the
   break. **Met.**
6. **Issuing breaks resolve through 11's queue unchanged, including four-eyes.** "11's queue resolves
   issuing breaks unchanged": `write_off` empties suspense into `fee_revenue`, and a reclassify into
   a user wallet at or over the threshold needs a second operator. No 11 resolution code changed.
   **Met.**
7. **The property test holds every §9.1 invariant.** `card-settlement.property.int.test.ts` (seed
   `0x15_5e77`) runs 36 real card movements across three wallets, then six days of perturbed
   reports: movements reported late, amounts moved up and down, wrong kinds, strangers, second lines
   for settled movements, crashes mid-report, and amended re-sends. Afterwards it asserts all seven invariants, each with a vacuity guard.
   It passed under four seeds during development (`0x15_5e77`, `0x1`, `0xbeef`, `0x2026`). **Met.**
8. **The service tick runs the issuing ingest and the sweep; the ledger-write allow-list still
   holds.** `services/reconciliation/src/main.ts` runs `runNightlyIngest`, whose default rails now
   include `card_issuing`, and `sweepUnsettledCardTransactions`. "discovery (§6.5)" drives the
   nightly run: it ingests the report in the day's S3 prefix and alarms for a day with none. The
   service entry point itself has no test, as in 11; it is typechecked and linted. The
   by-construction import allow-list (`by-construction.int.test.ts`) passes unchanged, since
   `@app/reconciliation` was already on it. **Met.**
9. **F14 is claimed by `15-card-settlement` and discharged; 0 gaps.** F14 is `owned` by
   `15-card-settlement` in `infra/coverage/requirements.yaml` with five named tests, and
   `KNOWN_SPLITS` names the split. X3's statement now points its settlement half at F14. The
   coverage audit passes: 43 requirements, 0 gaps. **Met.**

## Cross-split changes

The spec's named seams (D1–D9):
- 02: the `interchange_revenue` account kind, its singleton and chart-of-accounts row;
- 11: the `card_issuing` rail, its parser, the apply branch in `ingestSettlementFile`, the nightly
  discovery by S3 prefix, and `ExpectationRail` keeping expectations to the two original rails;
- 14: `renderIssuerSettlementReport` and `simulatedInterchange` in `@app/cards`, and the
  out-of-scope row in its spec now points here;
- config: `RECON_CARD_SETTLE_DAYS`;
- 04: the `recon_records.rail_reference` PAN allow-list entry names the Luhn guard (V2);
- 13: `KNOWN_SPLITS`.

Two more were found while building:
- **V1:** 11's run counters, fixed in `ingest.ts`; every 11 suite passes unchanged.
- **V4:** 14's upgrade test now stops at 0028.

The security review of the merged split (V5) changed two more in 11:
- `ingestSettlementFile` verifies the issuer report's signature before parsing;
- `resolveBreak` and `executeResolution` refuse `match_to_expectation` across rails.

## Coordination

Built alongside three other sessions, each told before work started and again before any shared
file changed. Session 6d's split 14 security fixes (PR #5) merged first, and this split rebased
onto them. Sessions 09 and 00 are planning split 16, issuer chargebacks (PRs #6–#8). Its seam with
this split, as agreed with 00, is 16's spec §6.6 and plan D14: new record types dispatched inside
`applyLine`, and a nine-field trailer that 16 introduces when it lands. This split leaves both
untouched.

## Verification record

- **Focused runs:** the reconciliation, cards, ledger and reconciliation-service suites, 33 files and
  346/346 tests, passed twice. ESLint is clean on every touched package. The no-PAN schema walk
  passes with the new columns.
- **Two failures found and fixed on the way:** `postingsMade` summed to 2 for one posting under
  concurrency (V1), and 14's upgrade test broke once head passed 0028 (V4).
- **Final `npm run verify`** (typecheck, lint, smoke, full suite, coverage audit) on the final tree:
  **exit 0, 149 files, 1397/1397 tests, coverage audit ok (43 requirements, 0 gaps).**
- **Security review of the merged split (V5).** It found two medium issues: the issuer report was
  unauthenticated, and a break could be matched to another rail's expectation. Four new tests
  reproduce them:
  - "report authenticity (plan V5)": unsigned, tampered, wrongly keyed and webhook-keyed reports
    are rejected unparsed, and the genuine report then settles;
  - the nightly run refuses an unsigned report and raises `recon.file.rejected`;
  - an issuing break cannot be matched to an expectation;
  - in 11's queue, a cross-rail match is refused at proposal, including over the four-eyes
    threshold.

  All four failed on the merged code and pass after the fix. Three full runs on the shared
  database failed only on 5 s statement timeouts in unrelated suites. The load average was about
  4, with other sessions' runs alongside. A lock sampler over the fourth run saw only ordinary
  `accounts … FOR UPDATE` row waits. That run, with `VITEST_MAX_WORKERS=4` on the final tree:
  **exit 0, 149 files, 1401/1401 tests, coverage audit ok (43 requirements, 0 gaps).**
