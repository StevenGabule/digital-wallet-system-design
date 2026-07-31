# Split 05 — Definition of Done audit

Walked against spec §10 after both stages landed. `npm run verify`: 800 tests green.
Every §3.5/§3.6 contract was renegotiated against SHIPPED 02/04 under manifest §9 —
see plan §1; the §9-wins deltas are restated below where they touch a DoD line.

| # | DoD item | Evidence | Result |
|---|---|---|---|
| 1 | POSTs idempotent via M3, `202` having reserved and called no rail on the request thread | `saga.int.test.ts` (`two concurrent POSTs… one saga, one hold`); rail calls live only in the worker | **PASS** |
| 2 | Poll GETs project §5.3 | `settles a bank top-up…` asserts `completed`; ids resolve by txn or saga, owner-scoped 404 | **PASS** |
| 3 | Three tables with every §3 constraint incl `sse_one_success_uq` + the webhook PK | `0012_money_sagas.sql`; both indexes exercised by the concurrency tests | **PASS** |
| 4 | `decideNextAction` pure, exhaustive, table-driven | `decide.test.ts` — 17 cases incl double-invocation purity and the park-not-compensate rows | **PASS** |
| 5 | Both flows survive every drivable rail outcome, ledger summing to zero after each | settle / fail / timeout→indeterminate / R01 pre-settle / R10 post-settle / card auth+capture+settle / chargeback / late T+2; `wholeLedgerSum()===0n` closes every scenario | **PASS** |
| 6 | The §6.5 asymmetry: top-up auto-abandons at 15 min, cash-out escalates at 24 h, hold intact | both tested, incl the hold's `pending` state and extension surviving the escalation, and `force_settle` resuming C13 | **PASS** |
| 7 | Signature over RAW bytes before any parse/lookup/ledger touch; unsigned call leaves tables byte-identical | `webhooks.int.test.ts` (`touches NO table`, reordered-keys raw-bytes case) | **PASS** |
| 8 | Dedupe on the composite PK, proven by concurrent double delivery | `two concurrent deliveries… the PK arbitrates` | **PASS** |
| 9 | Out-of-order + post-terminal webhooks ranked/recorded/parked, never dropped | stale-rank-after-returned parks `saga_terminal`; late settlement for an abandoned top-up parks with the ledger untouched | **PASS** |
| 10 | Crash points resume with exactly ONE rail submission | crash-between-call-and-record (same `railIdemKey`, 1 op), started-row orphan retried under attempt N+1, drifting `request_hash` parks | **PASS** |
| 11 | Forward legs `pending_settlement` → settled, fixture 11 can consume | R2-pattern posting under the saga's refId; settlement via 02's new `settleRef` (R1's assigned helper, landed here); `rail_operations` carries `ref_id` + `expected_settlement_date` (R5's linkage) | **PASS** |
| 12 | Returned top-up on a spent balance + `reverses_ref_id` + `wallet.overdrawn` | **§9-wins delta:** R3 + 02's DB CHECK forbid a negative wallet, so the clawback debits the wallet to available and routes the shortfall to `suspense` (a receivable); `wallet.overdrawn` fires with `shortfallCents`; `reverses_ref_id` stamped on all three legs | **PASS w/ recorded delta** |
| 13 | `startPayoutSaga` rides the identical machine; chargeback relayed with txnId+refId, no entries | payout e2e (no consumer KYC call); chargeback test asserts entry-count identical before/after | **PASS** |
| 14 | No PAN column; ingest scan; schema test | 04's walker covers 05's tables (24 reviewed allow-list entries); ingest scan rejects 422 with roe-style trace/network exclusions; no-raw-body schema assertion | **PASS** |
| 15 | Events only via `enqueueEvent` inside the causing tx | every emit sits inside its `withTransaction`; the declined-pull test proves a rolled-back path leaves no forward events | **PASS** |
| 16 | No NODE_ENV, no Step Functions | config-driven rails/clock; grep-clean | **PASS** |

## Defects found by this split's own tests (fixed)

1. **The claim lease sabotaged its own decider** — leasing `next_attempt_at += 5 s` made the
   just-claimed saga look not-due; decisions now run at the lease horizon.
2. **Host↔container clock skew starved the poller** — DB `now()` runs ahead of the host
   Date, so freshly-stamped work was never due; the due comparison now uses the database
   clock (02's own lesson, third appearance).
3. **The idempotent echo of `submitted_unknown` read as acceptance** — a retried submit
   returning the unresolved row would have posted legs for money that may never move.
4. **Ingest PAN scan flagged legitimate trace numbers** — 1-in-10 Luhn-valid 15-digit
   traces; the scan now carries `roe_no_pan`'s exact exclusions.
5. **`settleRef` under 02's one-posting-per-ref guard** — R1's "append under one ref_id"
   collides with `RefIdAlreadyPostedError`; the helpers post under derived refs
   (`<ref>_settle` / `<ref>_release`), the shipped hold pattern generalized, with family-
   netting making every re-run a no-op.

## Recorded deltas and simplifications (plan §1)

T9/C9 pre-settlement compensation is the released-mirror marker alone (settled reversing
legs for never-settled money would corrupt balances) · secret-rotation overlap deferred ·
the poller doubles as the webhook fast path (250 ms tick; no EventBridge consumer) · 02's
expired-hold sweeper is not saga-aware; 05 owns hold lifetimes by extension (T18/C6) ·
saga/step ids use 01's grammar; refs are `ref_*` text · `merchant_payout` headers use the
`withdrawal` transaction type (the enum lacks a payout member; 07 owns that vocabulary).
