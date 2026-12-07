# Requirements — Digital Wallet

Transcribed from [`index.html`](index.html) (v1.0, 2026-07-12) into a plannable form, plus
the decisions taken during the 2026-07-27 brainstorm. This document is the source of truth
for every split spec. **A spec author should not need to reopen `index.html`.**

Requirement IDs (`F*`, `N*`, `M*`, `X*`) are stable. Split specs cite them; plans cite the
specs. Where this document contradicts `index.html`, this document wins — §12 lists every
such case and why.

---

## 1. What the system is

A **custodial fiat wallet** — the Venmo / Cash App / Paytm shape, not a crypto or
self-custody one. Single currency (USD) for v1.

The system answers one question, continuously and provably: **whose money is this, right
now?** A double-entry ledger is the answer, and every other component exists only to get a
request to that ledger correctly, exactly once, and to tell the user what happened.

The ledger is not a feature. It is the thing being protected.

**Scope of this build:** backend and API only. No mobile or web client. QR codes are a
payload contract, not a scanner.

---

## 2. Functional requirements

| ID | Requirement | Split |
|----|-------------|-------|
| **F1** | Onboard a user with identity verification (KYC) before any funds can move. | 03 |
| **F2** | Link external funding sources: a bank account (ACH pull/push) and a debit or credit card. | 04 |
| **F3** | Hold a custodial fiat balance per user, readable in real time. | 02 |
| **F4** | Add money (top-up) from a linked funding source into the wallet. | 05 |
| **F5** | Cash out (withdraw) from the wallet to a linked bank account. | 05 |
| **F6** | Peer-to-peer transfers between wallet users, by handle, phone number, or QR code. | 02 |
| **F7** | Merchant payments — in-store QR **and** online checkout — with settlement into the merchant's own payout. | 07 |
| **F8** | Split a bill or request money from another user. | 08 |
| **F9** | Full, searchable transaction history with exportable statements. | 09 |
| **F10** | Real-time notifications for every balance-changing event. | 09 |
| **F11** | Fraud and risk screening on every money-moving action. | 06 |
| **F12** | Support tooling to dispute a transaction, freeze an account, or reverse/refund a payment. | 10 |
| **F13** | *(v2, promoted from X3 on 2026-12-06.)* Spend the wallet balance with a platform-issued debit card, virtual or physical: real-time authorization against the balance, spending controls, card freeze and cancel, and every clearing and refund the network sends posted to the ledger. | 14 |
| **F14** | *(v2, promoted from X3 on 2026-12-07.)* Settle card spend with the card network: ingest its daily settlement report, match every line to the posted card movement, pay the network exactly what it cleared, recognize the interchange the platform earns as issuer, and send every disagreement to finance-ops. | 15 |
| **F15** | *(v2, promoted from X3 on 2026-12-07.)* Let a cardholder dispute a card purchase and have the platform, as issuer, file the chargeback with the network: four-eyes approval above a threshold, linked refunds netted from the claim, the wallet credited at filing, the merchant's representment posted and resolved by amount, and both movements settled through F14's report. | 16 |

---

## 3. Non-functional requirements

| ID | Property | Target | Why it is written this way |
|----|----------|--------|----------------------------|
| **N1** | Ledger correctness | **Zero lost or duplicated funds** | Not five nines — zero. Drift is an incident, not a metric. Any test that tolerates a cent of drift is testing the wrong thing. |
| **N2** | Transaction durability | **No acknowledged write ever lost** | A client that received `200` must be able to rely on the money having moved, across a crash mid-request. |
| **N3** | Latency — money movement | **p50 < 200 ms · p99 < 800 ms** | Budget includes a real ACID transaction plus a synchronous fraud check. |
| **N4** | Latency — balance & history reads | **p50 < 50 ms · p99 < 150 ms** | The read path is the home screen. |
| **N5** | Availability | **99.95% API · 99.99% ledger writes** | Blocked reads are an inconvenience; corrupted writes are a solvency question. |
| **N6** | Consistency | **Strong on the ledger, eventual elsewhere** | Ledger and balance need ACID. The history search index may lag by seconds; the contract in §5.4 states by how much. |
| **N7** | Idempotency | **Every money-moving request safely retryable** | Mobile networks drop mid-request. The only safe recovery is replaying the exact same request. |
| **N8** | Auditability | **Every balance change → one immutable entry** | Regulators, finance's books, dispute investigation. |
| **N9** | Compliance | **KYC/AML enforced; PCI-DSS scope minimized to SAQ-A** | This is a regulated money-transmission function. |
| **N10** | Scalability | **API tier scales linearly; ledger scales by shard** | Payday and holiday spikes run 5–10× average. |

