# Implementation Plan — Split 06, Risk & Fraud

Hand-written, same stage rhythm as 02/03. Spec [`spec.md`](spec.md) is the what; this is
the order and the deltas against what 01–03 actually shipped.

## 1. Ground truth

| Spec assumes | Shipped reality | Consequence |
|---|---|---|
| §4.1's rich `RiskContext` (subjectUserId, counterparty union, userAgentHash, non-optional device) | 02's `RiskContext`: `action p2p_transfer\|topup\|withdrawal\|merchant_payment`, `principal`, `from/toAccountId`, `amountCents`, `deviceId?`, `ipAddress?` | **02's declaration binds** (its seam notice + open question 1). subjectUserId := `principal.userId`; device rules skip when the field is absent. |
| `risk:admin` scope | Registry has `risk:read` / `risk:write` (R12) | GETs take `risk:read`, mutations `risk:write`. No new scope. |
| 02 passes real `idempotencyKey`/`correlationId`/device | 02 passes `''` and omits device | Additive 02 fix: routes extract `Idempotency-Key`, `x-device-id`, `request.ip`; `executeTransfer` forwards them and stamps `correlationId()` from context. |
| D5 reads the event's device | No ledger event carries a device (spec says so itself) and `risk_decisions` has no device column | The phase-1 script records `risk:lastdev:{userId}` (30 d TTL); D5 reads it. Recorded deviation. |
| histogram `risk_gate_duration_ms` | core metrics = counters + gauges | counter `risk_gate_fail_open_total` + per-row `elapsed_ms`; duration distribution lives in `risk_decisions` and the latency test. |

## 2. Stages

- **A** — migration `0010` (six tables + seeded rule rows + grants), `@app/risk`: rule
  predicates + param schemas, config cache (5 s poll, **boot fail-closed on zero rows**),
  the phase-0/1/2 evaluator with one Lua script (increment-before-read), 50 ms budget +
  fail-open, freeze/step-up/state primitives. Unit + gate integration tests (budget,
  abort, redis-down, failmode-closed, all three `Promise.all` concurrency proofs).
- **B** — async scorer (`RulesScorer` D1–D6, SQS consumer with `risk_processed_events`
  dedupe, DLQ), admin routes, bootstrap (queue + DLQ + EventBridge rule), 02 wiring
  (`services/ledger` swaps `allowAllRiskGate`; route passes client facts), freeze-blocks-
  transfer e2e through `/v1/transfers`, DoD audit.

## 3. Decisions

- **Invalidation of `risk:state`** is a helper (`invalidateSubjectState`) the mutating
  CALLER runs after its transaction commits — `withTransaction` has no after-commit hook,
  and the 300 s TTL plus the Postgres-backed R0/R1 fallback bound the damage regardless.
- **Seeds live in the migration** (actor `system:migration`, audit rows included) so a
  fresh database boots a gate that enforces §6.1's defaults — an empty `risk_rules` refuses
  to start, so the seed is load-bearing.
- **The consumer is driven by SQS directly in tests** (SendMessage with the EventBridge
  envelope the rule would deliver): deterministic, no bus-latency flake. The bus→queue rule
  itself is created by bootstrap.
- **`gate.fail_mode`** is a rule row (`params.mode`), audited like any threshold.
- **v1 single Redis, not cluster** — the script spans slots; upgrade trigger recorded in
  the spec.
