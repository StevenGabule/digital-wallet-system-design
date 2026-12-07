# 16 — Implementation plan (reconciled against shipped 01–14 and 15's plan)

The build starts only after split 15 merges (spec header). Stage 0 below re-checks every decision that
names 15's code against what 15 actually shipped. Each §11 open question is answered by a decision:
Q1 by D11, Q2 by D8, Q3 by D14, Q4 by D15.

## 1. Deltas / decisions

**D1 — three migrations, 14's shape.**
- `0032_card_chargebacks_enums` adds `dispute_source 'cardholder'` and `transaction_type`
  `'card_chargeback'` and `'card_representment'`. Postgres refuses to use an enum value in the
  transaction that added it, so these come first.
- `0033_card_chargebacks` runs D2's guard first, then makes these changes:
  - drops 14's unnamed inline `kind` CHECK on `card_transactions` (Postgres names it
    `card_transactions_kind_check`) and adds `ict_kind` with the two new kinds;
  - drops 11's inline `recon_records_record_type_check` and adds `recon_record_type` with
    `'representment'` (D14);
  - adds `disputes_cardholder_shape`.
  All three are added `NOT VALID`. It also creates the following:
  - `card_chargebacks` (spec §3.2), with `GRANT … TO app_rw` exactly as 0026. `wallet_recon` gets no
    grant, because 15 reads movements, never chargebacks.
  - the two `disputes` indexes of spec §3.3;
  - D13's two marker columns.
- `0034_card_chargebacks_validate` runs the three `VALIDATE`s outside 0033's lock: 14's D1 reasoning,
  over `card_transactions` and `recon_records`.

The upgrade test pins both generated constraint names, so a Postgres naming change fails a test, not
a deploy.

**D2 — 0033 refuses a database 10 has already corrupted.** It opens with a `DO` block that raises if
any `reversal_requests` row with `status = 'executed'` has an `original_ref_id` matching a
`card_transactions.ref_id`. The runner wraps the file in one transaction, so a refusal leaves the
schema at 0031. The upgrade test inserts such a row over a live 0031 database (through 13's
`asReplicaSession`, so the FK triggers stay out of the way), then asserts that migrate fails and that
no 0033 object exists.

**D3 — one ID prefix.** `icb` (issuer chargeback) joins 01's `ID_PREFIXES`, in a single comment line.
- Chargeback and representment movements reuse 14's `ict`, and their headers and refs reuse 02's
  `txn` and `ref`.
- The list is append-only: whichever of 15 and 16 merges second rebases onto the other's line.

**D4 — package boundaries: `@app/cards` → `@app/support-ops`, never the reverse.**
- **`@app/cards`:** the chargeback module lives here (`src/chargebacks.ts`, `src/chargeback-routes.ts`),
  next to the processor and the postings it reuses. `@app/cards` gains `@app/support-ops` as a
  dependency. From 10 it uses `transitionDispute` (already `tx`-scoped, disputes.ts:361), `writeAudit`,
  `SupportActor`, and three new exports: `lockDispute` (already exported from its file, not from the
  index), `requireAgent` (routes.ts:33) and the evidence helpers `evidenceForFiling(tx, disputeId)` and
  `markEvidenceSubmitted(tx, disputeId)`. 10 keeps ownership of its tables.
- **`@app/support-ops`:** reads `card_transactions` and `card_chargebacks` by SQL for intake (D6), the
  reversal guard (D7) and the dispute view. That is a schema dependency, the same one 15 takes on 14.
  It never imports `@app/cards`. Reviewed (Q2): none of support-ops' dependencies (auth, config,
  core, db, ledger, outbox) reaches `@app/cards`, so no cycle forms transitively either.
- **`@app/reconciliation`:** never imports `@app/cards` (D14).
- **`services/support`:** gains `@app/cards` and mounts `chargebackRoutes(deps)` beside
  `supportRoutes()`. A service may import both packages, and no package cycle forms.

