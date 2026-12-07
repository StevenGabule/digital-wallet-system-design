# Split 16 — Definition-of-Done audit

Each §10 item, with the artifact that discharges it. D- and V-numbers refer to plan.md (V = a deviation
found while building, or in a security review of the merged split). Test names are the Vitest
`suite > name` form the coverage map uses.

1. **0032–0034 apply fresh and over a live 0031 database; the re-created CHECKs validate; 0033's
   guard refuses a corrupted database.** Fresh: every integration suite migrates a new schema to
   head. Over a live database: `chargeback-upgrade.int.test.ts`, "upgrading a live 0031 database
   (split 16 §10 DoD 1)":
   - "0032–0034 apply over live card, dispute and reconciliation rows; every re-created CHECK
     validates": it migrates to 0031, plants rows, then applies exactly 0032–0034. It asserts that:
     - every CHECK 0033 re-creates or adds is validated under its pinned name:
       `card_network_events_event_type_check`, `card_transactions_kind_check`,
       `disputes_cardholder_shape` and `recon_records_record_type_check` (V1 added the fourth);
     - `card_chargebacks` exists;
     - the planted rows survived;
     - D13's two marker columns exist.
   - "0033 refuses a database where 10 already reversed a card movement, and leaves it at 0032": the
     migration fails and names the executed reversal (D2).

   **Met** (D1, D2, V1).
