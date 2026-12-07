<!-- SPLIT_MANIFEST
01-foundation
02-ledger-core
03-identity-kyc
04-funding-sources
05-external-money-movement
06-risk-fraud
07-merchant-payments
08-requests-split-bill
09-read-side
10-disputes-support-ops
11-reconciliation
12-hot-accounts
13-observability-audit
14-card-issuing
15-card-settlement
16-card-chargebacks
END_MANIFEST -->

# Project Manifest — Digital Wallet (backend/API)

Source: [`requirements.md`](requirements.md) (transcribed from `index.html`) plus the
2026-07-27 brainstorm. **This manifest is binding.** It locks the stack and the cross-split
contracts; no split spec and no plan re-litigates §2 or §6.

Scope: backend and API only — the 12 v1 functional requirements plus the v2 card extensions: F13
(card issuing, split 14), F14 (card settlement, split 15) and F15 (issuer chargebacks, split 16).
No mobile or web client.

---

## 1. What is being built

A custodial fiat wallet — a double-entry ledger that never loses a cent, wrapped in transfers
that feel instant. Thirteen v1 splits plus v2 extensions (14, card issuing; 15, card settlement; 16, card chargebacks), one dependency
graph, one non-negotiable: **correctness on the ledger is never traded for anything.**

---

## 2. Locked stack

| Layer | Choice |
|---|---|
| Language | TypeScript, `strict`, ESM, **no build step** — Node strips types natively (`--experimental-strip-types`) |
| Compiler flags | `erasableSyntaxOnly`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `allowImportingTsExtensions` |
| Workspace | npm workspaces — `packages/*` (logic) and `services/*` (thin edges) |
| Ledger store | **Postgres 16** in Docker, as the Aurora PostgreSQL stand-in. Raw `pg`, plain SQL migrations under `infra/migrations/` |
| HTTP edge | **Fastify**, thin — no business logic at the edge |
| AWS | Real AWS SDK v3 against **LocalStack** (DynamoDB, SQS, SNS, EventBridge, S3) |
| Cache / locks | Redis |
| Search | OpenSearch |
| Tests | Vitest. Integration tests run against the live Compose stack, never mocks |
| Local/cloud switch | **`AWS_ENDPOINT_URL` and nothing else.** No `isLocal`, no `NODE_ENV` branching. Lint-enforced |

Ports, all bound to loopback and deliberately not the defaults, so a native Postgres or Redis
on this machine does not collide: **`55433`** Postgres · **`54567`** LocalStack · **`56380`**
Redis · **`59201`** OpenSearch.

### Deviations from `index.html`, recorded

| ID | Doc says | Build uses | Why |
|---|---|---|---|
| **D1** | NestJS | Fastify | `erasableSyntaxOnly` forbids decorators and parameter properties, which is most of what NestJS *is*. Adopting NestJS means reintroducing a build step and diverging from the portfolio's newest convention. The edge is thin either way. |
| **D2** | Prisma | Raw `pg` + SQL migrations | The ledger's whole mechanism is fixed-order `SELECT … FOR UPDATE` under `SERIALIZABLE` (M2). `index.html`'s own snippet already drops to `$queryRaw` for exactly that line. Raw SQL makes the load-bearing part legible instead of hiding it behind an escape hatch. |
| **D3** | AWS Step Functions for the saga | Code-level orchestrator, state in Postgres, steps driven by the outbox | The doc's actual lesson is **orchestration over choreography** — one place that answers *what state is this transfer in, right now*. That survives intact in code, and stays fully testable offline without a LocalStack ASL dependency that teaches console shape rather than saga shape. |
| **D4** | Aurora Global Database, Multi-AZ | Single Postgres container | Deployment topology, not application code (X7). |

D1–D3 are deviations of **implementation**, not of **design**. Every mechanism in
`requirements.md` §7 is built as specified.

---

## 3. Splits

Requirement assignments below are the first cut. **§9 carries the corrected ownership map**,
including four requirements that are legitimately shared between two splits and one that
moved out of scope. Where §3 and §9 differ, §9 wins.