---

## 4. Capacity and scale targets

### 4.1 Assumptions

- **60M registered users · 12M MAU · 4M DAU.**
- Average DAU: **3 read actions/day** (balance, history) and **1 money-moving action/day**
  (P2P, merchant payment, top-up, or cash-out combined).
- **Peak-to-average 4×** from lunchtime and evening concentration. Paydays (1st, 15th) and
  holidays add a further **2×** for short windows.
- Every money movement produces **≥ 2 ledger entries** (one debit leg, one credit leg) plus
  **1 transaction header row**. Fee-bearing merchant payments produce **3 legs** — see M2.
- **5-year hot/warm retention** before cold-archiving to S3.

### 4.2 Derived targets

| Quantity | Calculation | Result |
|---|---|---|
| Daily reads | 4M × 3 | **12M/day** |
| Read QPS — average | 12M / 86,400 | **~140 QPS** |
| Read QPS — peak | 140 × 4 | **~600 QPS** |
| Daily money movements | 4M × 1 | **4M/day** |
| Write TPS — average | 4M / 86,400 | **~46 TPS** |
| Write TPS — steady peak | 46 × 4 | **~185 TPS** |
| Write TPS — payday/holiday | 185 × 2, rounded | **400 sustained · 800 burst** |
| Transactions over 5 years | 4M × 365 × 5 | **~7.3B** |
| Ledger entries | 7.3B × 2 legs | **~14.6B rows** |
| Bytes per entry | ids + amount + currency + account ref + timestamp + index overhead | **~220 B** |
| Raw ledger size | 14.6B × 220 B | **~3.2 TB** |
| Hot footprint | raw × ~2.5 (indexes + Multi-AZ) | **~8 TB** |
| KYC document storage | 60M × 2 docs × ~1.5 MB | **~180 TB (S3, tiered)** |
| Idempotency keys live | ~2 days of transactions at 48h TTL | **~8M items · ~2.4 GB** |
| Throughput per task | 1 vCPU / 2 GB, DB-transaction-bound | **~900 req/s** |
| Fleet at burst | 800 / 900, floored to N+2 across 3 AZs | **~18 tasks** |

**The design target is 400 TPS sustained with headroom to absorb 800 TPS bursts without
ever relaxing the locking that keeps two concurrent debits from double-spending a balance.**
Correctness is never traded for throughput. If the two conflict, throughput loses.

**The write path's real constraint is DB connection-pool headroom and row-lock contention,
not vCPUs.** Autoscale on request count and connection saturation together, never CPU alone.

### 4.3 Storage layout, decided up front

Partition the ledger table **by month**; shard by **`account_id` hash from day one**.
Retrofitting a shard key onto a 14.6-billion-row table is a far worse day than designing
for it. v1 runs a single writer — the shard key exists so that crossing a writer's TPS
ceiling is a resharding exercise, not a rewrite. Cold-archive settled, reconciled months to
S3 as Parquet.

---

## 5. API surface

### 5.1 Money movement

| Method & path | Purpose | Requirement |
|---|---|---|
| `POST /v1/topups` | Pull funds from a linked funding source into the wallet. | F4 |
| `POST /v1/withdrawals` | Push funds from the wallet to a linked bank account. | F5 |
| `POST /v1/transfers` | Peer-to-peer, wallet-to-wallet. | F6 |
| `POST /v1/payments` | Merchant payment — in-store QR or online checkout. | F7 |
| `GET /v1/transfers/:id` | Poll status for a transfer that settled asynchronously. | F6 |
| `GET /v1/topups/:id` | Poll status for a top-up saga. | F4 |
| `GET /v1/withdrawals/:id` | Poll status for a cash-out saga. | F5 |
| `GET /v1/wallets/me` | Current balance — **available and pending, separately**. | F3 |
| `GET /v1/wallets/me/transactions` | Paginated, filterable transaction history. | F9 |