**D5 — 10's state machine learns the source.**
- `DisputeSource` gains `'cardholder'`. `TRANSITIONS` (transitions.ts:20-33, already keyed on source)
  gains spec §6.2's rows, and nothing else changes in `transitionAllowed`.
- `transitionDispute` gains an optional `resolution` input, which only the `cardholder` rows use. Each
  row names exactly which resolution it may set, and the function asserts it.
- There is no agent row into `evidence_submitted` for this source. 10's generic transition route
  therefore answers `409 illegal_transition` without any special case.

**D6 — intake: the caller must own the card movement, not the wallet leg.** For a `ref_id` that
belongs to a card movement, `openCustomerDispute` checks `card_transactions.user_id = caller` instead of
10's wallet-leg check (disputes.ts:129-136). A capture that suspense fronted entirely has no wallet leg,
because 14's `splitClearing` sends everything to suspense when the wallet is not active. 10's check
would refuse a real cardholder there. The dispute fields are set as follows:
- `subject_account_id` = the card's wallet account;
- `subject_txn_id` = the capture's header;
- `amount_cents` = the capture's amount;
- `reason_code` = the customer's reason, from 10's `DISPUTE_REASON_CODES`.

The agent picks the network-facing `ChargebackReason` at request time; the dispute and the chargeback
deliberately keep separate reasons. Refunds, chargebacks and representments answer
`409 card_movement_not_disputable`. A non-card `ref_id` takes 10's path, byte-for-byte unchanged.

**D7 — the reversal guard sits at both of 10's entry points.** The spec says `planReversal`, but there
is no such function. `planLegs` is pure and has no `ref_id` to look up. The guard therefore goes in
`requestReversal` (reversals.ts:157), the agent's door, and in `executeReversal` (reversals.ts:349), the
backstop. The backstop also covers the system path that `ingestChargeback` takes, so spec §9.1 #6 holds
by construction rather than by caller discipline. Both answer `409 original_not_reversible` with
`details: { use: 'card_chargeback' }`.

**D8 — approvals use their own table, with 10's rules copied (answers §11 Q2).** `card_chargebacks`
copies `rvr_no_self_approval` and `rvr_four_eyes` as `icb_no_self_approval` and `icb_four_eyes`.
- **Threshold:** `support.fourEyesThresholdCents` (50,000). `requires_approval` is fixed at insert.
- **Expiry:** a pending request lapses 24 hours after it is created, 10's reversal TTL.
- **What does not trigger four-eyes:** 10's other trigger, a suspense shortfall (plan.ts:155), does
  not apply. A chargeback's suspense credit cancels a receivable; it never opens one.
- **Why not reuse `reversal_requests`:** 10's `executeReversal` posts in the same transaction that
  approves, and it cannot call a processor between approval and posting. D7 would refuse it anyway.

**D9 — filing, the re-drive, and where the tick runs.**
- `file()` calls the processor outside any transaction (spec §6.3).
- `services/support`'s existing tick (main.ts:27), which already runs 10's sweepers, gains
  `sweepChargebacks(now, { processor })`.
- The service builds its processor once with 14's `cardProcessorFromConfig()`, so the request, the
  approval and the re-drive share one instance.
- The re-drive picks up `approved` rows older than one minute. Approvals and re-drives meet at tx2's
  chargeback lock (failure mode 7).
- **One lock order, with no exceptions (review P5).** 10's `approveReversal` locks the request row
  first (reversals.ts:274). Copying that here would invert tx2's dispute → chargeback order and could
  deadlock against a re-drive or a representment. The rule:
  - `approveChargeback`, `rejectChargeback` and the expiry sweep lock the chargeback row only;
  - any path that also needs the dispute first reads `dispute_id` with a plain `SELECT`, then locks
    dispute → chargeback and re-checks the status;
  - every path in this split follows dispute → chargeback → card movement → accounts.

**D10 — the processor files, and its answer is scanned before it is stored.**
- **Interface:** `CardIssuingProcessor` gains `fileChargeback` (spec §4) on both of 14's
  implementations.
