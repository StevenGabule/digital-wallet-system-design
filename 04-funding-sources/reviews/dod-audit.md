# Split 04 — Definition of Done audit

Walked against spec §10. `npm run verify`: 755 tests green.

| DoD item | Evidence | Result |
|---|---|---|
| All eight tables with §3's constraints/indexes; `token_ref` + `contains_pan_like`; every token column uses the domain | `0011_funding_sources.sql`; `no-pan.int.test.ts` (`token_ref rejects a bare PAN`, structural walk) | **PASS** |
| `BankRail`/`CardRail` with Log + Simulated behind `BANK_RAIL`/`CARD_RAIL` | `@app/rails` + `services/funding-sources` composition root | **PASS** |
| Every drivable outcome tested: bank settle/settle_late/fail/timeout/R01/R02/R03/R07·R10; card authorize/decline/capture/settle/chargeback (+void, refund, fees) | `rails.int.test.ts` — 18 cases, incl `settled → returned` 45 days later via `forceReturn` and the T+1-open/T+2-settled break | **PASS** |
| `advance` resolves only after due events fired, across two pumps | `advance resolves… with a CONCURRENT second pump racing it` (SKIP LOCKED coordination; plan §1's two-process interpretation, recorded) | **PASS** |
| All three settlement files to S3 via LocalStack, deterministic, regeneration idempotent, sealed files never overwritten | NACHA structural asserts (94 chars, ×10 blocking, addenda 99 reason+trace, masked DFI field), CSV trailers, `sequence 2 leaves sequence 1 intact` | **PASS** (full golden fixtures deferred — determinism proven by same-digest regeneration; recorded) |
| `verifyRailSignature` proven after a 60-day advance | signature contract test: ok / mismatch / stale / malformed on the RAIL clock | **PASS** |
| `panGuard()` mounted + exported; redaction shipped | mounted on both mutating routes; `railLogRedaction` exported (01's logger merge deferred to 13's audit — recorded) | **PASS** |
| No-PAN schema test passes, provably CAN fail, covers every split's tables; Luhn live sweep | `no-pan.int.test.ts` — pan_probe proves failability; 91-entry reviewed allow-list; maximal-run Luhn semantics | **PASS** |
| KYC gate on creation via `requireKycApproved`, duplicated nowhere | `linking is refused until KYC is approved` — before any token exchange; `requireUsable` deliberately does not re-check | **PASS** |
| Unlink-in-flight: return still lands, new operations refused, row survives | `unlink during an in-flight ACH…` | **PASS** |
| Every §9 concurrency claim via `Promise.all` | one-key link, same-token link, 3× concurrent verify (≤3 attempts), requireUsable-vs-unlink | **PASS** |
| No `NODE_ENV`; `AWS_ENDPOINT_URL` only; sim import fence | `CLOCK`/`BANK_RAIL` config values; no fence lint (13 audits — recorded) | **PASS w/ deviation** |
| 05/07/10/11 plannable from §4 alone | `@app/rails` exports the full §4 surface incl webhook shapes + signer | **PASS** |

## Defects found by this split's own tests (fixed)

1. **Micro-deposit attempts rolled back with the 422** — the increment lived in the same
   transaction as the thrown mismatch error, so `attempts` stayed 0 forever: unlimited
   brute-force guesses. Restructured to commit the counter before throwing.
2. **`date`-column mapping was timezone-poisoned** — node-pg parses `date` as LOCAL
   midnight; `toISOString()` shifted every effective/settlement date a day backwards on a
   UTC+ machine, emptying settlement files. Local-getter formatting inverts pg's parse.
3. **Catalog-walk race** — `pg_get_constraintdef` could touch a parallel suite's dropped
   OID; fenced with a MATERIALIZED CTE that collects only this schema's constraint OIDs.

## Cross-split changes

- 02's `%_cents` type pin re-pinned to exact-integer (its intent) — 04's spec itself
  mandates `smallint` micro-deposit amounts.
- `SCOPES` + `funding_sources:read/write`, `support:funding_sources:read` (R12; pin now 15).
- `Config.rails` (+ `kms()`-style factories unchanged); settlement bucket in bootstrap.

## Recorded simplifications (upgrade triggers in spec)

Cleartext micro-deposit amounts (spec's own call) · no Fed holiday calendar · timeout's
`afterMs` accepted but not slept (a real wait inside the caller's tx would hold row locks)
· webhook delivery skipped when `RAIL_WEBHOOK_BASE_URL` unset (05 sets it) · `sim_clock`
self-heals its singleton row (the truncate-between-tests lesson, third occurrence).