`POST /v1/transfers` and `POST /v1/payments` return **`202` instead of `201` when any
participant account is designated hot** (M8) — the write is queued and its outcome is read
back from the poll endpoint. This is the one place N3's synchronous latency budget is
deliberately not met; see split 12.

**Every POST that moves money requires a client-generated `Idempotency-Key` header.** The
client mints the key **once, when the user taps Pay**, and reuses it across every retry of
that action. A client that mints a new key per HTTP attempt disables the safety net
entirely; the API cannot detect this, which is why it is stated here as a contract.

Representative payload — `POST /v1/transfers`, `Idempotency-Key: 3f29b6b2-…`:

```json
{ "fromWalletId": "wal_8f2k4x", "toHandle": "@jane", "amountCents": 2500,
  "currency": "USD", "note": "dinner split" }
```

```json
{ "transferId": "txn_9c1a7d3e", "status": "completed", "amountCents": 2500,
  "currency": "USD", "newAvailableBalanceCents": 14213,
  "createdAt": "2026-07-12T18:42:03Z" }
```

ID conventions: `wal_*` wallet, `txn_*` transaction, `acc_*` ledger account, `fs_*` funding
source, `mer_*` merchant, `dsp_*` dispute. Amounts are **integer cents**, always.

### 5.2 Funding sources and webhooks

| Method & path | Purpose | Requirement |
|---|---|---|
| `POST /v1/funding-sources` | Link a bank account (via aggregator) or card (via tokenizing processor). | F2 |
| `GET /v1/funding-sources` | List linked sources — **token references and last4 only**. | F2 |
| `POST /webhooks/ach-settlement` | Bank partner: a pulled/pushed ACH transfer cleared, failed, or was returned. | F4, F5 |
| `POST /webhooks/card-network` | Card processor: authorization, settlement, or chargeback. | F4, F12 |
| `POST /webhooks/card-issuing` | Issuer processor (v2): authorization decisions, reversals, clearings, refunds and representments for cards **we issued** — its own secret. | F13, F15 |

Webhook handlers are **idempotent on the provider's own event ID** and **verify a signature
header before touching the ledger**. An unauthenticated endpoint that can trigger a ledger
write is not a webhook; it is an open door.

### 5.3 Remaining surfaces

Defined in full by their owning splits, listed here so the whole API is visible in one
place: onboarding and KYC (03), money requests and bill splits (08), statement export (09),
merchant onboarding, checkout sessions and payouts (07), disputes, freezes, reversals and
support-agent actions (10), reconciliation break queue (11), issuer chargebacks (16).

### 5.4 Read-path consistency contract

`GET /v1/wallets/me` reads the authoritative balance and is **strongly consistent** — it
never serves a stale balance after a confirmed transfer (M8). `GET /v1/wallets/me/transactions`
is served from a search index and is **eventually consistent, target < 5 s lag**. A client
that just completed a transfer and immediately lists history may not see it; the completed
transfer's own response body is authoritative for that transaction.

---

## 6. Domain model

`index.html` has no schema section. This is the model the splits build to.

### 6.1 Ledger (Postgres — the Aurora stand-in)

**`accounts`** — every account in the chart of accounts, not just user wallets.
`id` (`acc_*`) · `kind` · `owner_id` · `currency` · `balance_cents` · `pending_cents` ·
`status` · `created_at`. Sharded by `id` hash; row-locked in sorted order on every write.

Account kinds, all of which exist from split 02:

| Kind | Purpose |
|---|---|
| `user_wallet` | A user's spendable custodial balance. |
| `funding_clearing` | Internal. The counterparty leg for a top-up before the rail settles. |
| `payout_clearing` | Internal. The counterparty leg for a cash-out or merchant payout in flight. |
| `merchant_payout` | A merchant's accrued balance awaiting payout. |
| `fee_revenue` | Internal. Where merchant fees land. |
| `suspense` | Internal. Unmatched reconciliation breaks park here until a human resolves them. |

**`ledger_entries`** — immutable, append-only.
`id` · `account_id` · `ref_id` · `reverses_ref_id` · `direction` (`debit` | `credit`) ·
`amount_cents` · `currency` · `state` (`pending_settlement` | `settled` | `released`) ·
`created_at`. Partitioned by month. `ref_id` groups all legs of one causal event;
`reverses_ref_id` links a reversing set to what it reverses (M9).

**`state` is assigned at `INSERT` and never updated** — like every other column on this
table. A settlement does not flip a row's state; it **appends** the mirror legs that close
out the pending pair and re-posts them settled, under one `ref_id`. See manifest §9 R1: this
is the resolution of an ambiguity three splits hit independently, and it binds all of them.

**`transactions`** — the header row, one per causal event.
`id` (`txn_*`) · `type` · `status` · `initiator_id` · `amount_cents` · `currency` ·
`ref_id` · `note` · `created_at` · `updated_at`.

**`holds`** — a reservation against a wallet, created and released inside the ledger.
`id` · `account_id` · `amount_cents` · `state` · `expires_at` · `saga_id`.

### 6.2 Everything else

| Store | Holds |
|---|---|
| Postgres | Ledger, accounts, transactions, holds, saga state, KYC status, funding-source references, merchants, disputes, reconciliation breaks, audit records |
| DynamoDB | Idempotency keys, sessions, device tokens |
| Redis | Hot balance cache, distributed locks, rate limits |
| OpenSearch | Transaction history search index |
| S3 | KYC documents, statements, settlement files, cold ledger archive (Parquet) |
| SQS / SNS / EventBridge | Domain events — `transfer.completed`, `kyc.approved`, `hold.released`, … |

**`IdempotencyKeys` (DynamoDB).** `pk` = **`{userId}#{clientKey}`** · `bodyHash` =
`sha256(canonicalJson(body))` · `status` (`processing` → final) · `response` (serialized
original result) · `ttl` = **now + 48h**.

The `pk` is scoped to the user, not the bare client key. An unscoped key lets one user's
`Idempotency-Key` collide with another's and replay a stored response body across accounts —
a cross-account data leak, not merely a duplicate charge.

**Funding sources store a token reference, brand, and last4. Nothing else.** There is no
column anywhere in this system that can hold a PAN, and split 04 ships a schema test that
asserts it.

---

## 7. Core mechanisms

These are the nine deep dives, restated as binding requirements. They are the reason this
study exists; a split that implements its endpoints but not its mechanism has not shipped.

### M1 — Ledger store choice

| Store | Multi-row ACID | SQL/reporting fit | Verdict |
|---|---|---|---|
| DynamoDB | Transactions API, 100-item cap | No joins, no ad-hoc finance queries | Good for idempotency, not the ledger |
| MongoDB | Multi-document since 4.0 | Weaker default consistency posture | No |
| MySQL (RDS) | Full ACID | Good | Acceptable — Aurora strictly better |
| **Aurora PostgreSQL** | **Full ACID, serializable isolation** | **Mature, 6-way storage replication, fast failover** | **Chosen** |

The ledger workload is a small number of rows read and written per transaction, under heavy
concurrency, with a zero-tolerance correctness bar — exactly the shape relational ACID was
built for, and exactly the shape that punishes a store offering only per-item consistency.

Locally this is **Postgres 16 in Docker**. Aurora-specific features (Global Database, reader
endpoints) are deployment concerns, not application code.

### M2 — Double-entry ledger and consistency

Every balance-changing action is recorded as **balanced debit and credit legs across
accounts — never a bare increment of one number**. A P2P transfer debits the sender and
credits the recipient. A top-up debits `funding_clearing` and credits the user's wallet. A
merchant payment with a fee is three legs: debit the payer, credit `merchant_payout`, credit
`fee_revenue`.