- **`Log` processor:** always accepts. It derives `networkCaseId` and `networkTxnId` deterministically
  from the chargeback id with 14 V8's keyed HMAC, which makes it idempotent without state.
- **Letters-only ids.** Both ids are written in a **letters-only** alphabet, not 14's base32, which
  includes the digits 0–9 (review P3). A digest that happened to contain a Luhn-valid run of 13 to 19
  digits would fail the scan below on every re-drive, so that chargeback would stay `approved`
  forever. Letters-only ids cannot carry a PAN at all.
- **`Simulated` processor:** scriptable as `accept`, `decline`, `unavailable` and
  `accept_then_timeout`, in the pattern of 14's `ProvisionScript`. It keeps a map from chargeback id to
  answer, so a re-drive after `accept_then_timeout` gets the same acceptance, and failure mode 6 can be
  tested.
- **Network driver:** gains `representChargeback(...)`.
- **The scan:** this answer, unlike the webhook, never passes 14's raw-body Luhn scan. `file()`
  therefore runs 14 V8's `findPanPath` over it before tx2. On a hit, it logs the path (never the
  value), writes nothing, and leaves the row `approved`. A processor that returns PAN-shaped ids has an
  integration defect, and every re-drive logs it again.

**D11 — the chargeback is credited when it is filed, as a new network movement (answers §11 Q1).**
- **Legs:** `postChargebackCredit(tx, capture, A)` posts spec §6.4's legs under a fresh ref with
  header `card_chargeback`.
- **Wallet status:** a frozen wallet accepts the credit, because 10's freeze blocks debits only. A
  closed wallet's share goes to suspense, through the wallet-status branch of 14's `handleRefund`
  (network.ts:1004-1010), which is extracted into a shared helper rather than copied. The resulting
  `card_transactions` row satisfies `ict_split_sums` either way.
- **No `reversesRefId`.** The chargeback is a network movement that 15 settles, not a reversal of the
  capture's posting group. 02's cap on reversals sums against the original group, so the later
  representment debit would trip it. The chargeback has its own caps instead:
  - the amount cap exactly as spec §6.3 defines it (`chargeable`, net of refunds linked by
    authorization and of live chargebacks on sibling captures), checked in tx1 and re-checked by
    `approveChargeback`, both SERIALIZABLE with plain reads. Neither tx2 nor the re-drive re-checks
    it: once the processor accepts, the network holds the chargeback and the ledger must follow
    (spec S1a). A refund after approval is reported by 14's handler as `refund_after_filing`;
  - the partial unique indexes `icb_one_live_per_dispute` and `icb_one_live_per_capture` (spec S4).

  Reviewed (Q1): 02 uses `reversesRefId` only to let a reversal debit a frozen account, and these
  postings are a credit and a debit that `splitClearing` already zeroes on a frozen wallet. 0021's
  read-only exemption does not matter, because filing is refused in read-only mode. 11's ingest check
  covers 04's and 05's `rail_operations` only.
- **M9's correction timeline.** 10's `getCorrectionHistory` (audit.ts:154) finds corrections only by
  `reverses_ref_id`, so a charged-back card purchase would return `[]`, and M9's discovery claim would
  silently stop covering card purchases (review P4). It gains a `UNION` over `card_chargebacks`: the
  chargeback movement and any representment movement for the purchase's `ref_id`, with their `kind`
  as the shape. A test asserts the timeline for a filed and represented chargeback.
- **Representment:** reuses 14's clearing debit. Stage A first extracts the body of `postCardPurchase`
  (network.ts:903) into `postNetworkDebit(tx, card, { amountCents, networkTxnId, headerType, kind,
  merchantName, merchantMcc, authorizationId })`, with 14's suites green before any new caller exists.