2. **A card purchase opens a `cardholder` dispute, whatever the card's status; no other card movement
   can be disputed; 10's reversal path refuses every card movement.** `chargeback-intake.int.test.ts`
   covers intake:
   - "§6.1 intake > a card purchase opens a cardholder dispute whose respond_by_at is the filing
     deadline";
   - card status (spec S3, plan D6):
     - "a purchase on a canceled card, and one suspense fronted in full, are disputable by the
       cardholder";
     - "§6.1 intake: the other card movements > a purchase on a frozen card is disputable; a
       chargeback or a representment is not";
   - "a refund is not disputable; another user is 403";
   - "a customer dispute is unchanged for non-card transactions > openCustomerDispute still opens a
     customer dispute when the ref has no card movement".

   The reversal half is 09's `card-reversal-guard.int.test.ts`, "§6.7 card movements are not
   reversible through 10":
   - `full_reversal`, `partial_reversal` and `representment_restore` are each refused;
   - a card refund is refused too;
   - `executeReversal` refuses a request that names a card movement, however it was created (V7,
     PR #15).

   **Met.**
3. **Filing implements §6.3.** `chargeback-filing.int.test.ts` and `chargeback-concurrency.int.test.ts`:
   - **Four-eyes:** "at the threshold it waits; self-approval is 403; a second agent files". At the
     storage level, the by-construction suite pins `icb_no_self_approval` and `icb_four_eyes` beside
     10's two (V8).
   - **The cap nets linked refunds:**
     - "the filing window and the cap are 409";
     - "a linked refund before the request lowers the default amount and the cap, in the 409 and the
       audit";
     - "a linked refund landing while the request waits makes the approval 409; the row stays
       pending";
     - "a force capture with no authorization is not netted against an unlinked refund".
   - **Every linked refund the cap did not net is reported:** "a linked refund after filing changes
     nothing filed and emits refund_after_filing". Under `Promise.all`:
     - "a request racing a linked refund either nets it or reports it";
     - "two requests on sibling captures of one authorization never exceed the cap together".
   - **A decline posts nothing:** "a network decline posts nothing and leaves the dispute under
     review; a new request then files".
   - **An accepted filing posts exactly once:**
     - "processor unavailable is 503 and leaves the row approved; the tick files it exactly once";
     - "an acceptance whose answer never arrived is re-driven to the same case, posted once";
     - "two requests on one dispute yield one chargeback";
     - "an approval racing the re-drive yields one posting".
   - **One live chargeback** per dispute and per capture:
     - "after an expiry a new request on the same dispute files";
     - "a second live request on the dispute is already_charged_back".
   - **Who may file:** "the request route needs dispute work and the reversal-request capability
     together (plan V11)".

   **Met** (D8–D11, V11).
4. **The postings are exactly §6.4 and §6.5, per shape; no wallet goes negative.**
   - **The chargeback posting:** "§6.4 the chargeback posting: receivable first" covers:
     - `S = 0`: "below the threshold it files at once: S = 0 credits the wallet the whole amount";
     - full with `S > 0`;
     - partial with `S > 0`;
     - "a frozen wallet takes the credit; a closed one sends it to suspense with unapplied".
   - **The representment posting:** `chargeback-representment.int.test.ts`, "§6.5 the representment
     posting", covers:
     - full (`won`/`network_reversed`, with 14's clearing legs);
     - partial (`lost`/`reversed_partial`);
     - a shortfall, and a frozen wallet, going to suspense with 14's event;
     - `R > A`: the wallet pays at most `A` (V10);
     - `R ≤ A`, unchanged by that cap.
   - **No negative wallet:** the property test asserts that no wallet is negative (§9.1 #1), and that
     no representment's wallet leg exceeds its chargeback.

   **Met** (D11, V2, V10).
5. **Every §6.2 transition is tested, including the sweeper's, and every other pair is `409`.**
   - **The table:** "§6.2 the cardholder transition table and its complement > every legal pair
     moves; every other pair, for every actor, is 409 with no transition row". Also "an agent cannot
     deny the claim while a chargeback waits for approval (409 chargeback_in_progress)".
   - **The sweeper's rows** are in `chargeback-deadlines.int.test.ts`:
     - the representment window: "closes a fully charged-back dispute as lost/reversed_full, once
       across ticks", and "a partial chargeback closes as reversed_partial";
     - the filing deadline: a warning once, seven days ahead and never earlier; `window_missed` once,
       with no transition, after which filing is refused; and no `window_missed` while an approved
       request is still being filed (V6).
   - **The race:** "a representment racing the deadline sweeper yields one outcome".
   - **10's own warning:** 10's suite now asserts that its `network` warning fires once
     (`lifecycle.int.test.ts`; review Q3, D13).

   **Met.**
6. **15's report settles both new kinds, and the declared net reaches `payout_clearing` for every
   file.**
   - `card-settlement-chargebacks.int.test.ts`, "§6.6 settlement through 15":
     - "chargeback and representment lines settle against their movements; payout moves by the
       declared net";
     - "a chargeback line naming a refund, or reported as a refund, is a break, never a settle".
   - `card-settlement-report.test.ts` round-trips the new lines with their own trailer totals and
     refuses 15's 7-field trailer (D14).
   - The property test checks every file's `payout_clearing` cash against its declared net, and
     replays a redelivered report as a `no_op`.

   **Met** (D14).
7. **Read-only mode behaves as §6.8.** Each row of §6.8 has a test:
   - **A request:** "read-only refuses before the processor is called". No row is written, and the
     processor is not called.
   - **An approval or a re-drive:** "read-only refuses the approval and the re-drive before the
     processor; after recovery the tick files once".
   - **A representment:** "read-only defers a representment that would post (503), but still answers
     a duplicate" (P2, D12, D17).
   - **Deadline transitions:** "§6.8 degraded mode > deadline transitions and notices still run in
     read-only mode, since they write no ledger legs".

   The merged suites asserted only the first and third rows. The second and fourth tests were added
   in this close-out. Both pass against the merged code: the behaviour was already right, only
   untested. 13's database guard (0021) stays the backstop. **Met.**
8. **The property test holds every §9.1 invariant.** `chargeback.property.int.test.ts` runs from
   seed `0x16_cb_5e`.
   - **Traffic:** card traffic through 14's driver, then random cardholder disputes and filings. The
     processor declines, is unavailable, or accepts and then times out.
   - **Four-eyes:** approvals, rejections and expiries.
   - **After filing:** linked refunds, a frozen wallet, and representments that are full, partial,
     late, duplicate, or over the chargeback.
   - **Settlement:** the ticks, then 15's reports with drops and redeliveries.

   It asserts invariants 1–7. Vacuity guards prove that the run actually filed chargebacks, settled
   chargeback and representment movements, delivered a late representment, expired a request and
   re-drove a filing. Six seeds passed during the build (V8). **Met.**
9. **The no-PAN schema walk passes with the new table; every new route is classified; the
   by-construction allow-list still holds.**
   - `no-pan.int.test.ts`, "no column in the live schema can hold a PAN": walks `card_chargebacks`,
     with its CHECKs and two allow-list entries, `network_case_id` and `rejected_reason` (D20).
   - `degradation.int.test.ts`, "EVERY registered route in EVERY service surface is explicitly
     classified": registers `chargebackRoutes`.
   - `by-construction.int.test.ts`:
     - "no package or service outside the allow-list imports a ledger write primitive" passes
       unchanged, because `@app/cards` and `@app/support-ops` were already on the allow-list;
     - its `panGuard()` test pins the two body-taking chargeback routes.

   **Met** (D19, D20).
10. **F15 is claimed by `16-card-chargebacks` and discharged; 0 gaps.**
    - F15 is `owned` by `16-card-chargebacks` (sole) in `infra/coverage/requirements.yaml`, with ten
      named tests.
    - `KNOWN_SPLITS` names the split.
    - `requirements.md` lists F15 (v2) and narrows X3.
    - The coverage audit passes: 44 requirements, 0 gaps.

    **Met** (D19, D21).

## Cross-split changes

These are the spec's named seams, as PR #14 built them:
- **01:** the `icb` ID prefix (D3), and config for `CARD_CHARGEBACK_FILING_DAYS` and
  `CARD_REPRESENTMENT_WINDOW_DAYS` (D15).
- **02:** transaction types `card_chargeback` and `card_representment` (0032).
- **09:** history rows and the two notification kinds (D18).
- **10:**
  - the `cardholder` source and its transitions (D5);
  - intake keyed on owning the card movement (D6);
  - the deadline markers for both sources (D13);
  - the agent view's `unlinkedRefunds`;
  - the exports 16 needs (D4);
  - `getCorrectionHistory`'s `UNION` over chargebacks (P4);
  - 10's network paths ignoring cardholder disputes (V4).
- **13:** `KNOWN_SPLITS`, the by-construction pins and the route-classification probe (V8, D19).
- **14:**
  - `postNetworkDebit`, extracted with the purchase event moved out (P1);
  - the shared refund-credit branch and `refund_after_filing` (D11);
  - `fileChargeback` on both processors, and `representChargeback` on the driver (D10).
- **15:** the `(record_type, direction)` dispatch in `applyLine`, the parser's new types, the
  9-field trailer and the renderer (D14).
- **04:** the PAN allow-list entries (D20).

After the merge:
- **PR #15 (09, V7):** 10's reversal guard.
- **PR #16 (00, V10):** the wallet cap on a representment over its chargeback.
- **This close-out (V11):**
  - `requireAgent` ANDs several scopes;
  - the request route needs `support:reversal:request` as well as `support:dispute:write`;
  - two read-only tests (item 7);
  - this audit.

## Coordination

Four sessions worked on split 16, each told before work started and before any shared file changed:
- **Spec:** written by session 09 (PR #6). Reviewed by session 6d (findings S1–S4), which applied
  them in PR #12.
- **Plan:** written by session 00 (PRs #7, #8 and #10). Reviewed by 6d (findings P1–P6 and Q1–Q3),
  which 00 applied in PR #11.
- **Build:** session 00 (PR #14).
- **Follow-ups:**
  - 09 shipped §6.7's reversal guard on its own (PR #15);
  - 00 shipped the `R > A` cap (PR #16);
  - 6d closed out the split: the V11 scope fix, the read-only tests and this audit.
- **Shared database:** full test runs on `wallet-postgres` were queued one at a time across sessions.

## Verification record

- **The V11 test reproduces the gap.** On the merged code (`0a70f2d`) it fails with "expected 201 to
  be 403": an agent holding `support:dispute:write` alone filed a chargeback and credited the
  wallet. With the fix it passes.
- **The two read-only tests pass on the merged code** with no source change (item 7).
- **Focused runs:** the intake, by-construction and support-routes suites pass 28/28; the filing
  and deadline suites pass with the new tests; typecheck and lint are clean.
- **Full runs** (`npm run verify`, on the database the sessions share; runs 1–4 used
  `VITEST_MAX_WORKERS=4`):
  1. 1479/1480. Split 12's "demotion (§6.5) > demotion while queued drains before going direct"
     failed ("expected 149 to be less than 55"). It passes 6/6 alone, on `main` and on this branch.
     `@app/hot-accounts` depends on neither `@app/cards` nor `@app/support-ops`, and session 00 saw
     the same failure on its own build ("expected 149 to be less than 13").
  2. 1480/1481. Split 12's "the Redis balance cache (§6.7) > a crash between commit and invalidate is
     bounded by the TTL" failed ("expected 1000n to be 750n" after a 450 ms wait). It passes 3/3
     alone.
  3. 1472/1481. Nine failures, all in suites this change does not touch, with 11 statement timeouts
     (`57014`), a deadlock and a test timeout: contention on the shared database. Every suite this
     change touches passed.
  4. 1475/1481. Six failures, all with one cause: the shared `afterEach` `TRUNCATE` in
     `use-test-schema.ts` hit the 5 s statement timeout. The Postgres log shows why. A checkpoint
     spent 258 s fsyncing 495,448 files, because each test's truncate gives about 100 tables new
     files, and commits stalled behind it.
  5. **Green:** 1481/1481 in 159 files, and the coverage audit passed (44 requirements, 0 gaps). It
     ran after a manual `CHECKPOINT`, with `VITEST_MAX_WORKERS=3`, in 233 s.
- **CI** on `main` is green for PRs #14, #15 and #16.

Two problems in the test environment are reported as follow-ups and are not changed here:
- the two split 12 tests are timing-sensitive under load;
- the per-test truncate creates a few hundred thousand files per run, and checkpoints that
  fsync them can stall commits past the statement timeout.
