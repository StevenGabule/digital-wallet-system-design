# Split 06 — Definition of Done audit

Walked against spec §10 after both stages landed. `npm run verify`: 719 tests green.

| # | DoD item | Evidence | Result |
|---|---|---|---|
| 1 | `RulesRiskGate` replaces the allow-all at the composition root, `RiskGate`/`RiskContext` unchanged from 02's declaration | `services/ledger/src/main.ts` (the promised one-line swap + `ruleConfig.start()`); `gate-contract.test.ts` makes drift a tsc failure | **PASS** |
| 2 | All ten sync rules, table-configurable, audited, no rule DSL | `risk.gate.int.test.ts` thresholds; `risk_rule_audit` asserted on PATCH; predicates are named TypeScript functions | **PASS** |
| 3 | Budget tests pass on the Compose stack; fail-open metric exported | `holds its own budget` (500 warm: p50 ≤ 5 ms, p99 ≤ 50 ms, zero fail-opens) + deterministic abort (60 ms stall → allow/fail_open in ~50–80 ms); `risk_gate_fail_open_total` counter | **PASS** |
| 4 | Fail-open tested in both directions; frozen users provably blocked with Redis dead | `Redis down` case blocks the frozen user via the Postgres fallback while phase-0 still blocks; `gate.fail_mode=closed` returns `risk_unavailable` | **PASS** |
| 5 | All three concurrency claims proved with `Promise.all` | exactly-5-of-10 velocity, shared-key bucket-advances-by-1, 5× freeze → one action row/event | **PASS** |
| 6 | Async scorer freezes and forces step-up e2e, deduped on `event_id`, commit-to-decision measured | `risk.scorer.int.test.ts`: D1+D3+D4 ≥ 80 → frozen → real `/v1/transfers` 403 `account_frozen` (measured < 5 s); [50,80) → step-up; duplicate event → one row | **PASS** |
| 7 | Exactly one freeze mechanism | `freezeAccount`/`unfreezeAccount` in `@app/risk`; the scorer calls it; no other code path writes `risk_subject_state`; no freeze HTTP route exists here | **PASS** |
| 8 | No model, no feature store, no shadow mode | one `Scorer` interface, one `RulesScorer` | **PASS** |
| 9 | Migrations forward-only on empty DB; no isLocal; every reason code documented and reachable | 0010 applies in every test schema; codes exercised: `account_frozen`, `step_up_required`, `velocity_exceeded`, `daily_limit_exceeded`, `amount_ceiling_exceeded`, `device_denied`, `ip_denied`, `device_shared`, `device_reputation`, `ip_multi_user` (flag), `risk_unavailable` | **PASS** |

## Defects found by this split

### In 06's own evaluator, caught by its tests (fixed)

The 5 s LRU fronted **every** `risk:state` miss, not just the Redis-outage path — so a
cleared step-up (whose invalidation had just deleted the Redis key) kept blocking its user
for up to 5 s of healthy-path staleness. The LRU now serves only the outage fallback; an
ordinary miss reads Postgres directly. Caught by the no-deadlock step-up test.

### In 02 — the seam contract was not honoured (fixed, additive)

`RiskBlockedError` hardcoded `code: 'risk_blocked'` with the gate's reason relegated to
`details`. 06's call contract 4 (binding on 02) says the reason IS the error code. Fixed;
02's pin test re-pinned, fallback preserved for a reasonless block.

## Deviations, recorded (plan §1)

- 02's shipped `RiskContext` binds; §4.1's richer shape is not built. Device/IP rules skip
  when the fact is absent.
- `risk:read`/`risk:write` from R12's registry instead of the spec's `risk:admin`.
- D5 reads `risk:lastdev:{userId}` (written by the phase-1 script) — no ledger event and no
  spec table carries a device.
- The DLQ test asserts the consumer's posture (poison never deleted; redrive policy
  maxReceiveCount 5 present) rather than waiting out 5 real visibility timeouts.
- Histogram → counter + `elapsed_ms` rows (core metrics has no histogram type).
- 02's route now forwards `Idempotency-Key`, `x-device-id` and `request.ip` into the risk
  context (`TransferClientFacts`, additive).