- **The purchase event leaves the shared body (review P1).** `postCardPurchase` enqueues
  `card.purchase.captured` inside the body being extracted (network.ts:951-966). Left there, every
  representment would index and notify a phantom purchase in 09. The extraction therefore moves that
  event out to `handleClearing`. `card.shortfall.recorded` stays in the shared body, because spec §6.5
  wants it for a representment too. 14's read-side suite pins the move: still exactly one purchase
  row per clearing.
- **Merchant fields:** chargeback and representment rows copy `merchant_name` and `merchant_mcc` from
  the capture, because both columns are `NOT NULL` in 0026.

**D12 — the representment message.**
- `parseNetworkMessage` gains `chargeback.representment`, and `handleRepresentment` implements spec
  §6.5's table.
- **Lock order:** it claims the event first (14's `claimEvent`), then locks the dispute, then the
  chargeback, then the capture. No other path in this split touches `card_network_events`, so the claim
  cannot form a cycle with the sweeper or the filing path.
- **Read-only mode:** it is shaped like 14's other obligation handlers (review P2), all inside one
  SERIALIZABLE transaction wrapped in `asObligation` (network.ts:828, which turns 55006 into a 503):
  1. claim the event;
  2. run the duplicate checks;
  3. call `deferIfDegraded(tx)` (network.ts:810).

  `duplicate_representment` and `ignored` are therefore still answered in read-only mode, as
  duplicate clearings are, and only a representment that would post is deferred.
- **"Filing in progress":** the `503 chargeback_filing_in_progress` case is detected by
  `disputedNetworkTxnId`, as an `approved` chargeback on that capture.

**D13 — deadlines, with notices that fire once.**
- `sweepDisputeDeadlines` gains the `cardholder` branch on the new partial index: a warning at
  `respond_by_at − 7 days` (spec §6.2), `window_missed`, and the representment-window transition.
- 10's own warning has no marker and re-fires on every tick (§3). 0033 therefore adds
  `disputes.deadline_warned_at` and `disputes.window_missed_at`. Each notice is sent by an
  `UPDATE … WHERE <marker> IS NULL RETURNING`, in the transaction that enqueues its event.
- **10's `network` warning uses the same marker** (review Q3). It is one `WHERE` clause and one
  assertion in 10's deadline suite. It stops every tick re-enqueueing `dispute.deadline_approaching`
  for each network dispute inside its 72-hour window. The event has no history or notification
  consumer, so the cost was outbox and bus growth rather than user-facing spam.
- The expiry transition locks the dispute and then the chargeback, and re-asserts `filed`. A
  representment racing the sweeper therefore produces exactly one outcome.

**D14 — 15's seam: typed lines, settle-only (answers §11 Q3).** 15 stays the only reader of the
report, and `@app/reconciliation` posts the settle legs itself, with no call into `@app/cards`.
- **Line classification:** 15 marks purchases and refunds as `record_type = 'settlement'` and tells
  them apart by direction alone. That cannot separate a chargeback from a refund, which are both
  inbound. The line kind becomes `(record_type, direction)`:
  - `settlement` + outbound = purchase;
  - `settlement` + inbound = refund;
  - `chargeback` + inbound = chargeback (11's CHECK already admits it);
  - `representment` + outbound = representment (0033 widens the CHECK).
- **Matching:** exact, on `network_txn_id` plus kind, as in 15's D5. A kind mismatch is 15's
  `unmatched_in_file`.
- **Settling:** chargebacks settle with 15's refund settle, and representments with its purchase
  settle (spec §6.6).
- **Trailer field order:** `T,business_date,line_count,purchase_total,refund_total,chargeback_total,
  representment_total,net_interchange,declared_net`. A 7-field trailer is rejected.
- **Where the change lives:** 15 merges first, so 16 changes 15's parser, renderer (15 D8,
  `packages/cards/src/settlement-report.ts`) and their unit tests together.
- **Agreed with 15's owner on 2026-12-07.** The 9-field order above extends 15's 7-field trailer
  (`T,business_date,line_count,purchases,refunds,net_interchange,declared_net`). The names 16
  extends, which Stage 0 re-checks:
  - `classifyIssuingLine(line, movement, alreadySettled)`, which is pure; 16 adds `recordType` to
    `line`;
  - the private `applyLine()` inside `applyIssuingRecords()` in
    `packages/reconciliation/src/issuing.ts`, where the `(record_type, direction)` dispatch goes;
  - `issuingSettleLegs(direction, ledgerCents, interchangeCents)`, which is pure;
  - `issuerParser` and `ISSUER_HEADER` in `parsers.ts`;
  - `renderIssuerSettlementReport` and `simulatedInterchange` in `settlement-report.ts`.
- **`network_txn_id` stays out of `raw`.** It lives only in `rail_reference`, because `recon_records`'
  raw CHECK runs the stricter digit-run pattern, and the new line types follow the same rule.
- **Count the ingest results after the commit.** 15 reads `postingsMade` back from `recon_file_runs`
  and counts matches and breaks after commit (15 V1), because a counter inside a retried
  `withTransaction` closure double-counts. 16's new branches must not add counters inside the closure.

**D15 — config (answers §11 Q4).** Two knobs join the `cardIssuing` block (14 D6):
- `CARD_CHARGEBACK_FILING_DAYS`: default 120, minimum 1.
- `CARD_REPRESENTMENT_WINDOW_DAYS`: default 30, minimum 1.

`buildConfig` throws a `ConfigError` naming both variables when `SUPPORT_DISPUTE_FILING_WINDOW_DAYS`
(60) is greater than the filing window. Tests that build config from a literal env pick up the
defaults, so none of them changes.

**D16 — the filing POSTs are idempotent.** 10's support routes do not use 01's `idempotent()`, but the
spec requires an `Idempotency-Key` on the chargeback request and on its approval, so both mount it, as
14's card routes do.
- **Without it:** a client retry of a request that has already filed would get
  `409 already_charged_back` instead of its own `201`.
- **Reject:** the route takes no key. A repeat answers `409 request_not_pending`.

**D17 — degraded mode is checked in the application.** `/support/*` is classed `correction`, which is
never blocked at the edge (mode.ts:190-192). Spec §6.8's refusals are therefore code:
- `requestChargeback` reads the mode before tx1, the same check 14's webhook makes for clearings
  (14 spec §6.6);
- `file()` reads it before calling the processor;
- 13's database guard (0021) is the backstop for both;
- representments defer inside their own handler, as 14's other obligations do: `deferIfDegraded`
  runs after the event claim and the duplicate checks, inside `asObligation` (D12). 14 has no single
  read-only branch in `receiveNetworkMessage`;
- deadline transitions write no ledger legs, so they run in every mode.

**D18 — 09 and notifications.**
- **History:** `card_chargeback` maps to an in-row and `card_representment` to an out-row, through
  `TYPE_MAP` (history `project.ts`), `types.ts`, `routes.ts` `TYPES`, and 02's `TransactionType`.
  Each row is for the wallet's own leg only (14's rule), so no enrichment changes.
