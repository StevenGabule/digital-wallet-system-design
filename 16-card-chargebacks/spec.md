# Split 16 — Card Chargebacks (issuer side)

**Requirements owned:** F15 (a cardholder disputes a card purchase and the issuer charges it back
through the network; promoted from X3 on 2026-12-07 as the third v2 extension; the rest of X3 stays
excluded, §2).
**Depends on:** 14 (**API and schema**: `card_transactions`, the clearing posting with its suspense
shortfall, the refund credit rule, `receiveNetworkMessage` and `card_network_events`,
`CardIssuingProcessor`, the network driver) · 10 (**API and schema**: `disputes`, the transition
table, evidence, the audit store, the four-eyes threshold and constraints, `sweepDisputeDeadlines`) ·
15 (**API**: the `card_issuing` report, its parser, renderer and matcher, which gain two line types;
**15 must merge before this split is built**) · 02 (`postEntries`, `transaction_type`) · 01 (`Money`,
`withTransaction`, `enqueueEvent`, `idempotent()`, config) · 13 (**pattern**: route classes, the
read-only guard, the coverage map, the by-construction ledger-write allow-list).
**Consumed by:** 09 (history rows and notifications off this split's events), 15 (settles the two new
movement kinds), 13 (coverage; the audit triggers already cover every posting this split makes),
operations through 10's agent surface.

Migrations `0032`–`0034` are reserved for this split. `requirements.md`, `project-manifest.md` and the
coverage map are edited when the split is built, after 15 merges, so the two splits never edit those
files at the same time.

---

## 1. Purpose

Split 14 posts card purchases and split 15 settles them with the network. When a cardholder says a
purchase is wrong (never authorized, never delivered, charged twice, wrong amount), the only remedy
the card network recognizes is a **chargeback filed by the issuer**. The system has no such path
today.

It has a wrong one instead. 10's customer dispute accepts any wallet transaction, card purchases
included, and an upheld dispute posts 10's `full_reversal`: credit the wallet, debit
`card_settlement`. No chargeback reaches the network, so the network still takes the cash for the
purchase. The result:
- the platform has paid the merchant and refunded the cardholder;
- the loss is hidden inside `card_settlement`'s balance;
- 15's invariant §9.1 #3 breaks the first time it happens.

This split closes that path and builds the real one. A dispute of a card purchase becomes a chargeback
filed through the processor, and every cent moves as a **network movement**. Each movement is keyed by
the network's own id, posted once, and settled by 15's report like any other card movement:

- **Chargeback filed:** credit the cardholder, debit `card_settlement` (the network now owes the
  platform).
- **Representment** (the merchant contests the chargeback): debit the cardholder exactly as 14 posts
  a clearing, with any shortfall going to `suspense`, and credit `card_settlement`.

The load-bearing claims:

1. **A card purchase is charged back at most once, and never for more than the cardholder still has
   at stake:** the capture, less the refunds the network linked to its authorization. Proven with
   `Promise.all`, not with sequential calls.
2. **Every cent the cardholder receives or returns is a card movement with a network id.** 15
   therefore settles it, and `card_settlement` stays equal to captures plus representments minus
   refunds minus chargebacks, over the movements the network has not yet settled.
3. **Nothing else can reverse a card movement.** 10's reversal path refuses any `ref_id` that has a
   `card_transactions` row.

---

## 2. Scope

### In scope

| Area | Detail |
|---|---|
| Intake | 10's `POST /v1/disputes` on a card purchase's `ref_id` opens a dispute with the new source `cardholder`. Same route, same evidence upload, same agent queue |
| Filing | An agent requests a chargeback on the dispute, for at most the chargeable amount (§6.3). Four-eyes at or above 10's threshold. Filed through `CardIssuingProcessor.fileChargeback`, inside the network's filing window |
| Postings | The chargeback credit, receivable first (§6.4). The representment debit, in 14's clearing shape (§6.5) |
| Network messages | `chargeback.representment` on 14's `POST /webhooks/card-issuing` |
| Lifecycle | 10's dispute statuses, with a transition table for the `cardholder` source. 10's deadline sweeper learns the filing and representment windows, and its notices fire once (§3.3) |
| Settlement | 15's report gains `chargeback` and `representment` lines and two trailer totals. The matcher pairs them by kind |
| Guard | 10's reversal planning refuses any `ref_id` that has a `card_transactions` row |
| Ledger | Transaction types `card_chargeback` and `card_representment`. Card movement kinds `chargeback` and `representment` |
| Simulator | The processor's filing answer (accept, decline, unavailable), the network driver's representment, and the renderer's new lines |

### Out of scope (and which split owns it instead)

| Not here | Owner | Note |
|---|---|---|
| Pre-arbitration and arbitration (a second round after representment) | X3 (remainder) | One round, as in 10. Upgrade trigger: a representment loss rate that justifies the arbitration fee |
| Reg E provisional credit before filing | — | 10's deferred policy, unchanged. Here the cardholder is credited when the chargeback is filed, because that is when the platform gains a claim on the network. Upgrade trigger: 10's |
| Chargeback and network dispute fees | X3 (remainder) | 15 rejects fee lines; unchanged |
| Disputing a refund, a chargeback or a representment | — | Only `capture` and `force_capture` movements can be disputed |
| Withdrawing a filed chargeback | X3 (remainder) | Recalling a case is a network action. A cardholder can withdraw only before filing |
| Asynchronous network rejection of a filed chargeback | processor | v1's processor answers a filing synchronously. Upgrade trigger: a processor that can reject after accepting |
| Fraud reporting to the network (TC40 / SAFE) | X3 (remainder) | Filing with reason `fraud` reports nothing beyond the chargeback |
| Acquiring-side chargebacks on top-ups | 05 · 10 | Unchanged. Their events are `card.chargeback.*`, so this split's are `card.issuer_chargeback.*` |
| Moving evidence documents to the network | processor | The processor receives evidence ids and hashes. Document transfer is the processor's concern |