Two invariants follow, and both are enforced by the database rather than by convention:

1. **The legs of any `ref_id` sum to zero.** Therefore the sum of every entry in the entire
   ledger is always exactly zero, which makes the books self-checking.
2. **Entries are immutable.** No `UPDATE`, no `DELETE`, ever. A correction is a new
   reversing entry (M9). Enforced with a rule or trigger, so a future careless migration
   cannot quietly relax it.

`accounts.balance_cents` is a **materialized cache** of the sum of that account's entries,
updated **inside the same transaction** as the entries themselves. Reads become one row with
no aggregation while entries remain the source of truth. A nightly job resums entries per
account and alarms on any drift (split 11). That alarm firing has always meant a bug, never
a rounding quirk.

The write, precisely:

```
BEGIN ISOLATION LEVEL SERIALIZABLE
  SELECT id, balance_cents FROM accounts
    WHERE id = ANY($accountIds) ORDER BY id FOR UPDATE   -- sorted order, always
  assert available >= amount, else InsufficientFunds     -- inside the transaction
  INSERT INTO ledger_entries (…legs…)                    -- balanced, ref_id-grouped
  UPDATE accounts SET balance_cents = balance_cents ± amount
  enqueueEvent(tx, …)                                    -- outbox, same transaction
COMMIT
```

**Lock the account rows in sorted ID order, always.** Two transfers moving money in opposite
directions between the same pair will deadlock otherwise. This is the single most important
line in the system and it must have a genuinely concurrent test — `Promise.all`, not
sequential calls in a suggestive order.

### M3 — Idempotency under concurrency

The easy case is a retry arriving after the first attempt finished. The subtle one is **a
retry arriving while the first attempt is still inside its database transaction.**

The mechanism: write the idempotency key with `status: processing` **before** starting
ledger work, conditional on the key not already existing; overwrite it with the final
response **only after commit**. A concurrent retry then sees `processing` and returns `409`
rather than racing the original into the ledger.

| Condition | Response |
|---|---|
| Header missing | `400 idempotency_key_required` |
| Key exists, `bodyHash` differs | `422 idempotency_key_reused_with_different_body` |
| Key exists, `status = processing` | `409 request_still_processing` |
| Key exists, complete | `200` replaying the stored response |

A key reused with a **different body** is a client bug and is rejected. The system does not
guess which payload the caller meant.

### M4 — Money movement across a system you do not control

A P2P transfer is one local ACID transaction. A cash-out to a bank or a top-up from a card
is not, because it spans an external network that will never participate in your database
transaction. **Two-phase commit across an organizational boundary is not on offer**, so the
flow is a **saga** of local, reversible steps:

1. **Reserve.** Debit the wallet into a `pending` hold, in one local ACID transaction. The
   money is now provably not spendable twice.
2. **Call the external rail.** Initiate the ACH pull/push or card authorization. This step
   can time out, retry, or fail independently of everything else.
3. **Confirm or compensate.** On success, move the hold to `settled`. On failure — or on a
   timeout that never resolves — run the compensating transaction: release the hold and
   credit the wallet back.

**Orchestration, not choreography.** A regulated money-movement flow needs exactly one place
that can answer *what state is this transfer in, right now, and what compensating action
fires if it fails here*. That question gets much harder once the logic is smeared across N
event-reacting services. The orchestrator is a code-level state machine with its state
persisted in Postgres and its steps driven by the outbox — see X2 for why not Step Functions.

Every step is idempotent and every compensation is idempotent, because both will be retried.

### M5 — Fraud and risk, at two speeds

A thin **synchronous rules engine** sits in the request path under a hard **50 ms** budget —
velocity (too many transfers in N minutes), amount thresholds, device and IP reputation —
and hard-blocks the obvious cases.

A separate **asynchronous scorer** runs after the transaction is tentatively accepted and can
**freeze the account or force step-up authentication on the next action**.

The trade is deliberate: blocking everything on a slow model wrecks N3; scoring purely after
the fact accepts a small, bounded fraud window in exchange for never making an honest user
wait on an inference. v1 is rules only — the ML model is deferred until there is labeled data
to train on.

