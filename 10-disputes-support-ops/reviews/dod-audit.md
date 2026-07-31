# 10 — Definition-of-Done audit

Audited against `spec.md` §10 with plan.md's deltas (D1–D11) applied.

| # | DoD item | Verdict | Evidence |
|---|---|---|---|
| 1 | Every agent-caused posting derives from an existing ref | **PASS** | `routes.int.test.ts`: route enumeration (`printRoutes` contains no `/ledger-entries`, no `/adjust`) plus the behavioural half — smuggled `accountId`/`direction`/`legs` fields on `POST /support/reversals` change nothing about the derived plan. The four shapes accept a `ref_id`/`suspensePositionId`, a bounded amount, and text; nothing else. |
| 2 | `reverses_ref_id` on every leg; the chain walks | **PASS** | `reversal-freeze.int.test.ts` (every leg of a partial carries it); `chargeback.int.test.ts` walks `ref_A ← ref_C ← ref_D` through `getCorrectionHistory` for a chargeback reversed then restored on representment. |
| 3 | One construction, one posting path | **PASS** | `planLegs`/`planWriteOff` are the only leg derivers; `executeReversal` is the only production caller of `postEntries` in this split (chargeback ingestion and restores route through it). |
| 4 | `getBalanceAsOf` reproduces history | **PASS** | Pay day-1 / reverse day-30 / query day-15 shape proven; as-of-now equals the cache to the cent; future asOf → 422 — all against the DB clock (the Docker-skew lesson, applied twice). |
| 5 | Four-eyes survives a service-layer bug | **PASS** | `four-eyes.int.test.ts`: with the service checks bypassed via direct SQL, `rvr_no_self_approval`, `rvr_four_eyes` (reading the FROZEN `requires_approval`), and `rvr_executed_ref_uniq` each reject independently; config threshold changes cannot retro-toggle a stored row. |
| 6 | One freeze mechanism | **PASS** | grep for `accounts SET status` finds exactly `freezeAccount`/`releaseFreeze` in `freeze.ts`. 06's scorer path calls the same function (plan D1 wiring, re-run green); the §9.6 row-shape test proves system and agent freezes differ only in actor. |
| 7 | A frozen user reads, disputes, and cannot move money | **PASS** | `routes.int.test.ts`: frozen user opens/reads/evidences/withdraws a dispute over HTTP; `reversal-freeze.int.test.ts`: plain debit blocked at BOTH layers (postEntries' friendly 403 and the 0016 trigger on a direct posting), inbound credit posts, reversal credits land. |
| 8 | `suspense` absorbs every uncovered clawback | **PASS** | §6.4's worked example exactly (2000/7700); the property test (200 pairs) proves the constrained account is never debited past available; positions surface via `suspense.position_opened`; the four-eyed write-off nets suspense to zero. |
| 9 | Missed representment window → lost by the sweeper | **PASS** | `lifecycle.int.test.ts`: three sweeper runs on one expired dispute produce ONE transition to `lost`/`response_window_expired` (then `closed`); the −72 h warning event fires. |
| 10 | The audit store is independent, concretely | **PASS** | Separate schema ✔; `app_rw` INSERT-only proven by an actual denied SELECT ✔; chain values DB-assigned (caller-supplied 0/'' overwritten; tamper via owner-disabled trigger breaks verification at the right seq) ✔; zero FKs out of `audit` (information_schema) ✔; NDJSON export to the Object-Locked bucket read back and matched ✔. |
| 11 | Ledger sums to zero after every test | **PASS** | Asserted inline in every posting test (`ledgerSum === 0`); the shared teardown drift check is 02's standing suite, re-run green. |
| 12 | All §9 tests exist, written first, green on Compose | **PASS** | 109 files / 1046 tests green, including the §9.3 `Promise.all` set (concurrent approvals, exceeding partials, freeze-vs-transfer atomicity, concurrent duplicate chargeback, same-agent audit chain continuity). |

## Reconciliations that shaped the build (plan D1–D3)

- **The freeze**: §6.7's "stage 10a alongside 06" never happened — 06 shipped a risk-state
  freeze. 10's account-level primitive is now the only `accounts.status` writer and 06
  drives it in the same transaction; the risk state remains the gate's fast-path signal.
- **02's frozen semantics were RELAXED, not added**: shipped `postEntries` rejected every
  leg on a frozen account; §6.7 requires credits and corrections to pass. Nothing had ever
  written `'frozen'`, so the re-pin regresses nothing.
- **Chargebacks ride 05's shipped T11 relay** ("10 owns what happens next"): ingestion is
  an event consumer; unsettled-saga chargebacks stay inside 05's rank lattice.
  `networkCaseId := providerEventId` in v1 (the simulator mints no case ids).

## Deliberate simplifications (ponytail ledger)

- Chargeback OUTCOME delivery is a support-router hook (`/network-outcome`) rather than a
  second webhook vocabulary — the sim has no outcome event. Upgrade trigger: a rail that
  sends one; `ingestChargebackOutcome` is already the seam.
- Reason-code allow-lists are small representative sets (open Q1's recorded answer).
- Reg E stays excluded (open Q2); written-off-position recovery linkage deferred to 11
  (open Q3). Failure-mode 9 (archived original) throws `original_not_reversible` without
  the finance-ops paging path — 13's alerting owns pages.
- The audit-reader path is `SET ROLE wallet_audit_reader` on dedicated connections (roles
  are NOLOGIN — 09 plan D7's recorded shape).

## Infra findings fixed during the build

- pgcrypto pinned to `public` (a per-test-schema install vanishes with the schema and
  blinds the audit trigger); the shared audit DDL serialised under an advisory xact lock
  (concurrent `CREATE OR REPLACE` races); the OpenSearch container OOM-killed under
  repeated full runs (exit 137) — restarted, unrelated to 10's changes.
