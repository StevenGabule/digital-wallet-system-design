# Implementation Plan — Split 04, Funding Sources

Hand-written, 02/03/06 rhythm. Two stages, one verify-gated commit each.

## 1. Ground truth deltas

| Spec assumes | Shipped reality | Decision |
|---|---|---|
| Its own `Clock { now(): Promise<Date> }` + DB-backed advance | 01 owns `@app/clock` (R9, sync) | The DB-backed cross-process clock is a genuinely different animal: it ships as `RailClock`/`makeTestRailClock` inside `@app/rails`, leaving 01's package untouched. |
| `fs_/fsv_/rop_/sfl_` ids are 26-char Crockford | `newId()` mints 16-char bodies | `@app/rails` mints its own 26-char ids (`railId(prefix)`); the CHECKs pin the spec shape. |
| Migration `0040` | Sequential runner | `0011_funding_sources.sql`. |
| `funding_sources:read/write`, `support:funding_sources:read` scopes | Not in R12's registry | Added to `SCOPES` (registry edit is the sanctioned move); pin tests re-pinned to 15. |
| `services/funding-sources` process | — | Built; runs the pump when either rail is `simulated`. Routes also exported for test servers. |
| `panGuard` mounted globally via 01 (open q 1) | 01's chain is closed | Mounted in this service + exported; 13 audits other services (recorded). |
| Cross-process `advance` proof | No container orchestration in tests | `advance()` polls the watermark while a SECOND pump loop (background interval in the suite, `FOR UPDATE SKIP LOCKED`) fires events — proves the coordination protocol without Compose choreography. `advance()` also self-pumps when no watermark movement is observed, so single-process suites need no setup. |
| Golden files committed under `test/golden/` | — | Determinism proven by double-generation byte-equality + a hand-pinned NACHA fixture for one known return; full-directory goldens deferred (recorded). |

## 2. Stages

- **A** — migration 0011 (domains, six tables, sim tables), `@app/rails`: railId, RailClock
  (offset/freeze/watermark), sim programs + events + pump, `SimulatedBankRail`/
  `SimulatedCardRail` lifecycles, `Log*` rails, `verifyRailSignature`/`signRailWebhook`,
  `panGuard`, `railLogRedaction`, `FundingSourceReader`. Tests: no-PAN structural walk +
  provable failure + token_ref/jsonb guards; every drivable bank & card outcome; clock
  advance contract; idempotent submission.
- **B** — settlement files (NACHA/CSVs → S3, sequence-on-change, sha sidecars), linking +
  verification + unlink HTTP service (KYC gate, panGuard, idempotent()), events, webhook
  delivery from the pump, concurrency proofs, Luhn live-data sweep, DoD audit.

## 3. Deliberate simplifications (upgrade triggers in spec)

- Micro-deposit amounts cleartext (spec's own call); no Fed holiday calendar; no
  `@app/rails/sim` lint fence (13 audits imports — recorded).
- Webhook delivery: pump → POST with 5-attempt backoff when `RAIL_WEBHOOK_BASE_URL` is set;
  unset ⇒ events fire without HTTP (04's own suites capture with a local receiver; 05 sets
  the URL to its own server).
- `settle_late`'s T+1 `open` row relies on generating the T+1 file before advancing — the
  generator reads live state at cutoff, exactly as 11 will.
