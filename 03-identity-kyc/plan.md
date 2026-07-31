# Implementation Plan — Split 03, Identity & KYC

Hand-written plan against [`spec.md`](spec.md), following 02's stage rhythm: one stage, one
verify-gated commit, an inline review per stage, a DoD audit at the end. Prose, not code.

## 1. Ground truth — what 01/02 actually ship (verified against code, not specs)

| Need | Reality |
|---|---|
| `users` table | `0002_users.sql`: `id, handle UNIQUE, phone_e164 UNIQUE, created_at`. **No `email` column.** |
| Scopes | `SCOPES` in `@app/auth` has no `kyc:*` entries. R12: adding a scope = editing that object. |
| ID prefixes | `ID_PREFIXES` lacks `kyd kyr scr aml kyo`. `mer`, `fs`, `usr` exist. |
| KMS | `kms` already in LocalStack `SERVICES`. No `kms()` factory in `@app/config` yet. |
| S3 presigned POST | `@aws-sdk/s3-presigned-post` not installed. `s3()` factory + `s3ClientConfig()` exist. |
| Redis | `redis()` factory exists in `@app/config` (R10). |
| KYC seam in 02 | **None.** `TransferDeps = { directory, riskGate }`. 03 must add one (see D3). |
| Secrets | `resolveSecretValue` pattern in `env.ts`; its comment invites the second `*_SECRET`. |
| Partitioning | 02's `create_ledger_partition(date)` + runway helper; no DEFAULT partition, by argument. |

## 2. Stages

- **A** — migration `0009` (every 03 table + grants + partition fn), `@app/clock`,
  `@app/kyc` scaffold (errors/types), prefixes + scopes + config additions, schema tests.
- **B** — state machine T1–T17 (`FOR UPDATE`, history row, `enqueueEvent`, all one tx),
  the hard gate (`requireKycApproved`/`requireAllKycApproved`/`getKycStatus`), lifecycle
  entry points (`openProfile`, `suspendSubject`, `reinstateSubject`, reopen). Concurrency proofs.
- **C** — KMS envelope crypto (AAD, fingerprints), `submitCip`/`submitKyb`, presigned-POST
  document flow + abandon sweeper, bootstrap (KMS alias + bucket).
- **D** — `KycProvider` + `SanctionsScreener` (Log + Simulated), `submitApplication`,
  `applyProviderVerdict`, poll sweeper (3-timeout rule), `decideReview` four-eyes,
  `rescreenBatch`.
- **E** — `screenMovement` (persist contract, Redis external-party cache, 40 ms budget),
  the 02 seam (D3) + `POST /v1/users` + full HTTP surface, KYB e2e, log canary,
  evidence-completeness test, DoD audit.

## 3. Decisions

**D1 — 03's errors extend `AppError`.** Spec declares `extends Error` with `code`/`httpStatus`
fields; that is `AppError`'s exact shape, and extending it means 01's error handler produces
the envelope and the generic-message discipline for free. Codes ship byte-identical to §4/§5.

**D2 — `users` gains `email TEXT UNIQUE` (additive migration, recorded as a 01 change).**
`POST /v1/users` takes `{ handle, phone, email }` and silently discarding a field is worse
than storing contact data next to the phone number that already lives there. CIP identity
fields (name/DOB/address/gov-id) stay ciphertext-only; email/phone are contact data, same
class as what `users` already holds.

**D3 — the 02 seam is a port, mirroring `RiskGate`.** `@app/ledger` gains `IdentityGate`
(one method, `screen(...)`) + `allowAllIdentityGate`; `TransferDeps` gains the field;
`executeTransfer` calls it after recipient resolution, **before** `withTransaction`, and
calls `screening.persist(tx)` inside the posting transaction. `@app/kyc` exports the real
adapter; `services/ledger`'s composition root injects it. 02's tests gain one field at
construction sites — additive, same class as 02 adding `Tx.isolation` to 01. The
recipient-vs-caller error mapping (`recipient_kyc_required`) lives in the adapter, so 02
carries zero KYC logic.

**D4 — routes mount in `services/api`** (spec sanctions "a combined API service"); the poll
and document sweepers start there too. No `services/kyc` process.

**D5 — `sanctions_screenings` partitions via `create_sanctions_partition(date)`**, cloned
from 02's pattern, 4 months seeded, no DEFAULT partition (02's argument: misfiling must be
an outage before it is silent).

**D6 — config**: `kyc.provider` / `kyc.screener` ∈ `log|simulated|vendor` (default `log`),
`kyc.docsBucket`, `kyc.kmsKeyAlias` (`alias/wallet-pii`), `kyc.fingerprintKey` — the second
`*_SECRET` through `resolveSecretValue`, 32-char floor, **no default**. `.env` on existing
checkouts must gain `KYC_FINGERPRINT_KEY` by hand (the exact trap 02's audit recorded for
`QR_SIGNING_SECRET`).

**D7 — scope mapping**: `kyc:read`, `kyc:review`, `kyc:admin` added to 01's registry (R12).

**D8 — `@app/clock` ships as 01 built it (R9): `{ now(), nowMs() }`, no `after()` timers.**
The spec's `after(ms, fn)` + microtask-draining `advance()` exist to drive simulators; the
same outcomes fall out of *poll-based* simulators that compare `clock.now()` against
programmed deadlines — deterministic, no timer registry, no drain semantics to get wrong.
`SimulatedKycProvider.parked()` and `resolve()` ship as specified; `afterMs` scripts resolve
on the first poll at-or-after the deadline. The 72-hour-review-in-milliseconds test holds.

## 4. Deliberate simplifications (each has an upgrade trigger in the spec)

- Decrypt access records are structured log lines (no PII) until 13's audit store exists.
- `vendor` provider/screener values are reserved, unimplemented (spec open question 2).
- No periodic re-verification cadence (spec §2's own simplification).
- SAR filing out of scope (R15 / X10).
- Object Lock / lifecycle asserted to the extent LocalStack CE implements them; the
  bootstrap sets versioning + SSE-KMS default encryption + lifecycle + object-lock flags and
  the test asserts what LocalStack can echo back. Recorded, not hidden.
- `retain_until` stamping runs at subject closure — no split owns closure yet; column ships,
  stamping deferred to 10.

## 5. Traps carried forward from 01/02

- `withTransaction` callbacks may run twice — no side effects inside except rows + outbox.
- `enqueueEvent` needs ambient `RequestContext` — sweepers wrap ticks in `runWithContext`.
- `useTestSchema` truncates between tests — anything migration-seeded needs an `ensure*`
  helper (02's `ensureChartOfAccounts` lesson).
- Nested `withTransaction` throws — every lifecycle fn takes the outermost position, and
  `openProfile(tx, …)` composes into the caller's.
