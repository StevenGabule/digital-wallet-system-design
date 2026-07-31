# Split 03 — Definition of Done audit

Walked against spec §10 after Stage E landed. `npm run verify`: typecheck, lint, smoke and
the full suite green (see the Stage E commit for the count). Same rhythm as splits 01/02.

| # | DoD item | Evidence | Result |
|---|---|---|---|
| 1 | `requireKycApproved` exported, throws the three documented codes; no other identity check exists in 02/04/05/07 | `gate.int.test.ts` (per-status codes, fail-closed DB error); 02's only identity call is the `IdentityGate` port whose real impl calls this | **PASS** |
| 2 | Both counterparties gated; `recipient_kyc_required` reachable in a test | `screening.int.test.ts`: `unverified recipient → 403 recipient_kyc_required` through the REAL `/v1/transfers` | **PASS** |
| 3 | State machine matches §6.2 transition for transition; illegal-transition test for every non-listed pair | `transitions.int.test.ts`: spec-transcribed table equality + 67-pair illegal cartesian (14 events × 6 statuses − 17 legal), each asserting nothing written | **PASS** |
| 4 | `KycProvider` Log + Simulated; drivable approve/reject/pend/timeout; 72 h review in a millisecond test | `application.int.test.ts`: all four outcomes + `a 72-hour manual review resolves in milliseconds` (wall-clock asserted < 5 s) | **PASS** |
| 5 | `SanctionsScreener` Log + Simulated; clear/hit/fuzzy drivable; Log impl logs fingerprints | all three outcomes exercised; `LogSanctionsScreener` logs `queryFingerprint` hex only (canary key-scan enforces) | **PASS** |
| 6 | `screenMovement` single call site, `persist(tx)` exercised by the evidence-completeness test, cached path does no vendor call | `screening.int.test.ts`: rollback shares fate, `callCount === 0` on cached path, every posted `ref_id` has one screening row per counterparty over 12 real transfers | **PASS** |
| 7 | CIP KMS-envelope-encrypted with per-row AAD; schema allow-list test; log canary | `cip.crypto.int.test.ts` (AAD tamper fails), `kyc.schema.int.test.ts` (allow-list), `canary.int.test.ts` | **PASS** |
| 8 | Documents by presigned POST with size/type/SSE-KMS enforced by policy; lifecycle + Object Lock asserted against LocalStack | `documents.int.test.ts`: 16 MB → EntityTooLarge, wrong type / missing SSE rejected, `GetObjectLockConfiguration` + 3-stage lifecycle asserted | **PASS** |
| 9 | KYB runs the same machine; 07 can gate on `requireKycApproved('mer_…')` | `submitKyb` + owner rows tested; merchant profiles run the same T-table (prefix CHECK proves the id space) | **PASS** |
| 10 | Complete evidence trail, no plaintext PII anywhere | canary haystack covers outbox payloads + history + screenings + docs columns | **PASS** |
| 11 | `@app/clock` published and importable by 04 | shipped by 01 (R9); consumed here via poll-based simulators (plan D8) | **PASS** |
| 12 | Every §8 concurrency claim has a `Promise.all` test | `kyc.concurrency.int.test.ts` (approve-vs-reject, duplicate approve, gate-vs-suspend SSI marker, duplicate suspend) + `application.int.test.ts` (concurrent verdicts, duplicate vote, two-agent 2-approval) + `documents.int.test.ts` (slot race) | **PASS** |
| 13 | F1/N9 demonstrably enforced: a transfer cannot complete for a non-approved subject; a sanctioned counterparty blocks a movement | `screening.int.test.ts`: suspended/unverified sender 403s through `/v1/transfers`; internal hit suspends + blocks; external hit blocks | **PASS** |

## Deviations, recorded

- **D2 (plan):** `users.email` added — contact data next to the phone number 01 already
  stores. CIP identity fields remain ciphertext-only.
- **D8 (plan):** `@app/clock` keeps 01's `{now, nowMs}` shape; simulators are poll-based
  rather than timer-driven. Spec's `after()`/async-`advance()` surface not built — nothing
  needed it.
- **Manual-review doc restriction:** §6.2's "only the doc types the review requested" is not
  modelled (the schema itself carries no requested-set column); `manual_review` accepts any
  doc type. Upgrade trigger: a reviewer actually asking for it.
- **Poller timeout counter is worker-memory** (T9's consecutive-timeout rule); a restart
  resets the count. The alternative was a schema column for worker state.
- **Decrypt access records** are structured log lines (subjectId + purpose) until 13's audit
  store exists.
- **Log canary** asserts artifacts (events, responses, text columns) plus a static key-scan
  of every `log.*` call site in `@app/kyc` — raw stdout capture is impossible in-process
  (pino → sonic-boom → fd writes bypass `process.stdout.write`).
- **Scope names:** `kyc:read` / `kyc:review` / `kyc:admin` added to 01's registry per R12;
  the registry pin tests re-pinned to twelve.
- **`sanctions_screenings` stamping**: an inline movement clear re-stamps
  `screened_list_version` in `persist(tx)` so the next movement takes the cached path —
  slightly stronger than the spec's rescreen-only stamping.

## Changes to earlier splits (all additive)

| Change | Why |
|---|---|
| `@app/ledger` gains `IdentityGate` + `allowAllIdentityGate`; `TransferDeps.identityGate`; `executeTransfer` screens before the risk gate and persists evidence inside the posting tx | Plan D3 — the seam mirrors 02's own RiskGate precedent; 02's suite updated at one construction site and stays green |
| `@app/config` gains `kms()` and `Config.kyc` (+ `KYC_FINGERPRINT_KEY`, required) | §6.3/§6.6. Existing checkouts must add `KYC_FINGERPRINT_KEY` to `.env` by hand — the exact `QR_SIGNING_SECRET` trap 02's audit recorded |
| `ID_PREFIXES` gains `kyd kyr scr aml kyo`; `SCOPES` gains the three `kyc:*` scopes | §3 / R12 |
| `infra/bootstrap.ts` creates `alias/wallet-pii` + the object-locked docs bucket | §6.4; concurrent-alias race tolerated (0003's CREATE ROLE lesson) |