---

## 3. Data model

Three migrations, in 14's and 15's shape for the same reasons:
- `0032_card_chargebacks_enums` adds `dispute_source 'cardholder'` and `transaction_type`
  `'card_chargeback'` and `'card_representment'`. Postgres refuses to use an enum value in the
  transaction that added it.
- `0033_card_chargebacks` makes the schema changes below. It re-creates two CHECKs `NOT VALID`.
- `0034_card_chargebacks_validate` validates them outside 0033's lock.

`0033` refuses to apply if any `executed` reversal request already targets a `ref_id` that has a
`card_transactions` row. Such a row means `card_settlement` is already wrong (§1), and that has to be
fixed by hand before the guard in §6.7 can claim the property.

### 3.1 `card_transactions` learns two kinds

| Change | Detail |
|---|---|
| `kind` CHECK | Admits `chargeback` and `representment`. Re-created `NOT VALID` in 0033, validated in 0034 |
| `authorization_id` | NULL for both new kinds. 14's `ict_capture_has_authorization` is unchanged |
| `wallet_cents`, `suspense_cents` | Keep 14's meaning: how `amount_cents` splits between the wallet and suspense, for a credit as for a debit |
| `network_txn_id` | Still unique. The processor issues one for the chargeback, and the network sends one with the representment |

### 3.2 `card_chargebacks`

One row per chargeback, from the agent's request until the network's last word.

