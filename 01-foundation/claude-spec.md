# Synthesized Spec — Split 01 Foundation

The normative specification is **[`spec.md`](spec.md) as amended on 2026-07-27** — it already
carries exact DDL, TypeScript signatures, algorithms, failure modes, a named test list, and a
12-point definition of done. This document does not restate it; it records what was layered on
top by research (`claude-research.md`) and interview (`claude-interview.md`), and fixes the
context every plan section must hold.

## What 01 is

The primitives twelve other splits stand on: `Money`, `withTransaction` (serialization retry,
`TxRolledBack` vs `TxInDoubt`), the checksum-guarded migration runner, config + AWS SDK v3
clients behind the `AWS_ENDPOINT_URL`-only switch, JWT auth + `Principal` + scopes, logging
with correlation IDs, the M3 idempotency middleware on DynamoDB, the transactional outbox +
EventBridge publisher, `services/api` + `services/outbox-publisher`, the Compose stack, and
`@app/test-support`. Requirements owned: **N2, N7, M3**. 01 moves no money.

## Binding inputs, in precedence order

1. `project-manifest.md` §2 (stack), §6 (non-negotiables), **§9 (cross-split resolutions)**
2. `01-foundation/spec.md` (amended)
3. `requirements.md` (project-wide IDs and mechanisms)
4. `claude-research.md` (version pins and platform facts)

## Amendments applied to spec.md (all committed)

| # | Change | Source |
|---|---|---|
| 1 | LocalStack image `3` → **`4.14`**; `ReturnValuesOnConditionCheckFailure` (the M3 claim's conflict path) no-ops on 3.x; 4.14 is the last token-free tag | research T4 |
| 2 | Node pin **≥ 24.12**, no `--experimental-strip-types` anywhere (default ≥ 22.18, stable 24.12) | research T1 |
| 3 | `partial-batch.test.ts` is a **unit test with a stubbed publisher** — LocalStack emulates neither per-entry PutEvents failures nor the 10-entry limit; chunking gets its own unit test | research T4 |
| 4 | `IdPrefix` gains `'hw'` | split 12 ask |
| 5 | §5.2 replay row: stored status may be `202` on hot-account routes | split 12 ask |
| 6 | `withTransaction` sets `wallet.correlation_id` / `request_id` / `principal_id` via `set_config(…, true)` after `BEGIN` — transaction-local, for 13's audit triggers | split 13 ask |
| 7 | LocalStack `SERVICES` gains `kms` | manifest §9.4 |

## Platform facts the plan must respect (research, not in spec.md)

- **tsconfig**: `module: nodenext`, `target: esnext`, `noEmit`, `strict`,
  `erasableSyntaxOnly`, `verbatimModuleSyntax` (type imports must be `import type`),
  `allowImportingTsExtensions` (manifest's choice; do not also set
  `rewriteRelativeImportExtensions`), `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`. Relative imports carry `.ts`. No tsconfig `paths` —
  workspace packages resolve via `exports` maps pointing at `.ts` sources (npm-workspace
  symlinks escape the node_modules stripping ban; never `--preserve-symlinks`).
- **Fastify v5** (`^5.10.0`, `fastify-plugin@^5`): body is parsed *and* schema-validated
  before `preHandler` — the M3 mount point is correct. `onSend` sees the serialized payload
  and runs on error paths too; guard the completion write with a per-request flag because an
  error thrown inside `onSend` can re-invoke it. `decorateRequest` may not use
  reference-type defaults — decorate `null`, assign per-request. Validation failures:
  `FST_ERR_VALIDATION`, `err.validation`, `err.validationContext`.
- **pg** (`^8.22.0`): `statement_timeout` / `idle_in_transaction_session_timeout` are Pool
  config options — no `connect`-event `SET`. OID-20 parser (assert safe integer, return
  `number`) registered **per-pool via `types`**, never globally. After a successful
  `ROLLBACK`, `release()`; if `ROLLBACK` itself throws, `release(err)` to destroy. Always
  `pool.on('error')`. Test-schema isolation via config-object
  `options: '-c search_path=…'`, not the URL form.
- **DynamoDB TTL under LocalStack** deletes on a 60-minute sweep at best — `ttl.test.ts`
  asserts the stored attribute value, never awaits deletion.
- **Version pins**: Node ≥ 24.12 · TS `^5.8` · fastify `^5.10.0` · pg `^8.22.0` · pino `^9`
  · AWS SDK v3 current `^3.6xx` · vitest `^3` · `postgres:16-alpine` ·
  `localstack/localstack:4.14`.

## Interview decisions

1. **Spec.md was corrected in place and committed** rather than deviating in the plan — it
   is the binding artifact and downstream splits copy its Compose file.
2. **Cross-split asks folded into 01 now** (amendments 4–6) so 12 and 13 never patch 01's
   packages and `withTransaction` is final before 02 builds on it.

## Resolved §11 questions

- **Token issuance**: stays open for 03's plan; either outcome changes nothing in 01.
  `signToken` ships for tests.
- **Read-only degradation switch**: 13 resolved it — a Fastify plugin in `services/api` plus
  a DB trigger, **not** a `withTransaction` parameter. 01 ships nothing for it.

## Out of scope reminders (spec §2)

No ledger tables, no `RiskGate`, no rail interfaces, no Redis/OpenSearch clients (URLs and
Compose services only), no saga, no audit store, no event-type vocabulary beyond the envelope.