| # | Split | Owns | Requirements |
|---|-------|------|--------------|
| 01 | `foundation` | Postgres schema + migration runner, `withTransaction`, **`Money`** (integer cents — never a float, one definition), config/env, AWS SDK v3 clients, auth + `Principal`, structured logging + correlation IDs, idempotency middleware + DynamoDB `IdempotencyKeys`, transactional outbox + publisher service. | N2, N7, M3 |
| 02 | `ledger-core` | Chart of accounts, immutable `ledger_entries`, balanced-legs and no-mutation DB constraints, `balance_cents` materialized in-transaction, `available`/`pending`, holds, **fixed-order `FOR UPDATE` under `SERIALIZABLE`**, monthly partitioning + `account_id` hash shard key, P2P transfer + balance + transfer-status endpoints. | F3, F6, N1, N6, M1, M2 |
| 03 | `identity-kyc` | Onboarding, CIP capture, KYC docs → S3, KYC status state machine, **the hard gate: no funds move until approved**, `KycProvider` + `SanctionsScreener` interfaces with Log + Simulated impls, OFAC screening on every counterparty. | F1, N9 |
| 04 | `funding-sources` | Bank and card linking, `BankRail`/`CardRail` interfaces with Log + **drivable Simulated** impls, settlement-file generation, token-reference-only storage, **a schema test asserting no column can hold a PAN**. | F2, M6 |
| 05 | `external-money-movement` | Top-up and cash-out as a saga: reserve hold → call rail → confirm or compensate. Saga state machine, state in Postgres, every step and every compensation idempotent. Signature-verified, provider-event-ID-idempotent webhooks. | F4, F5, M4 |
| 06 | `risk-fraud` | Sync rules engine, hard **50 ms** budget, in the write path. Async scorer off ledger events that can freeze an account or force step-up. Rules only — no model. | F11, M5 |
| 07 | `merchant-payments` | Merchant accounts + KYB, in-store QR, online checkout, payment intents, **three-leg entries for fees**, merchant payout batches, refunds. | F7, M2 |
| 08 | `requests-split-bill` | Money requests, bill splitting, request lifecycle (`pending → accepted / declined / expired`). | F8 |
| 09 | `read-side` | OpenSearch index fed from outbox events, paginated + filterable history, statement export to S3, notification fan-out. All three are event consumers producing user-facing output. | F9, F10, N4, N6 |
| 10 | `disputes-support-ops` | Dispute lifecycle, chargeback ingestion, account freeze, **reversals as reversing entries**, agent tooling, four-eyes on high-value reversals, audit trail. | F12, M9 |
| 11 | `reconciliation` | Nightly settlement-file ingest matched against `pending_settlement`, breaks → finance-ops queue, **re-runnable against the same file twice**, plus the nightly resum-vs-materialized drift alarm. | M7, N1 |
| 12 | `hot-accounts` | SQS FIFO per-account write serialization for known hot accounts. Transactional Redis balance-cache invalidation. | M8, N10 |
| 13 | `observability-audit` | Correlation-ID propagation across every hop, end-to-end saga tracing, immutable audit store independent of the ledger table, degradation ladder, alarms. Audits splits 01–12 against their claimed requirements. | N8, N5 |
| 14 | `card-issuing` *(v2)* | Debit cards (virtual and physical) on the wallet balance through an issuer processor: issuing and lifecycle, spending controls, **real-time authorization as 02's hold under the same sorted-lock `SERIALIZABLE` path**, increments, reversals, expiry, clearings that always post (shortfall to `suspense`), refunds, the `card_settlement` singleton. Added 2026-12-06 by promoting part of X3. | F13 |
| 15 | `card-settlement` *(v2)* | The network's daily issuer settlement report on **11's pipeline as a third rail** (`card_issuing`): exact match on the network's id against 14's posted movements, one settle posting per line (`card_settlement` paid down, `interchange_revenue` credited, the cash to `payout_clearing`), suspense and 11's breaks queue for every disagreement, and a sweep for movements the network never settles. **The cash posted equals the report's declared net.** Added 2026-12-07 by promoting part of X3. | F14 |
| 16 | `card-chargebacks` *(v2)* | The issuer's side of a card dispute: a **`cardholder` dispute** on 10's lifecycle, an agent's chargeback filed with the network through 14's processor under 10's **four-eyes rules copied into its own table**, linked refunds netted from the claim, the wallet credited at filing (receivable first), the merchant's **representment on 14's webhook** posted as 14 posts a clearing, and both movements settled on 15's report. Added 2026-12-07 by promoting part of X3. | F15 |