### M6 — PCI-DSS scope, minimized on purpose

Raw card numbers never reach this system's database, or even its own application code. Card
entry during funding-source linking flows **straight from the client to a PCI Level-1
tokenizing processor**; the processor returns an opaque token, and only that token plus brand
and last4 are stored.

This collapses PCI-DSS scope from *the entire platform* to *the client-side card-entry
component and the network path to the processor* — SAQ-A territory. It is the single
highest-leverage compliance decision in the design, and it is cheaper the earlier it is made,
which is why it is a schema-level constraint in split 04 and not a policy document.

### M7 — Reconciliation with the outside world

The internal ledger and the actual funds at the bank or card network drift constantly:
pending ACH not yet cleared, chargebacks landing days later, network fees posting on their
own schedule. A nightly batch job pulls each rail's settlement file — a NACHA return file, a
card network settlement report — and reconciles it against the ledger's `pending_settlement`
entries, auto-resolving matches and routing breaks to a **finance-ops review queue**.

**The job is fully idempotent and safe to re-run against the same day's file twice.** A
reconciliation job that is not re-runnable turns an ordinary retry into a second guess at
real money.

This is also why the user-visible balance is two numbers, `available` and `pending`.

### M8 — Hot accounts

A payroll disbursement account or a suddenly-viral merchant can take thousands of credits in
minutes, all contending for a row lock on **one** account. This is the contention pattern
sharding-by-hash does not fix, because it is a single key taking disproportionate traffic,
not an uneven distribution.

The mitigation lives above the database: known hot accounts have their writes **serialized
through an SQS FIFO queue with a single consumer per account**, turning lock contention into
queue depth — a metric that is boring to page on, instead of a deadlock that is not.

Relatedly, the Redis hot-balance cache is **invalidated transactionally on every ledger
write**, so it can never serve a stale balance after a confirmed transfer.

### M9 — Corrections, reversals, and disputes

Nothing is ever deleted or edited to fix a mistake. A refund, a reversal, a chargeback, and a
reconciliation correction are all the same shape: **a new, balanced set of entries that
reverses the original, carrying a reference to what it reverses.** History stays intact
because an auditor asking "what did you think was true on the 14th, and when did you learn
otherwise" must get a real answer.

High-value reversals require **two distinct support agents** (four-eyes). Every support action
writes an audit record — who, what, before, after, when — to an immutable store **independent
of the ledger table itself**, so that compromising one does not quietly rewrite the other.

---

## 8. External rails

Four subsystems live outside the boundary. Each gets an interface, a trivial `Log`
implementation, and a **drivable `Simulated` implementation** that can be commanded into its
failure modes. Three splits — saga compensation (05), reconciliation (11), and disputes (10)
— are only testable because the simulators can be driven; a stub that always succeeds would
leave their whole reason for existing untested.

| Interface | Owner | Must be drivable into |
|---|---|---|
| `BankRail` | 04 | settle · fail · time out · **return with a NACHA R-code** · settle late (T+2) |
| `CardRail` | 04 | authorize · decline · capture · settle · **chargeback, days later** |
| `KycProvider` | 03 | approve · reject · **pend for manual review** · time out |
| `SanctionsScreener` | 03 | clear · hit · **fuzzy hit requiring review** |

The simulators run on a **controllable clock**, so a T+2 settlement or a 60-day chargeback
window is a test that takes milliseconds. `BankRail` and `CardRail` also generate settlement
files in their rail's real shape, which split 11 consumes as its input.

Everything runs offline at zero cost. No sandbox credentials, no network in tests.

---

## 9. Security and compliance

**Security.** KMS envelope encryption on every PII and financial table. TLS 1.2+ in transit,
mTLS between internal services. No raw PAN, ever (M6). Secrets in Secrets Manager, never in
environment variables or source. Least-privilege IAM per service — the notifications service
has no path to a ledger write **by construction, not by convention**, and split 13 verifies
that claim rather than asserting it.

