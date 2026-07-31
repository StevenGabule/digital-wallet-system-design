# Implementation Plan — Split 07, Merchant Payments

Hand-written, same rhythm. The spec predates §9 and the shipped 02–06; the deltas below are
binding (manifest §9 outranks the spec, and shipped seams are facts).

## 1. The §9-wins deltas

**D1 — R3 overrides §6.6: `merchant_payout` never goes negative.** 02's DB CHECK and
`postEntries` both enforce it (the spec's open question 3, answered the other way). A
refund after the payout swept the funds debits `merchant_payout` **up to its available
balance** and routes the shortfall to `suspense` — the same three-leg receivable shape 05
ships for T10 wallet clawbacks. Consequences:
- The refund still always posts; the payer is never blocked by the merchant's batch schedule.
- A shortfall sets `payout_blocked_reason = 'refund_shortfall'` and emits
  `merchant.payout.blocked` — payouts stop until 10's ops clears the receivable, mirroring
  the rail-return blocking already specced. "Captures repay the negative balance" is dead
  (there is no negative balance); collection is 10's, against the suspense trail.
- Spec tests 28–33 are re-aimed: balance floors at 0, suspense carries the shortfall,
  `merchant.payout.negative_aged` is not emitted (nothing can age negative — recorded).

**D2 — 03 owns the KYB record, not just the machine.** Shipped 03 already stores merchant
CIP ciphertext, beneficial owners, screening evidence and runs the full state machine for
`mer_*` subjects (`submitKyb`, `submitApplication`, the T-table, `requireKycApproved`).
07's `merchant_kyb_submissions` + `merchant_principals` tables would be a SECOND KYB record
— they are **not built**. `merchants.status` projects 03's profile status
(`draft → kyb_pending/kyb_review → active/rejected/suspended`); `POST /:id/kyb` maps the
spec's body onto 03's `KybBusiness` and submits through 03's pipeline;
`syncMerchantKybStatus()` (worker tick) projects 03's decisions and ACTIVATES (opens the
`merchant_payout` account) on approval. Tax ids live in 03's envelope; 07 stores none.

**D3 — 05 owns the payout hold.** Shipped `startPayoutSaga` reserves (places the hold on
`merchant_payout`) inside its own transaction. 07's `runBatch` does NOT `placeHold`; it
computes eligibility, calls `startPayoutSaga`, and records `merchant_payouts` with the
saga's `holdId`. `applySagaOutcome` is a projection sync (`syncPayoutStates()` reads
`money_sagas` terminal states) — 07 contains no saga machine, per DoD 8.

## 2. Other shipped-surface notes

- `RiskContext.action = 'merchant_payment'` exists in 02's union; the payer is the subject.
- Capture = `releaseHold` + `postEntries` in one tx for ALL captures (§6.2's own rule;
  R2-blessed); `settleHold` is called nowhere.
- QR codec: `DWP1.<b64url(payload)>.<b64url(hmac)>` signed with `Config.qr.signingSecret`
  under a static `kid: 'k1'` (rotation = adding keys to the map; deferred, recorded).
- `transactions.type`: captures `merchant_payment`, refunds `refund` (both in 02's enum).
- Migration `0013`: five tables (`merchants`, `payment_intents`, `refunds`,
  `wallet_qr_tokens`, `merchant_payouts`) — the two KYB tables dropped per D2.
- Intent/QR sweepers ride the service tick like 03's; tests call them directly.

## 3. Stages

- **A** — migration 0013; pure core (`computeFeeSplit`, `computeRefundSplit`,
  `buildCaptureLegs`/`buildRefundLegs`, QR codec) + the §9 unit batteries (fee boundaries,
  cumulative refund rounding incl the 333/333/334 and 1000×1¢ proofs, QR tamper/skew/keys).
- **B** — merchants + KYB projection over 03; intents (full §6.2 table), one-shot
  `POST /v1/payments` with `cpm` consumption; refunds with the D1 shortfall path; payout
  batches over 05 + projection sync; routes + service; integration suites (capture legs,
  concurrency `Promise.all` set, refund-after-payout under R3, payouts incl R01 return
  blocking, KYB gate); DoD audit.
