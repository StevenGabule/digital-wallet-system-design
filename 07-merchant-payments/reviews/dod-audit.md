# 07 — Definition-of-Done audit

Audited against `spec.md` §10, with plan.md's §9-blessed deltas (D1–D3) applied.
Verdict per item: **PASS** / **PASS w/ note** / **DEVIATION (recorded)**.

| # | DoD item | Verdict | Evidence |
|---|---|---|---|
| 1 | F7 end to end | **PASS** | `kyb.int.test.ts` (onboard→KYB→active), `routes.int.test.ts` (in-store QR §5.3 + online §5.2), `refunds.int.test.ts` (partial refund), `payouts.int.test.ts` (bank payout settles via 05+04). |
| 2 | Three-leg posting, boundary-tested, pure fee fn | **PASS** | `src/fees.ts` is I/O-free; `fee-split.test.ts` covers §9 1–9 (incl. the 19/20-cent tip point and the MAX_SAFE/10000 exactness sweep); `capture.int.test.ts` 16–17 prove 3-leg and 2-leg zero-fee shapes. |
| 3 | All posting via `postEntries` | **PASS** | `grep -rn "INSERT INTO ledger_entries" packages/merchant-payments/src` → empty. Captures/refunds call `postEntries(tx, …)` only. |
| 4 | Refund is never an UPDATE of an entry | **PASS** | Test 62 (`invariants.int.test.ts`) pins the source; 02's R1 trigger makes it impossible at runtime. Refunds post reversing sets with `reversesRefId` (M9), proven in `refunds.int.test.ts`. |
| 5 | QR payload contract + replay story | **PASS** | `src/qr.ts` (§6.4 codec, ±30 s skew, kid select); `qr.test.ts` 46–49 (tamper, unknown kid, skew edges, cpm payload hygiene — no user id/wallet/handle); routes suite 50–52 prove single-use/revoke/max through the payment path. Static-QR "no replay resistance needed" is documented in §6.4 and the mps test asserts a replay simply makes a new authenticated payment. |
| 6 | §6.2 fully table-tested incl. rejected transitions | **PASS** | `intents.int.test.ts` — every row: create/payerHandle, bind-confirm, manual hold (+60 s expiry pin), automatic capture, risk-block terminal, insufficient-funds *stays* `requires_confirmation` then succeeds after top-up, capture-exceeds, cancel/expire from each live state, replay semantics, terminal rejections, `not_a_party`, owner-self-pay. |
| 7 | Concurrency claims via `Promise.all` | **PASS** | `concurrency.int.test.ts` 22–27: double-confirm (manual + automatic), capture-vs-expire, cpm race across two merchants, refund pair exceeding remainder, refund-vs-payout-batch, 50-way hot-account captures. |
| 8 | Payout via 05; no saga machinery in 07 | **PASS** | `src/payouts.ts` calls `startPayoutSaga` and PROJECTS `getSaga` results (plan D3); no retry/compensation code exists in 07. `payouts.int.test.ts` drives 04's simulated rail through 05's worker. |
| 9 | Refund-after-payout | **DEVIATION (recorded, plan D1 under R3)** | R3 (manifest §9) forbids a negative `merchant_payout`; 02's DB CHECK enforces it. The shortfall is routed to `acc_suspense_usd` as a receivable, `payout_blocked_reason='refund_shortfall'` is set, `merchant.payout.blocked` emitted; `merchantPayoutBalanceCents` (never negative) is in the §5.4 response. Proven in `refunds.int.test.ts` (full-shortfall + split-cover + recovery); `merchant.payout.negative_aged` is not emitted — nothing can age negative. |
| 10 | Events only via `enqueueEvent(tx,…)` | **PASS** | `grep -rn "sns\|SNS" src` → empty; all emits are `enqueueEvent` on the mutating tx. |
| 11 | `idempotent()` on money POSTs + §6.3 layers | **PASS** | Every §5 money POST carries `idempotent()` (routes.ts); test 45 proves key-reuse-different-body 422; the durable refund layer (`refunds_dedupe_idx` + replay-returns-original with 200) is proven at both the function and route level. |
| 12 | No PAN / tax id / user identifier in QR | **PASS** | test 49 asserts decoded cpm keys are exactly `{v,t,jti,max,cur,exp,kid}`; repo-wide no-PAN walker covers 07's tables (allow-list entries reviewed in `packages/rails/test/pan-allowlist.ts`); `taxId` is accepted once and envelope-encrypted inside 03 (07 stores none — plan D2), asserted by response-shape test 59. |
| 13 | `AWS_ENDPOINT_URL` only switch | **PASS** | `grep -rn "NODE_ENV\|isLocal" src` → empty. |
| 14 | Green against Compose, no network | **PASS** | Full `npm run verify` green (see repo test run; suite counts: 26 unit + 67 integration for 07). |

## Deliberate simplifications (ponytail ledger)

- **QR key rotation** is a one-entry map under `kid:'k1'` reading `Config.qr.signingSecret`. Upgrade trigger: a second live key.
- **Payout batch scheduling** is a slow interval in `services/api` guarded by the `(merchant, batch_date)` unique row. Upgrade trigger: a real scheduler/cron split.
- **`merchant_payouts` cursor pagination** orders by id (stable, not strictly temporal). Upgrade trigger: a merchant with >100 payouts caring about order across pages.
- **KYB principals** map `ssnLast4` into 03's CIP `governmentId` with placeholder contact fields (plan D2 records this; 03's envelope is the system of record).
- **`needs_operator` payout sagas stay `in_flight`** (spec edge 11): the one-live index keeps a second payout out until the operator resolves 05's saga.
- **Test 27's retry budget**: the suite raises `DB_TX_MAX_RETRIES` to 12 for the deliberate 50-writer pile-up on one row — M8's hot-account shape; the real mitigation is split 12's.

## Findings fixed during the audit window

- **Pool-starvation livelock**: `getMerchant()` (pool query) was called inside open transactions (capture, confirm phase 1, refund). Under 50-way load every connection waited on the pool while holding a connection. Fixed with `getMerchantTx(tx, …)`; the 50-way test went from a 210 s hang to 1.3 s.
- **Risk-block rollback**: the `failed` marking was thrown-through inside its own tx (the 04 outcome-object lesson, again). Now commits the marking, then throws the 403.