- **Indexing and notifying:** `INDEXED_TYPES` and `NOTIFIED_TYPES` gain
  `card.issuer_chargeback.filed` and `card.issuer_chargeback.represented`.
- **Notification kinds:** `card_chargeback_credited` and `card_chargeback_represented` join
  `types.ts`, `routing.ts` and `recipients.ts`. `data` carries ids and cents only (14's rule).
- **Dispute lifecycle:** 10's existing `dispute_opened` and `dispute_resolved` already cover it.

**D19 — 13.**
- **Coverage:** `KNOWN_SPLITS` gains `'16-card-chargebacks'`; no migration is needed, since 0028
  checks only the shape. The coverage map claims F15 (`16-card-chargebacks`, sole) with named tests,
  and the X3 entry is narrowed.
- **Route tests:** the route-enumeration test registers `chargebackRoutes`. The `panGuard()` assertion
  names the two body-taking routes, request and reject.
- **Allow-list:** the by-construction ledger-write allow-list is unchanged, because `@app/cards` and
  `@app/support-ops` are both already on it.
- **No new alarm.** 13 has no consumer for 14's `card.shortfall.recorded` either. The money that
  `unapplied`, a shortfall or a late representment parks in suspense shows in 13's existing
  suspense-balance alarm (`SUSPENSE_ALARM_CENTS`). Spec §7's "13 (operations)" is read that way, and
  the DoD audit will not claim an alarm.

**D20 — 04's no-PAN walk.**
- **`card_chargebacks` columns:**
  - `id`: a prefix CHECK `^icb_[0-9a-hjkmnp-tv-z]{16}$`;
  - the FK id columns inherit their target's guard (the walk's `is_fk` rule);
  - `reason` and `status`: enum-style CHECKs;
  - `decline_reason`: a code-shape CHECK `^[a-z0-9_]{1,64}$`;
  - `rejected_reason`, agent text: a `contains_pan_like` CHECK, plus `panGuard()` on the reject route.