| Column | Type | Rule |
|---|---|---|
| `id` | `text` PK | `icb_` + 16 base32, minted at request. It is the processor's idempotency key |
| `dispute_id` | `text` | `NOT NULL REFERENCES disputes(id)`; unique among live rows: one live chargeback per dispute |
| `capture_txn_id` | `text` | `NOT NULL REFERENCES card_transactions(id)`; unique among live rows: one live chargeback per purchase |
| `card_id`, `user_id` | `text` | Copied from the capture |
| `amount_cents` | `bigint` | `> 0`. At most the chargeable amount: the capture, less the refunds linked to its authorization and the live chargebacks on its other captures. Checked at request and again at approval (§6.3) |
| `reason` | `text` | `fraud` \| `not_received` \| `not_as_described` \| `duplicate` \| `incorrect_amount` \| `credit_not_processed`. The processor maps it to the network's reason code |
| `status` | `text` | `pending_approval` \| `approved` \| `filed` \| `represented` \| `rejected` \| `network_declined` \| `expired` |
| `requires_approval` | `boolean` | `NOT NULL`, fixed at request time (10's rule: the threshold cannot be lowered later to slip a request through) |
| `requested_by_agent_id` | `text` | `NOT NULL` |
| `approved_by_agent_id`, `approved_at` | | Both set or both NULL |
| `rejected_reason`, `decline_reason` | `text` | Iff `rejected` or `network_declined` respectively |
| `expires_at` | `timestamptz` | When a `pending_approval` request lapses (10's reversal-request expiry) |
| `network_case_id` | `text` | `UNIQUE`; set iff `filed` or `represented` |
| `filed_at`, `respond_by_at` | `timestamptz` | Set iff `filed` or `represented` |
| `chargeback_card_txn_id` | `text` | `UNIQUE REFERENCES card_transactions(id)`; set iff `filed` or `represented` |
| `representment_card_txn_id` | `text` | `UNIQUE REFERENCES card_transactions(id)`; set iff `represented` |
| `created_at`, `updated_at` | `timestamptz` | |

Constraints copied from 10's `reversal_requests`, so four-eyes holds at the storage layer:
- `icb_no_self_approval`: `approved_by_agent_id <> requested_by_agent_id`.
- `icb_four_eyes`: a row with `requires_approval` cannot reach `approved`, `filed` or `represented`
  without an approver.
- `icb_filed_shape` and `icb_represented_shape`: the network columns are set exactly when the status
  says so.

A row is **live** while it is `pending_approval`, `approved`, `filed` or `represented`. The two
uniqueness rules are partial unique indexes over live rows, `icb_one_live_per_dispute` and
`icb_one_live_per_capture`:
- A `rejected`, `expired` or `network_declined` row stays as history and blocks nothing. An agent can
  request again on the same dispute: at the amount an approver asked for, after an approval lapsed, or
  with the reason the network wanted.
- `filed` and `represented` stay live for good, so a purchase reaches the network at most once (one
  round, §2).

### 3.3 `disputes` learns the source

| Change | Detail |
|---|---|
| `disputes_cardholder_shape` | `source <> 'cardholder' OR (claimant_user_id IS NOT NULL AND respond_by_at IS NOT NULL)`. Added `NOT VALID` in 0033, validated in 0034 |
| `disputes_one_live_cardholder_claim` | Unique `(subject_ref_id, claimant_user_id) WHERE source = 'cardholder' AND status <> 'closed'`, the twin of 10's customer index. A repeat `POST /v1/disputes` returns the existing dispute |
| `disputes_cardholder_deadline_sweep` | Index on `respond_by_at WHERE source = 'cardholder' AND status IN ('open', 'under_review', 'evidence_submitted')` |
| `deadline_warned_at`, `window_missed_at` | `timestamptz`, NULL until the notice is sent. Each deadline notice is sent by an `UPDATE … WHERE <marker> IS NULL RETURNING` in the transaction that enqueues its event, so it fires once. `deadline_warned_at` also serves 10's `network` disputes, whose warning re-fires on every tick today; this split fixes that (review Q3, plan D13) |

A cardholder dispute's `respond_by_at` always holds **the next date the network imposes**:
- before filing, the last day a chargeback can be filed (the capture's date plus
  `CARD_CHARGEBACK_FILING_DAYS`);
- after filing, the end of the merchant's representment window.

`network_case_id` is copied onto the dispute at filing, so 10's unique index on it covers this source
too.

---

## 4. Public interface

`@app/cards`:

```ts
export type ChargebackReason =
  | 'fraud' | 'not_received' | 'not_as_described'
  | 'duplicate' | 'incorrect_amount' | 'credit_not_processed';

// An agent asks to charge back a cardholder dispute. Below the four-eyes threshold it is
// approved and filed in the same call; at or above it, it waits for a second agent.
requestChargeback(principal, disputeId, { amountCents?, reason }, deps): Promise<CardChargeback>
approveChargeback(principal, chargebackId, deps): Promise<CardChargeback>
rejectChargeback(principal, chargebackId, reason): Promise<CardChargeback>
getChargeback(principal, chargebackId) / listChargebacks(principal, { status? })

// The tick: lapses pending requests past expires_at, and re-drives approved requests the
// processor has not answered (§6.3). Idempotent.
sweepChargebacks(now: Date, deps): Promise<{ expired: number; redriven: number }>

interface CardIssuingProcessor {
  provisionCard(...): Promise<ProvisionedCard>;          // 14, unchanged
  fileChargeback(req: {
    chargebackId: string;                               // idempotency key
    disputedNetworkTxnId: string;                       // the capture's network id
    amountCents: number;
    reason: ChargebackReason;
    evidence: { evidenceId: string; sha256: string; contentType: string }[];
  }): Promise<
    | { accepted: true; networkCaseId: string; networkTxnId: string; respondByAt: string | null }
    | { accepted: false; declineReason: string }
  >;
}
```

`receiveNetworkMessage` (14) gains the message type `chargeback.representment`:
`{ networkCaseId, disputedNetworkTxnId, networkTxnId, amountCents, reasonCode }`. The network driver
gains `representChargeback(...)`, which signs and sends it. 14's refund handler emits
`card.issuer_chargeback.refund_after_filing` when the refund's authorization has a live chargeback
(§6.3).

`@app/support-ops` (10), changed in place:
- `openCustomerDispute` opens a `cardholder` dispute when the `ref_id` belongs to a `capture` or
  `force_capture` card movement.
- `planReversal` and `requestReversal` refuse any card movement's `ref_id` (§6.7).
- `transitionDispute` and `sweepDisputeDeadlines` gain the §6.2 rows.
- The agent dispute view gains `unlinkedRefunds` (§5).

`@app/reconciliation` and `@app/cards` (15), changed in place: `IssuerSettlementLine.type` gains
`'chargeback' | 'representment'`; the parser, renderer and matcher follow §6.6.

---

## 5. HTTP surface

The customer surface is 10's, unchanged:
- `POST /v1/disputes` routes a card purchase to the `cardholder` source and answers
  `409 card_movement_not_disputable` for any other card movement.
- `POST /v1/disputes/:id/withdraw` answers `409 dispute_not_withdrawable` once a chargeback is filed.
- `GET /v1/disputes/:id` carries `chargeback: { status, amountCents, filedAt, respondByAt }` for a
  `cardholder` dispute.

The agent surface is served by `services/support`. Every route writes 10's audit record in the same
transaction, and every route with a body mounts `panGuard()`.

| Route | Scope | Request | Response | Errors |
|---|---|---|---|---|
| `POST /support/disputes/:id/chargeback` | `support:dispute:write` and `support:reversal:request` | `{ amountCents?, reason }`; `Idempotency-Key` required | `201 { chargebackId, status, amountCents, requiresApproval }`. `status` is `filed` when it executed at once; `amountCents` is the chargeable amount when the request omits it | `409 not_a_card_dispute`, `409 dispute_not_under_review`, `409 already_charged_back`, `409 chargeback_exceeds_capture`, `409 chargeback_window_expired`, `422 chargeback_declined`, `503 system_read_only`, `503 card_processor_unavailable` |
| `POST /support/card-chargebacks/:id/approve` | `support:reversal:approve` | `Idempotency-Key` required | `200 { chargebackId, status: 'filed', networkCaseId }` | `403 self_approval_forbidden`, `409 request_not_pending`, `409 request_expired`, `409 chargeback_exceeds_capture`, `422 chargeback_declined`, `503 system_read_only`, `503 card_processor_unavailable` |
| `POST /support/card-chargebacks/:id/reject` | `support:reversal:approve` | `{ reason }` | `200 { chargebackId, status: 'rejected' }` | `409 request_not_pending` |
| `GET /support/card-chargebacks` | `support:dispute:read` | `?status=&cursor=` | `200 { chargebacks, nextCursor }` | — |
| `GET /support/card-chargebacks/:id` | `support:dispute:read` | — | `200 { chargeback, dispute, movements }` | — |

The request route needs both scopes. Below the four-eyes threshold a request files at once and
credits the wallet, which is money movement: 10 keeps that behind `support:reversal:request`, apart
from dispute work (plan V11).

A `503 card_processor_unavailable` leaves the request `approved`, and the tick files it (§6.3); the
agent does not retry by hand. `409 chargeback_exceeds_capture` carries
`details: { refundedCents, chargeableCents }` on both filing routes (§6.3). None of these routes
accepts an account, a direction and an amount together; every posting derives from the capture's
`ref_id`, which keeps 10's route-walk test true.

10's agent view, `GET /support/disputes/:id`, gains `unlinkedRefunds` for a `cardholder` dispute: the
card's refunds since the capture that carry the capture's merchant name and no authorization. §6.3's
cap cannot net them, so the agent weighs them and sets `amountCents`.

Route classes (13 §6.4): the two `POST`s that can file are classed with 10's reversal routes. The
webhook is 14's.

---

## 6. Mechanisms

### 6.1 Intake

`openCustomerDispute` looks the `ref_id` up in `card_transactions`:

| Card movement | Result |
|---|---|
| None | 10's customer dispute, unchanged |
| `capture` or `force_capture` | A `cardholder` dispute. Subject = the capture; `amount_cents` = its amount; `respond_by_at` = its date plus `CARD_CHARGEBACK_FILING_DAYS` |
| `refund`, `chargeback`, `representment` | `409 card_movement_not_disputable` |

10's other guards apply, with one change: the caller must own the card movement
(`card_transactions.user_id`), not its wallet leg, because a capture that suspense fronted entirely has
no wallet leg (plan D6). The dispute must be inside `SUPPORT_DISPUTE_FILING_WINDOW_DAYS`, and no live
dispute may exist. Boot fails if the customer window is longer than `CARD_CHARGEBACK_FILING_DAYS`, so
a cardholder can never open a dispute the platform can no longer file.

Intake ignores the card's status. A purchase on a frozen or canceled card stays disputable: a fraud
dispute usually follows a cancel, and nothing in filing touches the card.

### 6.2 Lifecycle (source `cardholder`)

`won` and `lost` keep 10's meaning, from the platform's side: `won` means the funds stay where they
are, and `lost` means a reversal stands. Here the reversal is the chargeback.

| From | To | Trigger | Actor | Guard | Ledger effect |
|---|---|---|---|---|---|
| — | `open` | `POST /v1/disputes` on a card purchase | user | §6.1 | none |
| `open` | `under_review` | assign, or a chargeback request | agent | `support:dispute:write` | none |
| `open` | `closed` | cardholder withdraws | user | no chargeback filed | none; `resolution = 'withdrawn'` |
| `under_review` | `won` | agent denies the claim | agent | no chargeback `pending_approval` or `approved` | none; `resolution = 'denied'` |
| `under_review` | `evidence_submitted` | the chargeback is filed | system (filing) | the processor accepted | **chargeback posting** (§6.4) |
| `evidence_submitted` | `lost` | representment window passed with no representment | system (sweeper) | `now() ≥ respond_by_at` | none; `reversed_full` if the chargeback equals the capture, else `reversed_partial` |
| `evidence_submitted` | `won` | representment for the full chargeback | system (webhook) | `R = A` | **representment posting** (§6.5); `resolution = 'network_reversed'` |
| `evidence_submitted` | `lost` | representment for part of it | system (webhook) | `R < A` | **representment posting** for `R`; `resolution = 'reversed_partial'` |
| `won`, `lost` | `closed` | same transaction as the transition above | system | — | none |

Every other pair is `409 illegal_transition`. In particular, 10's generic transition route cannot
move a `cardholder` dispute to `evidence_submitted`; only a filing does. A cardholder dispute closes in
the same transaction that resolves it, because by then every posting it implies has committed.

**Deadlines.** `sweepDisputeDeadlines` gains three rules for the source:
- In `open` or `under_review`, it warns once at `respond_by_at − 7 days` with 10's
  `dispute.deadline_approaching`.
- At `respond_by_at` it emits `card.issuer_chargeback.window_missed` once and transitions nothing.
  Filing is then refused with `409 chargeback_window_expired`, and an agent must still resolve the
  dispute. A missed filing window is the platform's failure, not the cardholder's, so it is not
  resolved as a loss for anyone automatically.
- In `evidence_submitted` at `respond_by_at`, it applies the representment-window row above.

Each transition takes the dispute row `FOR UPDATE` and re-asserts its precondition (10's rule), and
each notice is guarded by its marker (§3.3). A re-run, on the same tick or a later one, therefore
does nothing.

### 6.3 Filing

Lock order everywhere in this split: **dispute row → chargeback row → card movement row → account
rows in sorted order** (the last through `postEntries`). Card movement rows are locked
`FOR NO KEY UPDATE`, never `FOR UPDATE` (14's V1).

```
POST /support/disputes/:id/chargeback   (Idempotency-Key; degradation mode checked first)
tx1 SERIALIZABLE:
  lock the dispute; source = cardholder; status open → under_review, or already under_review
  lock the capture
  chargeable = the cap below, from plain reads;  A = amountCents ?? chargeable
  0 < A ≤ chargeable, else 409 chargeback_exceeds_capture { refundedCents, chargeableCents }
  now < dispute.respond_by_at, else 409 chargeback_window_expired
  INSERT card_chargebacks: status 'approved' if A < threshold, else 'pending_approval'
      (§3.2's live-row indexes answer a second live request with already_charged_back)
  audit record, whose 'after' carries refundedCents and chargeableCents
  enqueueEvent('card.issuer_chargeback.requested')
COMMIT
if approved → file(chargebackId)
```

**The cap.** A chargeback may claim only what the cardholder still has at stake. With `C` the
capture's amount and `X` its authorization:

```
chargeable = max(0, min(C, captured(X) − refunded(X) − chargedBack(X)))
  captured(X)      the capture and force-capture movements on X
  refunded(X)      the refund movements on X (14 links a refund when the network names X)
  chargedBack(X)   the live chargebacks on X's other captures
```

- `refundedCents` is `refunded(X)` and `chargeableCents` is `chargeable`, in the 409 and in the audit
  record alike.
- A movement with no authorization (a force capture whose clearing named none, or named one 14 did
  not know) has nothing to net: `chargeable = C`.
- A refund that no authorization links cannot be netted. 10's agent view lists those for the agent to
  weigh (§5).
- The reads are plain `SELECT`s. They are race-safe because tx1 is SERIALIZABLE, and so is 14's
  refund handler, which reads the live chargebacks on its authorization (below). A request and a
  refund that each miss the other form a read-write cycle, so Postgres aborts one, and its retry sees
  the other. Two requests on sibling captures of one authorization are serialized the same way.

`approveChargeback` does what 10's approval does (a second agent, in time, with the CHECKs as the
backstop), commits `approved`, then calls `file`. Before it commits, it re-checks the cap the way tx1
does, SERIALIZABLE with plain reads, because a linked refund can land while a request waits up to 24
hours for its second agent:
- A request now over the cap answers `409 chargeback_exceeds_capture` and stays `pending_approval`.
  The approver rejects it, and a new request for the chargeable amount can follow (§3.2).
- The approval's audit record carries the re-checked `refundedCents` and `chargeableCents`.

```
file(chargebackId):
  degradation mode read_only or outage → 503 system_read_only; the row stays approved
  processor.fileChargeback(...)            ← outside any transaction; idempotent on chargebackId
    unavailable → 503 card_processor_unavailable; the row stays approved
    declined    → short tx: status network_declined; the dispute stays under_review; 422
    accepted    → tx2 SERIALIZABLE:
      lock the dispute, then the chargeback; already filed? return it (a re-drive got there first)
      lock the capture
      post the chargeback (§6.4); INSERT card_transactions (kind chargeback, the processor's
        network_txn_id); header 'card_chargeback'
      chargeback → filed: network_case_id, filed_at,
        respond_by_at = accepted.respondByAt ?? filed_at + CARD_REPRESENTMENT_WINDOW_DAYS
      dispute → evidence_submitted, with network_case_id and the new respond_by_at
      dispute_evidence rows: submitted_to_network_at = now
      audit record; enqueueEvent('card.issuer_chargeback.filed')
```

**Why `approved` is a durable state.** Once the processor accepts, the network has the chargeback
whether or not tx2 commits. A crash, a timeout or a read-only flip between the processor call and the
commit must therefore converge, not be forgotten. The tick calls `sweepChargebacks`, which re-drives
every `approved` row older than one minute through `file`. Because the processor is idempotent on the
chargeback id, it returns the same answer, and tx2's status check makes the posting happen exactly
once. Only `pending_approval` rows expire. An `approved` row never does, because the processor may
already have accepted it. For the same reason, nothing re-checks the cap after approval, neither tx2
nor the re-drive: the network may already hold the chargeback, and the ledger must follow it.

**Refunds after the request.** When 14's refund handler posts a refund linked to an authorization, it
reads the live chargebacks on that authorization's captures and emits
`card.issuer_chargeback.refund_after_filing` for each one, in the refund's transaction. The
cardholder may then be credited twice until the merchant represents with "credit issued", which is
the network's remedy; operations watches the event. With the race rule above, every linked refund is
either netted by a request or reported against it (§9.1 #3).

### 6.4 The chargeback posting: receivable first

The capture being charged back posted `C`. Of that, `W` came from the wallet and `S` from suspense, a
receivable 14 opened because the wallet could not cover the purchase. The chargeback `A` first cancels
what suspense fronted, then returns cash:

```
s = min(A, S)        w = A − s

debit  card_settlement   A          the network now owes the platform A
credit suspense          s          (omitted when 0) cancels the uncollected receivable
credit user_wallet       w          (omitted when 0)
```

Example: `C = 100`, `W = 60`, `S = 40`.
- A full chargeback of 100 credits suspense 40 and the wallet 60. The cardholder gets back exactly
  what they paid, and the receivable is gone.
- A partial chargeback of 50 credits suspense 40 and the wallet 10. The cardholder has now paid 50 in
  total, which is what is left of the purchase.

10's pro-rata construction cannot express this. It reverses the claimant's leg exactly and spreads
the rest, which does not balance when the wallet and suspense legs sit on the same side.

The wallet credit follows 14's refund rule:
- A frozen wallet accepts it, because 10's freeze blocks debits only.
- A closed wallet cannot. The credit goes to `suspense` and `card.issuer_chargeback.unapplied` is
  emitted.

The capture's `S` is the receivable as 14 posted it. No code path collects a card shortfall today (14
emits an event for operations). If operations has collected one by hand, the agent files for the
amount the cardholder actually lost, and 11's queue reclassifies the suspense credit.

### 6.5 The representment posting

A representment `R` is the network taking money back, so it is posted exactly as 14 posts a clearing
with no open authorization. It reuses that code rather than a copy of it:

```
debit  user_wallet       W' = min(R, A, available)   (0 if the wallet is frozen or closed)
debit  suspense          S' = R − W'                 (only when S' > 0)
credit card_settlement   R
```

- `S' > 0` emits 14's `card.shortfall.recorded`. The cardholder spent money the network has now
  reclaimed, and operations collects it.
- **The wallet never repays more than the chargeback credited.** `W'` is capped at `A`, so when
  `R > A` the excess `R − A` goes to suspense, even when the wallet could cover it. `card_settlement`
  still takes all of `R`: the network is authoritative over what it moved. Whether the excess is
  the cardholder's, the merchant's or the network's error is for operations to settle.
- No freeze follows. 10 freezes on a top-up chargeback because that is a fraud signal; a cardholder
  who lost a dispute is not one.
- The available balance is read with a plain `SELECT` before `postEntries` takes its sorted locks
  (14's rule).
- One `card_transactions` row (kind `representment`, the network's `network_txn_id`) and one
  `card_representment` header are written, and `card.issuer_chargeback.represented` is emitted.

The message's path through `receiveNetworkMessage`:

| Situation | Answer |
|---|---|
| The case is known and `filed` | Post, transition the dispute (§6.2), chargeback → `represented` |
| The case is already `represented` | Acknowledged `duplicate_representment`; nothing posts. 14's unique `network_txn_id` is the backstop |
| The case id is unknown, but the disputed capture has an `approved` chargeback | `503 chargeback_filing_in_progress`: the network answered before tx2 committed. The processor redelivers after the re-drive has filed |
| No chargeback exists for the case or the capture | Acknowledged `ignored` and recorded. Nothing to debit; 15's report parks the line in suspense |
| The dispute is already `lost` by the sweeper (a late representment) | Posted anyway: the network has taken the money. The dispute stays closed (terminal), the chargeback → `represented`, and the event carries `late: true` for operations |
| `R > A` | `card_settlement` takes all of `R`; the wallet pays at most `A`, and the excess `R − A` goes to suspense. Flagged in the event (`exceedsChargeback`, `excessCents`) for operations |

The handler has the shape of 14's other obligation handlers: one SERIALIZABLE transaction inside
`asObligation` that claims the event, runs the duplicate checks, and only then calls
`deferIfDegraded` (§6.8). A duplicate and an `ignored` message are therefore answered in every mode;
only a representment that would post is deferred.

### 6.6 Settlement through 15's report

The `card_issuing` report gains two record types. Both are matched exactly on the network id plus
kind, like 15's own types.

| `record_type` | Direction | Matches kind | Settles as |
|---|---|---|---|
| `chargeback` | `inbound`: the network pays the platform | `chargeback` | 15's refund settle: credit `card_settlement` `L`, debit `interchange_revenue` `I`, debit `payout_clearing` `L − I` |
| `representment` | `outbound`: the platform pays the network | `representment` | 15's purchase settle: debit `card_settlement` `L`, credit `interchange_revenue` `I`, credit `payout_clearing` `L − I` |

On a chargeback, `interchange_cents` is the interchange the issuer gives back. On a representment, it
is the interchange earned again.

15 stays the only reader of the report. The new lines become typed records from 15's issuer parser,
and 15's per-line apply step settles them by kind in its own per-line `SERIALIZABLE` transaction, so
15's postings guard, derived refs and crash-resume cover them unchanged. The apply step does not call
`@app/cards`. The chargeback and the representment were posted when they happened (§6.3, §6.5), so
the report only settles them. An unmatched line of either type is a break with its net in suspense,
exactly as for 15's own types. 15 keeps rejecting any type it has no handler for.

The trailer gains two totals after refunds: **chargebacks** and **representments**. The other two
figures become:
- net interchange = interchange on purchases and representments − interchange on refunds and
  chargebacks;
- declared net = purchases + representments − refunds − chargebacks − net interchange.

15's §6.3 proof that the declared net reaches `payout_clearing` carries over line by line, because the
new types settle in the same two shapes.

No real report exists yet; the renderer and parser change together and every report in the suites is
rendered. The format belongs to 15, so whichever split merges second makes the change. 15's stale-movement
sweep and its §9.1 invariants generalize unchanged once they range over all five kinds.

### 6.7 Closing 10's reversal path for card movements

**Shipped ahead of this split** (`fix/card-reversal-guard`); 16 relies on it and does not add it
again.

`requestReversal` (the agent's path) and `executeReversal` (the single posting path, which also
covers `ingestChargeback`'s system path) look the target `ref_id` up in `card_transactions`, for every
kind. Any hit is `409 original_not_reversible` with `details: { use: 'card_chargeback' }`. That covers
every shape with a target ref, `full_reversal`, `partial_reversal` and `representment_restore`
included.

A card movement is the network's money as much as ours. A posting that moves `card_settlement` without
a network movement behind it is a promise the network never made. `suspense_write_off` targets a
suspense position, not a ref, and is unaffected; a `representment_restore` of a reversal group passes,
because a reversal group is not a card movement.

### 6.8 Degraded mode

| Path | Behaviour in `read_only` or `outage` |
|---|---|
| Requesting a chargeback | Refused (`503 system_read_only`) before tx1. Nothing about a case should start in an incident |
| Filing (request, approval or re-drive) | Refused before the processor is called. A processor acceptance followed by a posting 13's guard refuses would leave the network ahead of the ledger. The row stays `approved`, and the tick files it after recovery |
| A representment | Deferred inside its handler, as 14 defers its other obligations: after the event claim and the duplicate checks, `deferIfDegraded` answers `503 system_read_only`, and the processor retries. Duplicates and `ignored` messages are still answered (§6.5) |
| Deadline transitions | Run. They write no ledger legs |

13's database guard stays the backstop.

### 6.9 PAN safety

No new surface can carry a PAN:
- the processor request carries ids, hashes and an amount;
- the processor's answer never passes the webhook's scans, so `file()` runs 14's `findPanPath` over it
  before tx2 stores anything (plan D10);
- the webhook body passes 14's two scans: its raw bytes before the parse, and every parsed value and
  key after it (14 plan V8);
- agent request bodies pass `panGuard()`;
- evidence is 10's S3 objects, referenced by id.

The new table carries prefix CHECKs or 04 allow-list entries for every id column, and the no-PAN
schema walk covers it.

---

## 7. Events

| Type | Payload (beyond the envelope) | Consumers |
|---|---|---|
| `card.issuer_chargeback.requested` | chargebackId, disputeId, userId, amountCents, requiresApproval | 13 |
| `card.issuer_chargeback.filed` | chargebackId, disputeId, txnId, refId, userId, cardId, amountCents, walletCents, suspenseCents, networkCaseId | 09 index + notify |
| `card.issuer_chargeback.declined` | chargebackId, disputeId, userId, declineReason | 13 |
| `card.issuer_chargeback.represented` | chargebackId, disputeId, txnId, refId, userId, cardId, amountCents, suspenseCents, late, exceedsChargeback, excessCents | 09 index + notify; 13 when `late` or `exceedsChargeback` |
| `card.issuer_chargeback.unapplied` | chargebackId, txnId, refId, userId, amountCents | 13 (operations) |
| `card.issuer_chargeback.window_missed` | disputeId, userId, captureTxnId | 13 (operations) |
| `card.issuer_chargeback.refund_after_filing` | chargebackId, disputeId, refundCardTxnId, authorizationId, amountCents (the refund's) | 13 (operations) |
| `card.shortfall.recorded` (14) | on a representment shortfall | 13 |
| 10's dispute events | `source: 'cardholder'` | 09, 13 |

09's history maps `card_chargeback` to an in-row and `card_representment` to an out-row, each for the
wallet's own leg only (14's rule). A chargeback that credited only suspense has no wallet leg and is
not a history row.

---

## 8. Failure modes

| # | Situation | Behaviour |
|---|---|---|
| 1 | Two agents request a chargeback on one dispute at once | One live chargeback per dispute (§3.2): one request; the other gets `409 already_charged_back` |
| 2 | A second dispute on a capture already charged back | One live chargeback per capture (§3.2): `409 already_charged_back` at request |
| 3 | Chargeback larger than the chargeable amount (§6.3), for instance after a linked refund | `409 chargeback_exceeds_capture` with `refundedCents` and `chargeableCents`, checked in tx1 |
| 4 | Network declines the filing | `network_declined`, nothing posted, the dispute stays `under_review` for an agent, who may request again (§3.2) |
| 5 | Processor down while filing | `503`; the row stays `approved`; the tick re-drives with the same id and posts once |
| 6 | Crash after the processor accepted, before tx2 commits | Same as 5. The re-drive gets the same acceptance, and tx2 posts once |
| 7 | Approval and a re-drive file at once | Both reach tx2. The chargeback lock serializes them; the second sees `filed` and returns it |
| 8 | Representment arrives before tx2 commits | `503 chargeback_filing_in_progress`; the processor redelivers after the filing commits |
| 9 | Duplicate representment, same or new event id | `duplicate_representment` or 14's event dedupe; nothing posts |
| 10 | Representment after the window closed the dispute | Posted, dispute untouched, `late: true` for operations |
| 11 | Representment on a frozen or empty wallet | Posted against suspense, `card.shortfall.recorded` |
| 12 | Chargeback credit to a closed wallet | Credit to suspense, `card.issuer_chargeback.unapplied` |
| 13 | Filing window missed | `window_missed` event; filing refused; an agent resolves the dispute |
| 14 | An agent tries 10's reversal on a card purchase | `409 original_not_reversible`; nothing posted |
| 15 | Read-only mode | §6.8 |
| 16 | A linked refund lands while a request waits for its second agent | The approval re-checks the cap: `409 chargeback_exceeds_capture`. The approver rejects, and a new request for the chargeable amount can follow |
| 17 | A linked refund lands after approval | Nothing re-checks, because the processor may already hold the chargeback. 14's refund handler emits `refund_after_filing`; the merchant's "credit issued" representment is the network's remedy |
| 18 | A refund no authorization links, or a disputed movement with no authorization | Not netted. The agent view lists the card's same-merchant refunds since the capture, and the agent sets `amountCents` |
| 19 | An approver rejects, or a request expires | The row stays as history and blocks nothing; an agent can request again on the same dispute (§3.2) |

---

## 9. Test plan

Integration against the live Compose stack. The processor and network are 14's drivable simulator.

| Suite | What it proves |
|---|---|
| `chargeback-intake.int.test.ts` | A card purchase opens a `cardholder` dispute with the filing deadline. Refunds, chargebacks and representments are refused. 10's full and partial reversal of a card movement is `409`. Withdraw works before filing and is `409` after. A purchase on a frozen or canceled card is disputable, and so is a suspense-fronted one, by its cardholder. The agent view lists the unlinked same-merchant refunds and no others |
| `chargeback-filing.int.test.ts` | Below the threshold it files at once; at or above, it waits, self-approval is `403`, and a second agent files. A network decline posts nothing. Processor unavailable is `503`, and the tick files once. Window expired and amount over the cap are `409`. A linked refund before the request lowers the default amount and the cap, with `refundedCents` and `chargeableCents` in the `409` and in the audit record. One landing while the request waits makes the approval `409`; one landing after approval files unchanged and emits `refund_after_filing`. A force capture with no authorization is not netted. After a rejection, an expiry or a network decline, a new request on the same dispute files. Read-only refuses before the processor. The exact §6.4 legs for `S = 0`, full with `S > 0` and partial with `S > 0`. Frozen-wallet credit; closed-wallet credit goes to suspense |
| `chargeback-concurrency.int.test.ts` | `Promise.all`: two requests on one dispute yield one chargeback; an approval racing the re-drive yields one posting; a representment racing the deadline sweeper yields one outcome; a request racing a linked refund either nets it or reports it with `refund_after_filing`; two requests on sibling captures of one authorization never exceed the cap together |
| `chargeback-representment.int.test.ts` | Full representment is `won`/`network_reversed` with 14's clearing legs. Partial is `lost`/`reversed_partial`. Shortfall goes to suspense with the event; frozen wallet goes all to suspense. Duplicate posts nothing; unknown case is `ignored`. Arrival during filing is `503`, then posts after the re-drive. Late after the sweeper posts with `late`. Read-only is `503` |
| `chargeback-deadlines.int.test.ts` | The window closes `evidence_submitted` disputes as `lost`. Warning before the filing deadline; `window_missed` at it, with no transition. Each notice fires once across ticks (10's own deadline suite asserts the same for `network` disputes, §3.3). A re-run on the same tick does nothing |
| `card-settlement-chargebacks.int.test.ts` | A report with chargeback and representment lines settles each against its movement. `payout_clearing` moves by the declared net. A trailer that omits either new total is rejected |
| `chargeback.property.int.test.ts` | Seeded: card traffic through 14's driver, random disputes, filings (with declines, outages and crashes), representments (full, partial, late, duplicate), then 15's reports with random drops and redeliveries. Invariants §9.1 |
| Read side | Real outbox rows through 09: a chargeback is an in-row for the wallet leg, a representment an out-row; a suspense-only chargeback is no row |
| `upgrade.int.test.ts` | `0032`–`0034` apply over a live `0031` database; both CHECKs validate; 0033 refuses to apply over an executed reversal of a card movement |

### 9.1 Invariants

1. The ledger sums to zero, every account equals its re-sum, and no wallet is negative.
2. `card_settlement` equals captures plus representments minus refunds minus chargebacks, over the
   card movements with no 15 match row.
3. Every capture has at most one live chargeback. Each chargeback's amount is at most the
   `chargeableCents` in its request's audit record, which is at most the capture's. For every live
   chargeback, the refunds linked to its authorization sum to that record's `refundedCents` plus the
   `refund_after_filing` events that name it.
4. Every `filed` or `represented` chargeback has exactly one `chargeback` movement, and every
   `represented` one has exactly one `representment` movement. No other movement references a
   chargeback.
5. Every `cardholder` dispute in `evidence_submitted` has a `filed` chargeback. Every closed one with a
   filed chargeback has the resolution §6.2 assigns to its representment amount.
6. No executed reversal request targets a `ref_id` that has a `card_transactions` row.
7. An `approved` chargeback never survives a completed tick while the processor is up.

---

## 10. Definition of done

1. `0032`–`0034` apply on a fresh database and over a live `0031` one. Both re-created CHECKs
   validate, and 0033's guard refuses a corrupted database.
2. A card purchase opens a `cardholder` dispute, whatever the card's status; no other card movement
   can be disputed; 10's reversal path refuses every card movement.
3. Filing implements §6.3: four-eyes at storage level; the cap nets linked refunds at request and at
   approval, and every linked refund it did not net is reported; the network's decline posts nothing;
   and an accepted filing posts exactly once through crashes, outages and races.
4. The chargeback and representment postings are exactly §6.4 and §6.5, proven per shape. No wallet
   goes negative.
5. Every §6.2 transition is tested, including the sweeper's, and every other pair is `409`.
6. 15's report settles both new kinds, and the declared net reaches `payout_clearing` for every file.
7. Read-only mode behaves as §6.8.
8. The property test holds every §9.1 invariant.
9. The no-PAN schema walk passes with the new table; every new route is classified; the
   by-construction allow-list still holds (`@app/cards` is already on it).
10. F15 is claimed by `16-card-chargebacks` in the coverage map and discharged by named tests. The
    coverage audit has 0 gaps.

---

## 11. Open questions for the plan

1. **Credit at filing, or after the representment window?** Proposed: at filing. That is when the
   platform gains its claim on the network, and it is what issuers do. The exposure is a representment
   the cardholder cannot cover, which lands in suspense with an event.
2. **Own approval table, or a `card_chargeback` shape on 10's `reversal_requests`?** Proposed: own
   table with 10's two CHECKs copied. 10's `executeReversal` posts in one transaction and cannot call a
   processor between approval and posting.
3. **The trailer change.** 15 owns the format. Whichever split merges second extends it; agree the
   field order with 15 before building.
4. **Knob defaults.** `CARD_CHARGEBACK_FILING_DAYS` 120 and `CARD_REPRESENTMENT_WINDOW_DAYS` 30, the
   common network windows. Each has a minimum of 1, and boot fails if 10's customer filing window is
   longer than the chargeback filing window.