---

## 4. Dependency graph

```
01-foundation
  ├─▶ 02-ledger-core ─┬─▶ 08-requests-split-bill
  │                   ├─▶ 09-read-side
  │                   └─▶ 12-hot-accounts
  ├─▶ 03-identity-kyc ──▶ 04-funding-sources
  └─▶ 06-risk-fraud

02 + 04 + 06 ─▶ 05-external-money-movement ─▶ 07-merchant-payments
                                                    │
                             05 + 07 ───────────────┼─▶ 10-disputes-support-ops
                        04 + 05 + 07 ───────────────┴─▶ 11-reconciliation

01–12 ─▶ 13-observability-audit

01 + 02 + 03 + 04 + 06 + 10 + 13 ─▶ 14-card-issuing ─▶ 09 (events)   (v2)
                       02 + 11 + 14 ─▶ 15-card-settlement             (v2)
                       10 + 14 + 15 ─▶ 16-card-chargebacks ─▶ 09 (events)   (v2)
```

Dependency types, per split:

- **02, 03, 06 → 01**: schema (tables 01 defines) + patterns (`withTransaction`, `Money`, outbox, idempotency middleware, logging).
- **04 → 01, 03**: schema + **API** — 04's linking flow is gated on 03's KYC status.
- **05 → 02, 04, 06**: **API** — calls 02's hold primitives, 04's rail interfaces, 06's sync gate. This is the split with the most inbound contracts; settle all three before planning it.
- **07 → 02, 03, 05, 06**: API — 03 for merchant KYB, 05 for the payout rail, 02 for multi-leg posting, 06 for screening.
- **08, 09, 12 → 02**: 08 and 09 by **API + events**; 12 by **pattern** — it wraps 02's write path rather than extending it.
- **10 → 02, 05, 07**: API — chargebacks arrive through 05's card webhook, refunds reverse 07's payments, both post through 02.
- **11 → 02, 04, 05, 07**: API + **data** — consumes the settlement files 04's simulators generate against the `pending_settlement` entries 05 and 07 create.
- **13 → 01–12**: patterns. Cross-cutting; deliberately last so it audits what was actually built rather than speculating.
- **14 → 01, 02, 03, 04, 06, 10, 13** (v2): **API** — 02's holds and postings, 03's gate inside the deciding transaction, 06's gate with a new `action`; **pattern** — 04's webhook signature, `panGuard` and no-PAN walk, 10's freeze rule, 13's route classes, read-only row and coverage map. 09 consumes its events (schema: one `card_purchase` transaction type).
- **15 → 02, 11, 14** (v2): **API** — 11's ingest pipeline (file and run lifecycle, record dedupe, postings guard, breaks queue), 02's `postEntries` and chart of accounts; **schema** — 14's `card_transactions`, read by the network's own id.
- **16 → 10, 14, 15** (v2): **API** — 10's `transitionDispute`, `writeAudit` and dispute lock (`@app/cards` → `@app/support-ops`, never the reverse), 14's processor port, webhook and movement postings; **schema** — 15's issuer report gains the representment line and two trailer totals, and 10's `disputes` gains the `cardholder` source. 09 consumes its events (schema: the `card_chargeback` and `card_representment` transaction types).

**06's contract must be settled before 02 is planned.** 02's write path calls a risk gate; it
ships against an inline allow-all `RiskGate` that 06 replaces. Defining the interface in 02
and implementing it in 06 keeps 02 buildable without a stub service.

---

## 5. Execution order and parallel groups

1. **`01-foundation`** — first. Everything depends on it.
2. **Parallel group A:** `02-ledger-core`, `03-identity-kyc`, `06-risk-fraud`. None depend on
   each other, only on 01. Plan and build concurrently.
3. **Parallel group B**, once 02 lands: `08-requests-split-bill`, `09-read-side`,
   `12-hot-accounts`. All three need only 02. 12 can be built against a synthetic hot account
   before 07 exists.
4. **`04-funding-sources`** — needs 03's KYC gate.
5. **`05-external-money-movement`** — needs 02's holds, 04's rails, 06's gate contract.
6. **`07-merchant-payments`** — needs 05's payout path.
7. **Parallel:** `10-disputes-support-ops`, `11-reconciliation` — both need 05 and 07.
8. **`13-observability-audit`** — last.
9. **`14-card-issuing`** (v2) — after 13, so the audit it extends (coverage map, route classes,
   by-construction allow-list) already exists to hold it to account.