**Compliance.** KYC/CIP at onboarding (F1). **OFAC and sanctions screening on every
counterparty, not just at signup.** Ongoing AML transaction monitoring with a SAR filing
workflow. PCI-DSS SAQ-A via tokenization. SOC 2 control mapping maintained alongside the
architecture.

**Observability.** Every ledger mutation writes a structured audit record (who, what, before,
after, when) to an immutable store independent of the ledger table. Distributed tracing
follows a payment saga end to end — *where did this transfer's 600 ms go*. Real-time alarms
on reconciliation breaks and fraud-score spikes.

**Degradation ladder: full service → read-only (serve cached balances, block new money
movement) → full outage, in that order,** so a database incident degrades reads last, not
first.

---

## 10. Out of scope

| ID | Excluded | Why |
|---|---|---|
| **X1** | Cryptocurrency or blockchain custody | Fiat-only custodial wallet. |
| **X2** | Consumer lending, credit lines, BNPL | A separate product built *on top of* this ledger, not inside it. |
| **X3** | Card issuing beyond debit cards on the wallet balance, their settlement and issuer chargebacks: wallet tokens (Apple/Google Pay), 3-D Secure, ATM cash, pre-arbitration and arbitration, network fees and assessments | Debit cards on the wallet balance moved in as **F13** (split 14, v2) on 2026-12-06, network settlement with interchange as **F14** (split 15, v2) on 2026-12-07, and issuer-filed chargebacks with the merchant's representment as **F15** (split 16, v2) on 2026-12-07; the rest stays a later extension. |
| **X4** | Cross-border transfers and FX | Single-currency USD for v1. |
| **X5** | Merchant point-of-sale hardware or inventory software | This system is the rail a merchant integrates with, not their register. |
| **X6** | ML-based async fraud scoring | Start on rules; earn the training data first (M5). |
| **X7** | Multi-region DR | Deployment topology (Aurora Global Database, S3 CRR, standby promotion), not application code. |
| **X8** | Mobile / web client | Backend and API only. |
| **X9** | Cost model | `index.html` has no cost section. Not invented here. |
| **X10** | AML case management and SAR filing workflow | §9 names it among compliance obligations, but it is not one of F1–F12 and no split can own it without inventing a regulatory product. Split 03 builds the **evidence substrate** — immutable screening records carrying `ref_id` and amount, KYC status history, AML case rows — so a filing workflow has something real to read. The workflow itself is deferred. Upgrade trigger: an actual regulator conversation, which changes the requirements, not just the code. |

---

## 11. Definition of done for Tier 2

Someone can implement any split from its `spec.md` plus its plan alone, without reopening
this document or `index.html`. Every inter-split dependency is named with its type — schema,
API, or pattern. Every `F*`, `N*`, and `M*` above is claimed by exactly one split, and split
13 audits that claim against what was actually built.

---

## 12. Contradictions in `index.html`, resolved

| Contradiction | Resolution |
|---|---|
| Idempotency TTL is 24h in §03's capacity table but `nowPlusHours(48)` in §04's middleware code. | **48h.** A money system wants the longer retry window, and the cost is 2.4 GB instead of 1.2 GB. §4.2 above restates the capacity figure accordingly. |
| §01 lists split-bill (F8) and dispute/freeze/reverse tooling (F12) as in scope, but §09 "What v1 ships" lists them in neither Ships nor Deferred. | **Both are in scope**, as splits 08 and 10. The omission was an oversight in §09, not a scope decision. |
| §01 puts online merchant checkout in scope; §09 Ships names only "merchant QR payment." | **Both**, in split 07. |
| §03 assumes exactly 2 ledger entries per transaction; §06 describes merchant fees, which need a third leg. | **≥ 2 legs.** The 14.6B-row estimate is a floor. Fee-bearing payments post 3 legs; the storage estimate is unchanged in order of magnitude. |
| §05 and §06 name **NestJS**, **Prisma**, and **Step Functions**. | Superseded by the stack lock in `project-manifest.md` §2. Recorded there as deviations D1–D3 with their reasoning — not silently dropped. |
| `index.html` has no schema section, no cost section. | Schema defined in §6 above. Cost stays absent (X9). |
