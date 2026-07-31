# 08 — Definition-of-Done audit

Audited against `spec.md` §10 with plan.md's deltas (D1–D6) applied.

| # | DoD item | Verdict | Evidence |
|---|---|---|---|
| 1 | F8 end to end — request money, split a bill N ways | **PASS** | `routes.int.test.ts` (create → accept over HTTP with the §5 shapes; even 1000/3 → 334/333/333 split with per-participant requests); `lifecycle.int.test.ts` test 8. |
| 2 | All §3 constraints exist and each rejects its violation | **PASS** | Migration `0014` carries every CHECK + the deferred trigger. Proven: `zero_share_has_no_request` (splits test 6), the sum trigger at COMMIT with 23514 + its message (test 21), `no_self_request`/status CHECKs exercised through the service refusals; `accepted_has_xfer` and `pending_unresolved` hold by construction on every write path and would abort any drifting UPDATE. |
| 3 | Ledger reached ONLY via `executeP2PTransferInTx` | **PASS** | Test 13 greps `src/` for `postEntries|placeHold|settleHold` → empty; the accept path calls 02's composable inside the same tx as the row flip (plan D1/D2). |
| 4 | `allocateEven` sums exactly across the range | **PASS** | `allocate.test.ts`: spec table rows, 1000/3, 1-cent-across-5, deterministic sweep over n ∈ [1,25] + seeded randomized layer over total ∈ [1,10⁷]; max−min ≤ 1 asserted throughout. |
| 5 | A pending request moves no money; a failed accept leaves nothing | **PASS** | Test 7 (both balances + entry count identical, zero holds; same for a 5-way split); test 9 (insufficient funds → still `pending`, `transfer_id` NULL, only the funding entry exists, outbox has ONLY `request.created`). |
| 6 | Six events via `enqueueEvent(tx, …)` with §7 fields | **PASS** | All emits are `enqueueEvent` on the owning tx; no SNS/SES/notification call exists in the package. `request.accepted` carries `transferId`; `split.settled` carries creator/total/participantCount (concurrency test 15). |
| 7 | Every concurrency claim has a `Promise.all` test | **PASS** | Suite 14–18: sibling accepts (both land, two refs), three-way settle (exactly ONE `split.settled`), same-key double accept (one transfer, {200,409} or replayed 200s), accept-vs-decline (one winner; decline win → zero entries), same-key double create + two concurrent sweeps over one due set (each row expired once, six events). |
| 8 | Keyed endpoints: reject missing / replay / 409 processing | **PASS** | Routes suite: 400 `idempotency_key_required`, replay returns the stored 201 with the same id, changed body → 422; the concurrent-accept test observes `request_still_processing`. |
| 9 | Green on Compose, `AWS_ENDPOINT_URL` the only switch | **PASS** | Full `npm run verify` green; no `NODE_ENV`/`isLocal` anywhere in the package. |

## Plan deltas exercised

- **D1**: `executeP2PTransferInTx` extracted in 02; `executeTransfer` refactored onto it —
  02's 128 ledger tests re-ran green on the shared path before anything in 08 used it.
  Caller-minted `refId` keeps 03's screening evidence tied to the entries it vouches for.
- **D2**: risk and identity run before the transaction (06's contract), re-checks run under
  the request-row lock. A risk block leaves the request `pending` (test 10) — unlike 07's
  intents there is no terminal `failed` here, by §6.1's table.
- **D3**: KYC refusals surface 03's codes (`kyc_required` et al., 403) — lifecycle test 25.
- **D6**: handle (with `@` sugar), phone, and userId all resolve; misses are
  `404 payee_not_found` with zero rows written (splits test 24, all-or-nothing).

## Findings fixed during the audit window

- **07's pan-allowlist claimed a guard that was never mounted**: the free-text entries said
  "panGuard preHandler on every mutating 07 route" but `merchant-payments/src/routes.ts`
  never wired it. Found when 0014's `memo`/`note` columns hit the no-PAN walker and the
  same claim was about to be repeated. `panGuard()` is now mounted on 07's five free-text
  mutating routes AND 08's two creates, and 08's routes suite proves the rejection
  (`pan_in_request_body`, zero rows written).

## Deliberate simplifications (ponytail ledger)

- **List cursor** is base64url `[createdAtISO, id]` keyset — no total count, no backward
  paging. Upgrade trigger: a UI that needs either.
- **`invalid_cursor`** (422) is an 08-local code the spec table omits — a malformed cursor
  had to say something.
- **Sweeper cadence** rides `services/api`'s existing 5 s tick rather than a dedicated 60 s
  interval — same materializer-never-gate semantics, one fewer timer; tests call it directly.
- **Note length reuses `invalid_amount`'s 422** rather than minting a new code (one-line
  guard; spec's error table has no note-specific code).