10. **`15-card-settlement`** (v2) — after 14 (it settles 14's movements) and on 11's pipeline.
11. **`16-card-chargebacks`** (v2) — after 15: it extends 15's report with the representment line
    and its trailer, posts through 14's movements, and runs on 10's dispute lifecycle.

Group A is the critical path and 02 is the largest split in the project. If anything gets cut
for time, it is never 02 and never 11 — those two are the pair that proves N1.

---

## 6. Non-negotiables

These bind every split. A plan that violates one is wrong, not creative.

1. **Money is integer cents.** One `Money` type in `@app/core`; never a second, never a float.
2. **Ledger entries are immutable.** No `UPDATE`, no `DELETE`, enforced by a DB rule — not by
   convention, not by code review. Corrections are reversing entries (M9).
3. **The legs of any `ref_id` sum to zero**, enforced by the database.
4. **Account rows are locked in sorted ID order, always.** Any concurrency claim needs a
   genuinely concurrent test — `Promise.all`, not sequential calls in a suggestive order.
5. **The balance cache is written inside the same transaction as the entries.** Never after.
6. **Publish events only via `enqueueEvent(tx, …)` inside `withTransaction`.** Consumers
   dedupe on `event_id`; delivery is at-least-once.
7. **Every money-moving POST is idempotent**, using the `processing`-state protocol (M3).
   Writing the key after the ledger work instead of before is the bug this protocol exists to
   prevent.
8. **No PAN anywhere**, at schema level, verified by a test (M6).
9. **Local vs. cloud is `AWS_ENDPOINT_URL`.** Nothing else. Lint-enforced.
10. **TDD.** Write the failing test, watch it fail, then implement. Integration tests run
    against the real Compose stack — testing a `SERIALIZABLE` deadlock against a mocked
    database tests the mock.

---

## 7. Not a split

- **Multi-region DR** (X7) — Aurora Global Database, S3 cross-region replication, standby
  promotion, RPO/RTO targets. Deployment topology, not application code. Revisit as IaC later.
- **ML fraud scoring** (X6) — `index.html` itself defers it. 06 ships rules; the async scorer's
  interface leaves room for a model without pretending to have one.
- **Cross-border/FX, lending/BNPL** (X2, X4) — explicitly out of scope. **Card issuing** moved
  in as F13 (split 14, v2) for debit cards on the wallet balance, and their **network settlement
  and interchange** as F14 (split 15, v2), and **issuer-filed chargebacks** as F15 (split 16, v2);
  the rest of X3 (wallet tokens, 3-D Secure, ATM cash, pre-arbitration and arbitration, network
  fees) stays out.
- **Mobile / web client** (X8) — QR is a payload contract; there is no scanner here.
- **A PCI cardholder data environment** — by construction there is nothing to build. That is
  the point of M6.
- **Cost model** (X9) — absent from the design doc; not invented.

---

## 8. `/deep-plan` invocations, in order

```
/deep-plan @01-foundation/spec.md

/deep-plan @02-ledger-core/spec.md            # group A — concurrent
/deep-plan @03-identity-kyc/spec.md
/deep-plan @06-risk-fraud/spec.md

/deep-plan @08-requests-split-bill/spec.md    # group B — concurrent, after 02
/deep-plan @09-read-side/spec.md
/deep-plan @12-hot-accounts/spec.md

/deep-plan @04-funding-sources/spec.md
/deep-plan @05-external-money-movement/spec.md
/deep-plan @07-merchant-payments/spec.md

/deep-plan @10-disputes-support-ops/spec.md   # concurrent
/deep-plan @11-reconciliation/spec.md

/deep-plan @13-observability-audit/spec.md

/deep-plan @14-card-issuing/spec.md           # v2
/deep-plan @15-card-settlement/spec.md        # v2
/deep-plan @16-card-chargebacks/spec.md       # v2
```

---

## 9. Cross-split resolutions

The thirteen specs were written in parallel against §2–§7. Where two of them resolved the
same ambiguity differently, or a spec discovered an obligation nobody owned, the resolution
is recorded here. **This section is binding and outranks any individual spec.** A plan that
finds its spec contradicting §9 follows §9 and notes the delta.

### 9.1 Ledger and posting

| | Conflict | Resolution |
|---|---|---|
| **R1** | Splits 02, 05 and 11 each hit the `ledger_entries.state` question and answered it three different ways: append mirror legs (02), a forward-only `state`-only `UPDATE` allowlisted by the immutability trigger (05), reverse-and-re-post (11). | **02's answer binds. Entries are `INSERT`-immutable in every column, including `state`.** Settlement appends the mirror legs that close the pending pair and re-posts them settled, under one `ref_id`. 05's allowlisted `UPDATE` is withdrawn — non-negotiable #2 says *no `UPDATE`*, and an exception carved for one column is how that rule dies. **02 owns a shared `settleRef(tx, refId)` helper** so 05 and 11 perform one operation, not two lookalikes. |
| **R2** | 07 cannot express a three-leg fee posting through `settleHold(tx, holdId, { counterpartyAccountId })`, which takes exactly one counterparty. | 07's workaround stands: **captures use `releaseHold` + `postEntries` in one transaction.** The payer row is held `FOR UPDATE` under `SERIALIZABLE` for the whole transaction, so this is not a weaker path. `settleHold` keeps its signature; 07 simply does not call it. |
| **R3** | 07 requires `merchant_payout` to go negative so a refund-after-payout posts; 10 forbids it and routes the shortfall to `suspense`. | **10 wins.** `postEntries`' overdraft check is kind-aware: `user_wallet` and `merchant_payout` may never go negative; `funding_clearing`, `payout_clearing`, `fee_revenue` and `suspense` may. A negative merchant balance is a receivable, and `suspense` is precisely where an unresolved receivable belongs — that is what the account is for. 07's refund-after-payout routes there. |
| **R4** | 05 and 10 both claim to ship the `reverses_ref_id` column. | **02 ships it** in the base `ledger_entries` DDL. It is a ledger column and 02 owns the ledger. |
| **R5** | 11 needs a rail reference on ledger entries to match settlement records, which 02's schema does not carry. | Accepted. **05 and 07 must call `recordExpectation(tx, …)` inside the same transaction as their `postEntries`**, and `attachRailReference(tx, …)` when the rail returns one. Without these, 11's matcher degrades to its weakest pass on every record. This is a new obligation on two splits planned before 11 — it is listed here so their plans pick it up. |

### 9.2 Ownership that was unclaimed or double-claimed

| | Question | Resolution |
|---|---|---|
| **R6** | The freeze primitive: 06 and 10 both claim it, with different tables, different function names, and contradictory positions on whether `accounts.status` carries a risk freeze. Both assert "exactly one freeze mechanism" in their definition of done. | **06 owns the primitive** — it builds in group A, long before 10. Freeze state lives in `account_freezes`, owned by `@app/risk`; `accounts.status` does not carry it. Enforcement is **two-point**: the risk gate rejects fast with a good error, and a `BEFORE INSERT` trigger on `ledger_entries` makes it unbypassable, reusing 10's `reverses_ref_id IS NULL` carve-out so platform corrections always post. **10 owns the agent surface** — four-eyes, case linkage, the lift workflow — on top of 06's primitive. Both DoD claims are now satisfiable. |
| **R7** | `users(id, handle, phone_e164)` is needed by 02 for handle/phone resolution and claimed by nobody. | **01 owns it.** It already owns auth and `Principal`. 03 keys its KYC tables to `users.id`; 02 reads through its `WalletDirectory` port and never selects from 03's tables. |
| **R8** | Access-token issuance is unowned — `sessions` appears in DynamoDB with no split owning a login endpoint. | **01 owns it**, minimally: issue and verify. Not an identity provider. |
| **R9** | `Clock` is claimed by 01, 03 and 04, but all four rail/provider simulators plus 11's batch windows need one. | **01 owns `@app/clock`** (`Clock`, `SystemClock`, `TestClock`). Everyone imports it. |
| **R10** | The Redis client factory: 12 owns the balance cache, but 06 builds nine rules on Redis in group A, well before 12 exists. | **`redis()` joins the other client factories in `@app/config` (01).** 12 owns only the balance-cache keys and their invalidation protocol. |
| **R11** | The Postgres role inventory is referenced by 09's and 13's grant tests but created by nobody. | **01 owns the roles and grants** (`app_rw`, `read_side_ro`, `notifier_rw`, `wallet_audit_reader`, `wallet_ops`, `wallet_recon`). 13 verifies them. |
| **R12** | Scope vocabulary drifted — 06 and 10 use scopes outside 01's fixed set. | **01 owns the scope registry.** A split adding a scope adds it there; 13's coverage check fails on a scope used but unregistered. |
| **R13** | N3 (money-movement latency) is cited as a budget by five splits and asserted by none. | **02 owns N3**, with 06's 50 ms gate budget nested inside it. 02 ships the latency test. |
| **R14** | N4 is claimed by 09 with no discharging test — only the 5 s lag test, which measures something else. | 09 adds the p50 < 50 ms / p99 < 150 ms latency test. The lag test stays; it discharges N6, not N4. |
| **R15** | "Ongoing AML monitoring with a SAR filing workflow" (requirements §9) is declined by both 03 and 06. | **Moved out of scope as X10.** 03 builds the evidence substrate; the workflow is deferred. Pretending to build a SAR filing workflow would be worse than not having one. |

### 9.3 Shared requirements

Four requirements are genuinely owned by two splits with distinct, non-overlapping roles.
This is legitimate, but declaring it costs more than owning outright: a shared requirement
needs **two claims with distinct stated roles and a passing test behind each**, or 13's
coverage check fails it exactly as it fails an unclaimed one.

| Requirement | Split A | Split B |
|---|---|---|
| **N1** — zero lost or duplicated funds | 02: the structural guarantee | 11: verification against the outside world |
| **N6** — consistency | 02: strong, on the ledger | 09: eventual, on the read side |
| **M2** — double-entry | 02: the zero-sum invariant | 07: the three-leg fee construction |
| **N9** — compliance | 03: KYC / AML / sanctions | 04: PCI-DSS SAQ-A |

### 9.4 Contracts added since §2

- **Event envelope.** `enqueueEvent` carries `event_seq` (monotonic, used as the read-side's
  external version) and `occurred_at` **stamped at ledger commit, not at publish**. 09 cannot
  project an ordered history without both, and using publish time would bake a lag incident
  permanently into history ordering.
- **Every consumed event type must have an emitter.** 06 and 09 between them subscribe to
  seven types no split emits. 13's coverage check extends to events, not just requirements.
- **LocalStack services** add `kms` (03's envelope encryption) to the list in §2.
- **Idempotency `pk` is `{userId}#{clientKey}`**, not the bare key — see requirements §6.2.
- **`GET /v1/topups/:id` and `GET /v1/withdrawals/:id`** join the API surface; F4 and F5
  resolve asynchronously by construction and had no poll endpoint.
- **`POST /v1/transfers` and `POST /v1/payments` may return `202`** when a participant
  account is hot (M8). The one deliberate exception to N3's synchronous budget.

### 9.5 Deliberate simplifications worth knowing before planning

Each is a spec author's judgement call, recorded so a plan does not silently reverse it.

- **07 pays merchants out with no aging and no rolling reserve.** This makes
  refund-after-payout a common case rather than an exotic one, which is why it gets a tested
  section rather than a footnote. Upgrade trigger: real chargeback volume.
- **06's risk gate fails open** on budget exhaustion — but narrowly: zero-I/O rules and the
  freeze check still run against a Postgres fallback. Failing closed would turn a Redis blip
  into a total money-movement outage, inverting the degradation ladder.
- **09's history endpoint returns `503` on an OpenSearch outage and does not fall back to
  Postgres.** Pushing 600 QPS of filtered queries onto a 14.6B-row table would degrade the
  write path — the ladder says reads degrade first, not last.
- **11 routes network fees we pay through `suspense` + write-off** rather than adding a
  seventh account kind. Upgrade trigger: a real expense-reporting requirement.
- **05 auto-abandons an indeterminate top-up at 15 minutes but escalates an indeterminate
  cash-out to a human at 24 hours**, holding the reservation. The asymmetry is real:
  releasing a clearing-account hold lets nobody spend anything, while releasing a wallet hold
  against an ACH the bank already accepted is unrecoverable. The 15-minute figure is an
  intuition, to be replaced by 11's observed p99.
