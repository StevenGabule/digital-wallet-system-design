# 08 — Implementation plan (reconciled against shipped 01–07)

Spec is authoritative except where the manifest (§9) or an already-shipped contract wins.
Deltas below are the complete list; everything else lands as written.

## 1. Deltas from the spec

**D1 — §11.1 resolved: 02 gains `executeP2PTransferInTx`, gates stay OUTSIDE the tx.**
02 shipped `executeTransfer(principal, body, deps, client)` owning its own transaction, with
identity screening and the risk gate run BEFORE it opens — 02 §4.6 rule 1 / 06's call contract,
which outranks §4.0's sketch of `RiskGate.assess` inside the composable. The additive change
(precedent: `settleRef` for 05, `IdentityGate` for 03): extract the in-tx half as

```ts
executeP2PTransferInTx(tx, { initiatorId, fromUserId, toUserId, amountCents, currency, note? })
  → { transferId, refId, fromAvailableCents, toAvailableCents }
```

— resolves both `user_wallet`s by userId inside the tx, `postEntries`, `transactions` header,
`transfer.completed` event. `executeTransfer` refactors onto it (one code path; 02's suites stay
green and pin the seam). No `riskContext` parameter: the CALLER runs
`identityGate.screen(...)` + `assessWithDeadline(...)` before its transaction and passes the
screening's `persist(tx)` in — exactly how `executeTransfer` orders it.

**D2 — accept is three-phase** (the shipped 02/07 shape): cheap validation reads → identity
screen + risk assess (action `'p2p_transfer'` — the closed `RiskContext.action` union has no
request-specific member, and an acceptance IS a p2p transfer) → `withTransaction`: `FOR UPDATE`
the request row → re-check pending/expiry → `screening.persist(tx)` →
`executeP2PTransferInTx` → flip the row → `request.accepted` (+ `split.settled` aggregate
check). §6.2's central claim — the flip and the ledger write commit together — holds verbatim.

**D3 — error codes follow shipped contracts.** KYC refusals surface 03's coded errors
(`kyc_required` / `kyc_rejected` / `kyc_suspended`, all 403), not the spec table's
`kyc_not_approved`. Risk blocks surface the reason AS the code (06 contract 4), `risk_blocked`
being the default. `insufficient_funds` 422 comes from 02 unchanged.

**D4 — schema types follow shipped 01.** `requester_id` / `payer_id` / `creator_id` are TEXT
(`usr_*` — `users.id` is TEXT, not UUID). `req\_%` / `spl\_%` CHECKs on the PKs like every
sibling table. `spl` joins `ID_PREFIXES` (registry pin re-pinned, 4th time).

**D5 — no `services/requests` process.** Routes mount in `services/api` beside 03/05/07 (same
recorded delta as 07); the 60 s sweeper rides the existing tick; tests call it directly.

**D6 — `resolvePayee` is 08-local composition** over shipped pieces: `{handle}` / `{phone}` →
02's `postgresWalletDirectory`, `{userId}` → direct wallet lookup; any miss →
`404 payee_not_found` (create-side code per §5; 02's own transfer path keeps
`recipient_not_found`).

## 2. What ships where

- `infra/migrations/0014_requests.sql` — §3 verbatim modulo D4: three tables, the deferred
  `split_shares_sum_to_total` trigger, all CHECKs (`no_self_request`, `accepted_has_xfer`,
  `pending_unresolved`, `zero_share_has_no_request`), the four listed indexes.
- `packages/ledger/src/transfers.ts` — D1 extraction (02 change, pinned by 02's tests).
- `packages/requests/` — `allocate.ts` (pure), `resolve.ts` (D6), `requests.ts`
  (create/accept/decline/cancel/get/list + sweeper), `splits.ts` (create/get/cancel + derived
  status), `routes.ts` (§5 table: `idempotent()` on the two creates + accept), `index.ts`.
- `services/api` — mount + sweeper tick (D5).
- No stored split status (§3), no reminders, no per-request expiry, no self-participant (§2).

## 3. Stages

- **A** — migration 0014; `spl` prefix + registry re-pin; `allocateEven` + §9 unit battery
  (1–3, property over total ∈ [1,10⁷] × n ∈ [1,25]).
- **B** — D1 extraction in 02; services + routes + wiring; integration suites §9 4–25
  (allocation-in-DB, no-money-at-rest test 7, acceptance 8–13 incl. the architecture-import
  test, `Promise.all` set 14–18, lifecycle/expiry/splits/gates 19–25); DoD audit;
  commit-gated `npm run verify`.