- **`network_case_id`:** joins `pan-allowlist.ts`, guarded by D10's scan plus the Luhn live sweep.
- **Existing allow-list entries:** the entry for `card_transactions.network_txn_id`, and 10's for
  `disputes.network_case_id`, are amended to name D10's scan as a second source.

**D21 — scope documents, after 15 merges.** `requirements.md` gains F15 (v2) and narrows X3, and the
manifest lists split 16, its edges (10, 14, 15) and its place in the order. Both are Stage D work, so
the two splits never edit them at the same time (spec header).

**D22 — latency.** No new latency assertion. Filing is an agent action, the representment is 14's
clearing path, and neither is on N3's money-movement path.

## 2. Build order

**Stage 0 — rebase on 15.** 15 is merged as `a800e8a` (PR #9). Migrations end at 0031, and head is
green at 1397 tests. Two steps come before any code:
- Check that D14's names still exist in 15's shipped code: `classifyIssuingLine`,
  `applyIssuingRecords`, the trailer parser and `settlement-report.ts`. Record any drift as a V-entry.
  **Checked 2026-12-07 against `a800e8a` (review P6): no drift.**
  - Every D14 name exists.
  - The 7-field trailer is at `settlement-report.ts:48`.
  - 0029–0031 belong to 15, so 0032–0034 stand.
- Pin D2's upgrade test the way 15's V4 pinned 14's and 15's: first migrate to 0031, then stop at
  0034, never "to head". Otherwise the next split's migrations break it.

**Stage A — schema and seams.**
- 0032–0034 and the upgrade test (D1, D2).
- `icb` (D3), config (D15), and the two transaction types in 02 and 09.
- The `postNetworkDebit` and refund-credit extractions (D11), with 14's suites green and unchanged.
- 10's seams: exports (D4), transitions and resolution (D5), intake (D6), the reversal guard (D7) and
  the markers (D13).
- `chargeback-intake.int.test.ts`.

**Stage B — the chargeback module.**
- The processor and the driver (D10); request, approve, reject, `file` and the sweep (D8, D9, D11).
- The routes with `idempotent()` (D16), the `services/support` wiring and its tick, the representment
  message (D12) and degraded mode (D17).
- Suites: filing, concurrency, representment and deadlines.

**Stage C — settlement.** 15's seam (D14), `card-settlement-chargebacks.int.test.ts`, then
`chargeback.property.int.test.ts` over every spec §9.1 invariant.

**Stage D — integration and close.**
- 09, 13 and 04 (D18–D20), and the read-side suite.
- The scope documents (D21), the DoD audit, and a full `npm run verify`.
- Ship per CLAUDE.md.

## 3. Defects found in shipped code (all fixed by this split)

- **10's deadline warning repeats.** `sweepDisputeDeadlines` re-enqueues `dispute.deadline_approaching`
  for every `network` dispute inside its 72-hour window on every tick (disputes.ts:593-612: no marker,
  no dedupe). It is fixed in this split: D13's marker covers both sources, as review Q3 suggested.
- **A suspense-fronted card purchase cannot be disputed today.** 10's `openCustomerDispute` requires a
  wallet leg (disputes.ts:129-136). D6 fixes this for card movements.
- **The defect spec §1 describes.** 10's reversal path accepts card purchases today and hides the
  loss inside `card_settlement`. D7 closes it, and D2 refuses to migrate over any damage it has
  already done.

## 4. Review

An independent review on 2026-12-07 (a second session, against the code at `a800e8a`) raised six
findings, P1–P6, all applied above:
- **P1:** the purchase event moves out of the shared debit (D11).
- **P2:** representments defer inside their handler, not through a shared branch (D12, D17).
- **P3:** the Log processor's ids are letters-only (D10).
- **P4:** M9's correction timeline covers chargebacks (D11).
- **P5:** one lock order, with no exceptions (D9).
- **P6:** Stage 0 was checked, with no drift.

It also answered the plan's three review questions (Q1 in D11, Q2 in D4, Q3 in D13). Spec
finding S1, the amount cap, belongs to the spec, and D11 follows whatever spec §6.3 settles.

## 5. Deviations found while building

**V1 — the re-created CHECKs keep Postgres's generated names, and a fourth one joins them.**
- **Names:** D1 named `ict_kind` and `recon_record_type`. 0033 instead drops and re-adds
  `card_transactions_kind_check` and `recon_records_record_type_check` under the names Postgres
  generated for 14's and 11's inline CHECKs, as 15's 0030 did. No reader of `pg_constraint` has to
  learn a second name for the same rule.
- **The fourth CHECK:** the representment arrives on 14's webhook as a sixth message type, so
  `card_network_events_event_type_check` is widened too. D1 missed it; the first representment
  would have failed its insert.
- **0034 validates four, not three.** The upgrade test (`chargeback-upgrade.int.test.ts`; 14's
  `upgrade.int.test.ts` keeps its name) pins all four names and their `convalidated`.

**V2 — the shared debit, as built.**
- **The kind, not a header type:** D11's signature passed `headerType` beside `kind`. The header
  type is a function of the kind (`capture` and `force_capture` → `card_purchase`,
  `representment` → `card_representment`), so `movements.ts` maps it and a caller cannot pair the
  wrong two.
- **The shortfall event leaves the body too:** D11 kept `card.shortfall.recorded` inside the
  shared debit. Moving only the purchase event out (P1) put the shortfall ahead of the purchase,
  and 14's lifecycle suite pins the order. `recordShortfall` now builds the event, and each caller
  emits it after its own, so 14's suites pass unchanged.

**V3 — `decline_reason` must start with a letter and carry no PAN.** D20 gave `^[a-z0-9_]{1,64}$`.
An all-digit code could be a card number, so the CHECK is `^[a-z][a-z0-9_]{0,63}$` plus
`NOT contains_pan_like`. `recordDecline` maps any answer outside the shape to `unspecified`, so a
processor's odd code cannot block the decline from being stored.

**V4 — 10's network paths now ignore cardholder disputes (security review, medium).**
- **Finding:** filing copies the processor's case id into `disputes.network_case_id`, as D5 asked.
  10's `ingestChargeback` (a resend) and its network-outcome route find a dispute by that column
  alone, so a network-side message naming a cardholder case id could resolve the cardholder's
  dispute outside §6.2's table.
- **Fix:** all three paths require `source = 'network'`. A resend that finds a cardholder dispute
  is `409 network_case_conflict`. A test in the intake suite proves the outcome route refuses.

**V5 — the reads take no principal.** `getChargeback` and `listChargebacks` are plain reads. The
routes enforce `support:dispute:read` through 10's `requireAgent`, which `@app/support-ops` now
exports, exactly as 10's own dispute reads do.

**V6 — §6.2's rules, as built.**
- **No deadline check on the way into `evidence_submitted`.** 10's `transitionDispute` refuses
  that transition once `respond_by_at` has passed. Before filing, a cardholder dispute's
  `respond_by_at` is the filing deadline, which the request already checked (§6.3). Once the
  processor has accepted, the network holds the chargeback, so a re-drive that lands after the
  deadline must still post. The check is therefore skipped for source `cardholder`.
- **`window_missed` waits for an approved filing.** The marker skips a dispute whose chargeback is
  `approved`: the tick is still filing it, and the notice would be false.
- **What the cardholder kept.** 10's `closeIfSettled` reports `amountReversedCents`. For a
  cardholder dispute it is the chargeback less any representment, not the dispute amount.

**V7 — D7 shipped separately, in 09's PR #15 (`c1be1b5`).** 09 claimed `reversals.ts` for a
stand-alone fix of spec §6.7, so this split does not touch the file.
- **What it covers:** the guard sits in `requestReversal` and `executeReversal`. It refuses every
  `card_transactions` kind and every shape with a target ref, `representment_restore` included.
- **What discharges the DoD:** its `card-reversal-guard.int.test.ts` covers DoD 2's reversal half
  and the intake row "10's full and partial reversal of a card movement is `409`". 0033's guard
  (D2) covers any database 10 had already corrupted before either merged.

**V8 — where the Stage C and D suites live.**
- **The property test:** `packages/reconciliation/test/chargeback.property.int.test.ts`. It drives
  15's ingest, and `@app/reconciliation` already reads `@app/cards`, never the reverse. Its
  four-eyes fates and the merchant's answers cycle through every shape, so a seed cannot skip one.
  Six seeds pass.
- **The read side:** `packages/cards/test/chargeback-read-side.int.test.ts`. It also pins P1: a
  representment adds no second `card.purchase.captured`.
- **13's audit:** the by-construction suite now pins `icb_no_self_approval` and `icb_four_eyes`
  beside 10's two, and the route-classification probe registers `chargebackRoutes`.

**V9 — the manifest block lists 15 as well.** `project-manifest.md`'s `SPLIT_MANIFEST` comment
stopped at 14: 15 never added itself. D21 adds both 15 and 16.

**V10 — a representment over the chargeback no longer debits the wallet beyond `A` (security
review of the merged split, medium).**
- **Finding:** spec §6.5 posted `R > A` as sent through 14's debit, so a wallet that could cover
  `R` repaid more than the chargeback had credited it.
- **Fix, agreed with the spec owner (09):** `postNetworkDebit` takes an optional `walletCapCents`,
  and the representment passes `A`. `card_settlement` still takes all of `R`; the excess goes to
  suspense with 14's shortfall event, and the represented event carries `excessCents`. Spec §6.5
  and §7 say so. A representment test pins the legs, and the property test checks that no
  representment's wallet leg exceeds its chargeback.
- **The same review's high finding** (10's reversal path accepted card movements, so a purchase
  could be both charged back and reversed) is D7, closed by 09's PR #15 (V7).

**V11 — the request route needs the reversal-request scope as well (security review of the merged
split, medium).**
- **Finding:** spec §5 gated `POST /support/disputes/:id/chargeback` on `support:dispute:write`
  alone. Below the four-eyes threshold a request files at once and credits the wallet, so an agent
  who held only dispute work could move up to the threshold per case. 10 keeps that capability apart
  (`support:reversal:request`, scopes.ts: "held separately"), and its `POST /support/reversals`
  needs it.
- **Fix:** `requireAgent` takes several scopes and ANDs them, as `requireScopes` does, and the
  request route requires `support:dispute:write` and `support:reversal:request`. Spec §5 says so.
  The intake suite proves that either scope alone is `403`, with the dispute still `open` and no
  chargeback row, and that both together file.
- **Unchanged:** approve and reject keep `support:reversal:approve`, and the reads keep
  `support:dispute:read`. The functions check no scope; the routes are the gate, as for 10's
  `requestReversal`.
