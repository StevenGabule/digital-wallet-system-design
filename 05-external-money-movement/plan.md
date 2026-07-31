# Implementation Plan — Split 05, External Money Movement

Hand-written, same rhythm. The spec was written before 02/04 shipped; §3.5/§3.6 are
renegotiated here against the SHIPPED surfaces, under manifest §9 (which outranks the spec).

## 1. The renegotiated contracts

| Spec §3.5 asks | Shipped reality | Resolution |
|---|---|---|
| #1 state-only UPDATE allowlisted by the trigger | **R1 rejected it**: entries INSERT-immutable in every column; `state` is per-LEG; settlement APPENDS | 05 adds R1's assigned-but-unshipped helpers to 02 (additive): `settleRef(tx, refId)` — neutralize the ref's open pending pair with `released` mirrors + re-post the pair `settled`, all under the SAME refId (exactly `settleHold`'s 4-leg shape, generalized) — and `releasePendingRef(tx, refId)` — mirrors only, the "will never settle, stop matching" marker. |
| #2 pending/available split | Shipped exactly: `pending_cents = Σ signed(pending+released)`, `available = balance + min(pending,0)` | A pending CREDIT (top-up in flight) is visible-not-spendable; a pending DEBIT (cash-out) reduces available. No change. |
| #3 saga-aware `settleHold` posting pending legs | `settleHold` posts the real pair **settled** unconditionally | Not used for T7/C7. R2's blessed pattern instead: **`releaseHold` + `postEntries`(forward pair, `pending_settlement`, under the saga's own refId) in one transaction**. |
| #4 `postEntries` never asserts availability | It asserts post-state `available ≥ 0`, and `chk_accounts_no_overdraft` is a DB CHECK | Moot — see T10 below. |
| #5 `reverses_ref_id` populated | Column exists; `postEntries` never writes it | Additive: `PostEntriesArgs.reversesRefId?` stamped on every leg. |
| #6 sweeper skips saga holds | 02's sweeper knows nothing of sagas | 05 owns hold lifetimes by EXTENSION (T18: extend when < 10 min margin; C6 extends to deadline + 1 h at escalation). The sweeper guard is not built; recorded risk: a wedged worker longer than the margin loses the belt and keeps only the braces. |

**T10 (returned top-up on a spent wallet) under R3.** The spec overdraws the wallet; R3 +
the DB CHECK forbid a negative `user_wallet`. R3's own doctrine (refund-after-payout →
`suspense`, "a receivable is what that account is for") applies verbatim: the clawback
debits the wallet **up to its available balance**, debits `suspense` for the shortfall,
credits `funding_clearing` in full — three legs, zero-sum, `reverses_ref_id` set.
`wallet.overdrawn` still fires (payload carries `shortfallCents`) so 10's collection case
opens. Recorded as the §9-wins delta.

**T9/C9 (return BEFORE settlement).** The spec posts settled reversing legs + marks
originals `released`. Under leg semantics, settled reversing legs for money that never
settled would corrupt `balance_cents` (and trip the CHECK): the correct compensation is
`releasePendingRef` ALONE — the released mirrors ARE the marker, availability restores, no
settled movement is invented. Terminal `returned` with `reversal_ref_id = NULL`.

| Spec §3.6 asks of 04 | Shipped 04 | Adapter (inside `@app/money-movement`) |
|---|---|---|
| `submitDebit/submitCredit(idemKey)` | `debit/credit(tx, AchRequest{railIdempotencyKey})`, rows in caller tx, throws typed errors | Called inside the step's own short tx (TX2); `RailTimeoutError.railOpId` keeps the op findable. |
| `getStatus(idempotencyKey)` | `getOperation(railOpId)` + unique `(rail, rail_idempotency_key)` | Probe = `SELECT rail_operations WHERE rail_idempotency_key` → map status. |
| `chargeAndCapture` | `authorize` + `capture` | One adapter fn, two calls, one tx. |
| `resolveFundingSource` | `fundingSourceReader.requireUsable(tx,…)` + kind fields | Direct. |
| webhook `reference` | payloads carry `railOpId`; types `card.chargeback` | `rail_reference := railOpId`; `card.chargeback` normalized to the spec's `card.chargeback.opened`. |

Other deltas: saga/step ids use 01's grammar (`newId('sag')`, 16-char) not 26-char;
`ref_id` is `ref_*` text (02's CHECK), not uuid. R5's `recordExpectation` is subsumed —
`rail_operations` already carries `ref_id` + `expected_settlement_date` per posting, which
is the linkage 11 needs; formal helpers land with 11.

## 2. Shape

- Migration `0012`: `money_sagas` (+`money_saga_kind/rail/status` enums), `saga_step_executions`
  (`sse_attempt_uq`, `sse_one_success_uq`), `webhook_events` (PK `(provider, provider_event_id)`).
- `@app/money-movement`: `decide.ts` (PURE `decideNextAction`), `start.ts` (reserve prefix),
  `executor.ts` (claim-attempt / rail call / record, the compensations), `webhooks.ts`
  (receive → verify raw bytes → allow-listed fields → PAN scan → durable row; apply with the
  rank lattice), `routes.ts`, `worker.ts` (`runDueSagas` + webhook drain — the poller IS the
  fast path at a 250 ms tick; no separate outbox consumer, recorded).
- `services/saga-worker`; routes mounted in `services/api`.
- E2E realism: tests point `RAIL_WEBHOOK_BASE_URL` at the test server, so 04's pump delivers
  REAL signed webhooks into 05's endpoint when the sim clock advances.

## 3. Stages

- **A** — 02 helpers (`settleRef`, `releasePendingRef`, `reversesRefId`) + their tests;
  migration; pure `decideNextAction` + table-driven unit tests.
- **B** — start/executor/webhooks/worker/routes; integration suites (§9.2–§9.7 selection:
  every drivable rail outcome e2e, indeterminate asymmetry, crash/concurrency proofs,
  webhook security); services; DoD audit.
