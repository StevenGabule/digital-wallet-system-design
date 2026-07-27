# Split 05 — External Money Movement

**Requirements owned:** F4 (top-up), F5 (cash-out), M4 (money movement across a system you do not control).
**Depends on:** 01 (`Money`, `withTransaction`, `enqueueEvent`, `Principal`, `idempotent()`), 02 (hold and posting primitives, chart of accounts, `RiskGate` interface), 03 (`requireKycApproved`), 04 (`BankRail`, `CardRail`, funding-source token references), 06 (sync risk gate implementation).
**Consumed by:** 07 (merchant payout rides the cash-out saga), 10 (chargebacks arrive through the card webhook; `wallet.overdrawn` opens a collection case), 11 (reconciles the `pending_settlement` entries this split creates against the rails' settlement files), 09 (history + notifications off this split's events), 13 (saga tracing).

---

## 1. Purpose

A P2P transfer is one local ACID transaction: both accounts are rows in the same Postgres, so `BEGIN … COMMIT` is the whole correctness story. A top-up and a cash-out are not, because half the transaction happens inside NACHA or a card network — systems that will never join a `BEGIN` of ours.

**Two-phase commit across an organizational boundary is not on offer.** A bank does not expose `PREPARE`; a card network does not hold a transaction open pending our `COMMIT`; and even if they did, a 2PC coordinator failure blocks every participant until it recovers — meaning a wallet row locked for the duration of somebody else's outage, at 400 TPS. That is the reasoning, stated once. Everything below builds on it.

What replaces 2PC is a **saga**: a sequence of local, individually-committed, individually-reversible steps, with a persisted state machine that always knows which step is next and what fires if that step fails. This split owns that machine, the two flows that run on it, and the two webhooks the rails call back into.

The machine is deliberately boring in one specific way: **the next action is a pure function of two database tables.** No in-memory state, no worker affinity, no "the process that started it must finish it." A pod can die between any two lines in this spec and another resumes from Postgres alone.

---

## 2. Scope

### In scope

- `POST /v1/topups` (F4), `POST /v1/withdrawals` (F5), and their status-poll `GET`s. Both POSTs are idempotent and synchronous only up to the point of reserving funds.
- The saga orchestrator: `money_sagas` + `saga_step_executions` in Postgres, driven by the outbox and a due-work poller. **Code-level, per manifest deviation D3. Not Step Functions.** The full state machine for both flows, including every compensating action.
- Idempotency of every step and every compensation, at two layers: a local step-execution table, and a deterministic rail idempotency key.
- The indeterminate-rail protocol: probe schedule, deadline, and who breaks the tie.
- `POST /webhooks/ach-settlement` and `POST /webhooks/card-network`: signature verification before any ledger touch, dedupe on the provider's event ID, out-of-order handling, and late events for sagas that already terminated.
- Creation of `pending_settlement` ledger entries and their advance to `settled` — the exact rows split 11 reconciles.
- A library entry point (`startPayoutSaga`) so 07's merchant payouts ride the identical cash-out machine.

### Out of scope (and which split owns it instead)

| Not here | Owner | Why |
|---|---|---|
| `placeHold` / `settleHold` / `releaseHold` / `postEntries` implementations, `accounts`, `ledger_entries`, `holds`, `transactions` schema | **02** | 05 is the heaviest consumer of these primitives, not their author. |
| `BankRail` / `CardRail` interfaces, their `Log` and drivable `Simulated` implementations, settlement-file generation | **04** | 05 calls them and drives them in tests. |
| Funding-source linking, tokenization, PAN exclusion schema test | **04** | 05 receives an `fs_*` reference and never sees card data. |
| The sync rules engine behind `RiskGate.assess` | **06** | 05 calls the gate; 06 decides. |
| KYC status and the funds-movement gate | **03** | 05 calls `requireKycApproved(userId)`. |
| Dispute lifecycle, reversal authorization, four-eyes, agent tooling | **10** | 05 ingests a `chargeback.opened` webhook, correlates it, and emits an event. It posts no dispute entries. |
| Merchant fee legs, payout batching, KYB | **07** | 05 exposes the payout saga; 07 decides who gets paid and what the fee is. |
| Nightly settlement-file ingest, break queue, drift alarm | **11** | 05 produces the `pending_settlement` rows 11 matches. |
| Transaction history, statements, push notifications | **09** | Consumers of 05's events. |
| Top-up / cash-out **fees** | — | v1 charges none. **Upgrade trigger:** the first priced product decision. Reuse 07's three-leg pattern; do not invent a second. |
| Instant / same-day cash-out (RTP, debit push) | — | v1 is standard ACH. **Upgrade trigger:** a product SLA shorter than T+2. Only the rail and the settlement window move; the saga is unchanged. |

---

## 3. Data model

Three tables, all Postgres, all owned by this split. Migrations under `infra/migrations/`, plain SQL, raw `pg` (D2).

### 3.1 `money_sagas` — the orchestrator's state

```sql
CREATE TYPE saga_kind   AS ENUM ('topup', 'cashout', 'merchant_payout');
CREATE TYPE saga_rail   AS ENUM ('bank', 'card');
CREATE TYPE saga_status AS ENUM (
  'created',              -- row exists; nothing reserved yet
  'reserved',             -- hold placed; rail not yet called
  'rail_submitted',       -- rail accepted; ledger legs not yet posted
  'pending_settlement',   -- legs posted in pending_settlement; awaiting the rail's settlement event
  'rail_indeterminate',   -- rail gave neither success nor failure; probing
  'compensating',         -- a compensating action is in flight
  'settled',              -- TERMINAL, success
  'failed',               -- TERMINAL, compensated before any leg was posted
  'returned',             -- TERMINAL, compensated after legs were posted, via reversing entries
  'needs_operator'        -- TERMINAL until a human resolves it
);

CREATE TABLE money_sagas (
  id                    text        PRIMARY KEY,               -- 'sag_' || 26-char base32
  kind                  saga_kind   NOT NULL,
  status                saga_status NOT NULL DEFAULT 'created',
  rail                  saga_rail   NOT NULL,

  -- Parties. source is debited, destination is credited, in ledger terms.
  initiator_id          text        NOT NULL,                  -- Principal.userId, or merchant actor for payouts
  source_account_id     text        NOT NULL,                  -- topup: funding_clearing   cashout: user_wallet / merchant_payout
  destination_account_id text       NOT NULL,                  -- topup: user_wallet        cashout: payout_clearing
  funding_source_id     text        NOT NULL,                  -- 'fs_*', token reference only (M6)

  amount_cents          bigint      NOT NULL,
  currency              char(3)     NOT NULL DEFAULT 'USD',

  -- Ledger linkage
  hold_id               text        NULL,                      -- holds.id, set at reserve, cleared at settleHold
  ref_id                uuid        NOT NULL,                  -- minted at creation; groups the forward legs
  reversal_ref_id       uuid        NULL,                      -- groups the compensating legs, if any
  txn_id                text        NULL,                      -- 'txn_*' header row, written with the forward legs

  -- Rail linkage
  rail_idempotency_key  text        NOT NULL,                  -- deterministic: sagaId || ':' || step
  rail_reference        text        NULL,                      -- the rail's own id, learned on submit; webhook correlation key
  rail_outcome_rank     smallint    NOT NULL DEFAULT 0,        -- monotonic lattice; see §6.6
  rail_return_code      text        NULL,                      -- NACHA R-code or card reason code

  -- Scheduling
  attempt_count         smallint    NOT NULL DEFAULT 0,
  next_attempt_at       timestamptz NULL,                      -- NULL = not due; the poller keys on this
  indeterminate_since   timestamptz NULL,
  deadline_at           timestamptz NULL,                      -- tie-break deadline; see §6.5
  last_error_code       text        NULL,
  last_error_detail     text        NULL,

  -- Operator resolution (needs_operator only)
  resolved_by           text        NULL,
  resolved_at           timestamptz NULL,
  resolution            text        NULL,                      -- 'force_settle' | 'force_compensate' | 'write_off'

  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  terminal_at           timestamptz NULL,

  CONSTRAINT money_sagas_amount_positive    CHECK (amount_cents > 0),
  CONSTRAINT money_sagas_currency_usd       CHECK (currency = 'USD'),
  CONSTRAINT money_sagas_distinct_accounts  CHECK (source_account_id <> destination_account_id),
  CONSTRAINT money_sagas_cashout_is_bank    CHECK (kind = 'topup' OR rail = 'bank'),
  CONSTRAINT money_sagas_terminal_stamped   CHECK (
    (status IN ('settled','failed','returned','needs_operator')) = (terminal_at IS NOT NULL)),
  CONSTRAINT money_sagas_resolution_shape   CHECK (
    (resolution IS NULL) = (resolved_by IS NULL) AND (resolved_by IS NULL) = (resolved_at IS NULL)),
  CONSTRAINT money_sagas_reversal_distinct  CHECK (reversal_ref_id IS NULL OR reversal_ref_id <> ref_id)
);

-- One live rail submission per saga step, enforced at the boundary as well as locally.
CREATE UNIQUE INDEX money_sagas_rail_idem_uq
  ON money_sagas (rail, rail_idempotency_key);

-- Webhook correlation. Partial because rail_reference is unknown until submit succeeds.
CREATE UNIQUE INDEX money_sagas_rail_ref_uq
  ON money_sagas (rail, rail_reference) WHERE rail_reference IS NOT NULL;

-- The poller's only query. Partial index keeps it small: terminal sagas fall out of the index entirely.
CREATE INDEX money_sagas_due_idx
  ON money_sagas (next_attempt_at)
  WHERE status IN ('created','reserved','rail_submitted','pending_settlement',
                   'rail_indeterminate','compensating')
    AND next_attempt_at IS NOT NULL;

CREATE INDEX money_sagas_ref_idx     ON money_sagas (ref_id);
CREATE INDEX money_sagas_subject_idx ON money_sagas (initiator_id, created_at DESC);
```

`ref_id` is minted at row creation, **before** any leg exists, so a crash between creation and posting still leaves a stable causal id for correlation and for 11's matching.

### 3.2 `saga_step_executions` — the idempotency ledger for steps

Every step attempt, successful or not, gets a row. This table is why a retry is safe: the executor never asks "did I already do this?" of memory or of a rail, it asks Postgres.

```sql
CREATE TYPE saga_step AS ENUM (
  'reserve',              -- placeHold
  'submit_rail',          -- BankRail / CardRail call
  'post_pending',         -- settleHold → pending_settlement legs + transactions header
  'settle_entries',       -- pending_settlement → settled
  'probe_rail',           -- status query during rail_indeterminate
  'compensate_release',   -- releaseHold; pre-post compensation
  'compensate_reverse'    -- reversing entries; post-post compensation
);
CREATE TYPE step_status AS ENUM ('started', 'succeeded', 'failed');

CREATE TABLE saga_step_executions (
  id            bigserial   PRIMARY KEY,
  saga_id       text        NOT NULL REFERENCES money_sagas(id),
  step          saga_step   NOT NULL,
  attempt       smallint    NOT NULL,
  status        step_status NOT NULL,
  idempotency_key text      NOT NULL,          -- what was handed to the rail on this attempt
  request_hash  text        NOT NULL,          -- sha256(canonicalJson(stepInput)); detects a drifting payload
  response      jsonb       NULL,              -- rail response or local result, PAN-free by construction
  error_code    text        NULL,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz NULL,

  CONSTRAINT sse_attempt_positive CHECK (attempt >= 1),
  CONSTRAINT sse_finished_shape   CHECK ((status = 'started') = (finished_at IS NULL))
);

-- Claim: two workers cannot both own attempt N of a step. The loser's INSERT conflicts and it backs off.
CREATE UNIQUE INDEX sse_attempt_uq ON saga_step_executions (saga_id, step, attempt);

-- The invariant that makes every step idempotent: a step succeeds AT MOST ONCE, ever.
CREATE UNIQUE INDEX sse_one_success_uq
  ON saga_step_executions (saga_id, step) WHERE status = 'succeeded';

CREATE INDEX sse_saga_idx ON saga_step_executions (saga_id, step);
```

`sse_one_success_uq` is the load-bearing line in this table. Two workers may both call the rail (both attempts are recorded), the rail's own idempotency key collapses them into one real submission, and this index guarantees exactly one of them is ever written down as the success. Everything downstream reads the success row, not the attempt count.

`request_hash` exists to catch a class of bug that is otherwise invisible: a retry that reconstructs the step input differently from the first attempt (a re-read amount, a re-resolved account). A mismatch against the prior attempt's hash is a hard failure to `needs_operator`, never a silent proceed.

### 3.3 `webhook_events` — inbound rail events

```sql
CREATE TYPE webhook_provider     AS ENUM ('ach', 'card');
CREATE TYPE webhook_event_status AS ENUM ('processing', 'applied', 'ignored', 'parked', 'rejected');

CREATE TABLE webhook_events (
  provider           webhook_provider     NOT NULL,
  provider_event_id  text                 NOT NULL,   -- the rail's own event id; the ONLY dedupe key
  status             webhook_event_status NOT NULL,
  event_type         text                 NOT NULL,   -- 'ach.settled' | 'ach.returned' | 'card.settled' | …
  rail_reference     text                 NULL,       -- correlation target
  saga_id            text                 NULL REFERENCES money_sagas(id),
  outcome_rank       smallint             NOT NULL,
  body_sha256        text                 NOT NULL,   -- raw body digest; the body itself is NOT stored (§6.7)
  signature_header   text                 NOT NULL,
  provider_sent_at   timestamptz          NULL,       -- the rail's own timestamp; ordering evidence
  received_at        timestamptz          NOT NULL DEFAULT now(),
  applied_at         timestamptz          NULL,
  ignore_reason      text                 NULL,       -- 'duplicate' | 'stale_rank' | 'saga_terminal' | 'unknown_reference'
  attempt_count      smallint             NOT NULL DEFAULT 0,

  PRIMARY KEY (provider, provider_event_id),
  CONSTRAINT we_applied_shape CHECK ((status = 'applied') = (applied_at IS NOT NULL))
);

CREATE INDEX we_saga_idx    ON webhook_events (saga_id, received_at);
CREATE INDEX we_pending_idx ON webhook_events (received_at) WHERE status = 'processing';
CREATE INDEX we_parked_idx  ON webhook_events (received_at) WHERE status = 'parked';
```

`PRIMARY KEY (provider, provider_event_id)` is the entire duplicate-webhook defence. It is a database constraint, not a cache lookup, and it survives a pod restart, a Redis flush, and two receivers processing the same retry concurrently.

### 3.4 Ledger accounts each flow touches

| Flow | Reserve (hold on) | Forward legs (`pending_settlement`) | On settle | On return / chargeback (reversing legs, new `ref_id`) |
|---|---|---|---|---|
| **Top-up** | `funding_clearing` | debit `funding_clearing`, credit `user_wallet` | both legs → `settled`; wallet `pending → available` | debit `user_wallet`, credit `funding_clearing` — **may overdraw the wallet** |
| **Cash-out** | `user_wallet` | debit `user_wallet`, credit `payout_clearing` | both legs → `settled` | debit `payout_clearing`, credit `user_wallet` — never overdraws |
| **Merchant payout** (07) | `merchant_payout` | debit `merchant_payout`, credit `payout_clearing` | both legs → `settled` | debit `payout_clearing`, credit `merchant_payout` |

The asymmetry that matters: **a top-up's hold is on an internal clearing account, a cash-out's hold is on the user's wallet.** A top-up is not the user spending money, so there is nothing of the user's to reserve; the hold exists to bound the system's inbound exposure and to give the saga a single object to settle or release. A cash-out is the user spending money, so the hold is the entire point — it is what makes the funds provably not spendable twice while a bank takes two days to think about it.

### 3.5 Contracts 05 requires from 02

These are the six behaviours 05 depends on. They are stated here because 05 is the split that breaks if 02 chooses differently, and because none of them is inferable from the signatures alone. 02's spec must agree.

| # | Contract | Why 05 needs it |
|---|---|---|
| 1 | `ledger_entries.state` advances **forward-only** — `pending_settlement → settled` or `pending_settlement → released` — by a `state`-column-only `UPDATE` explicitly allowlisted in 02's immutability trigger. Every money-bearing column (`account_id`, `direction`, `amount_cents`, `currency`, `ref_id`, `created_at`) stays locked; any statement touching them still raises. | Requirements §6.1 gives entries a three-valued lifecycle state and M7 has 11 reconcile `pending_settlement`. Both are impossible if `state` is frozen at insert. Immutability is preserved where it means something: **money never changes by edit — a compensation is always new reversing entries.** The settlement flag is not money. |
| 2 | `balance_cents` counts every entry regardless of `state`. `pending_cents` = open holds + `pending_settlement` **credit** legs. `availableCents = balance_cents − pending_cents`. | Makes the state advance in (1) affect *availability* only, never the ledger sum. It is also exactly the `available` / `pending` split M7 says the two-number balance exists for. |
| 3 | `settleHold(tx, holdId, { counterpartyAccountId })` posts its two legs in state `pending_settlement` when the hold's `saga_id` is non-null, and `settled` when it is null. | 05 needs hold closure and leg posting to be **atomic in one 02-owned primitive**. The rejected alternative — `postEntries(…state:'pending_settlement')` plus a separate `releaseHold` — can leave a hold open with legs posted, or legs posted with the hold still counted, if the transaction is ever split. One primitive, one outcome. |
| 4 | `postEntries` does **not** assert availability. The `available >= amount` assertion lives in `placeHold` (and in 02's own P2P path). | A compensating reversal must post even when it drives a wallet negative — an ACH return on money the user already spent. Blocking the reversal would be the ledger refusing to record a fact that already happened. |
| 5 | `ledger_entries.reverses_ref_id uuid NULL`, indexed. Populated on every compensating leg. | M9's "carrying a reference to what it reverses." 10 and 11 both traverse it. 05 writes the first such rows in the project, so the column ships in 02's migration, not 10's. |
| 6 | 02's expired-hold sweeper **skips** holds whose `saga_id` references a `money_sagas` row in a non-terminal status. | Otherwise a cash-out sitting in `rail_indeterminate` past its original `expires_at` has its hold swept, the user's money becomes available, they spend it, and then the ACH the bank already accepted lands. 05 owns the lifetime of saga holds and extends `expires_at` itself (§6.5). |

### 3.6 Surfaces 05 consumes from 04 and 06

05 needs these capabilities; 04 and 06 own the exact declarations. If they differ, the difference is absorbed in a thin adapter inside `@app/money-movement`, never by mutating a shared type.

| From | Capability | Used by |
|---|---|---|
| 04 `BankRail` | `submitDebit` (ACH pull — top-up), `submitCredit` (ACH push — cash-out), `getStatus(idempotencyKey)`, all taking a caller-supplied idempotency key and returning `accepted` / `rejected(code)` / raising on timeout | `submit_rail`, `probe_rail` |
| 04 `CardRail` | `chargeAndCapture` (auth+capture in one call — see §6.2), `getStatus(idempotencyKey)` | `submit_rail`, `probe_rail` |
| 04 | `resolveFundingSource(fsId) → { railKind, token, brand, last4, status }` | request validation |
| 06 | `RiskGate.assess(ctx)` where 05 supplies `{ principal, action: 'topup' \| 'cashout', amountCents, walletAccountId, fundingSourceId, deviceId?, ip? }` | request path, pre-reserve |
| 03 | `requireKycApproved(userId)` | request path, first check |

---

## 4. Public interface

Package `@app/money-movement`. Orchestrator process `services/saga-worker`. HTTP routes are a Fastify plugin registered by 01's API service; the edge stays thin (D1).

```ts
import type { Money, Principal } from '@app/core';

// ─── Saga descriptors ────────────────────────────────────────────────────────

export type SagaKind   = 'topup' | 'cashout' | 'merchant_payout';
export type SagaStatus =
  | 'created' | 'reserved' | 'rail_submitted' | 'pending_settlement'
  | 'rail_indeterminate' | 'compensating'
  | 'settled' | 'failed' | 'returned' | 'needs_operator';

export interface MoneySaga {
  readonly id: string;                       // 'sag_*'
  readonly kind: SagaKind;
  readonly status: SagaStatus;
  readonly rail: 'bank' | 'card';
  readonly initiatorId: string;
  readonly sourceAccountId: string;          // debited
  readonly destinationAccountId: string;     // credited
  readonly fundingSourceId: string;
  readonly amountCents: Money;
  readonly currency: 'USD';
  readonly refId: string;
  readonly reversalRefId: string | null;
  readonly txnId: string | null;
  readonly holdId: string | null;
  readonly railReference: string | null;
  readonly railReturnCode: string | null;
  readonly createdAt: Date;
  readonly terminalAt: Date | null;
}

// ─── Entry points ────────────────────────────────────────────────────────────

/** Identical shape for both consumer flows. For cash-out, `fundingSourceId` must resolve
 *  to a bank account (F5); a card reference is rejected with `funding_source_not_a_bank`. */
export interface StartMovementInput {
  principal: Principal;
  fundingSourceId: string;                   // 'fs_*'
  amountCents: Money;
  currency: 'USD';
  deviceId?: string;
  ip?: string;
}

/** For 07. Same machine as cash-out; different source account, no consumer KYC gate. */
export interface StartPayoutInput {
  actorId: string;                           // merchant principal or the payout batch job
  merchantPayoutAccountId: string;
  fundingSourceId: string;
  amountCents: Money;
  currency: 'USD';
}

/**
 * Runs the synchronous prefix ONLY: KYC gate → risk gate → validate → create the saga row
 * → placeHold, all in one `withTransaction`. Returns as soon as funds are reserved.
 * The rail is never called on the request thread.
 */
export function startTopUp(input: StartMovementInput): Promise<MoneySaga>;
export function startCashOut(input: StartMovementInput): Promise<MoneySaga>;
export function startPayoutSaga(input: StartPayoutInput): Promise<MoneySaga>;

export function getSaga(sagaId: string): Promise<MoneySaga | null>;
export function getSagaForPrincipal(sagaId: string, p: Principal): Promise<MoneySaga | null>;

// ─── Orchestrator ────────────────────────────────────────────────────────────

export type SagaStep =
  | 'reserve' | 'submit_rail' | 'post_pending' | 'settle_entries'
  | 'probe_rail' | 'compensate_release' | 'compensate_reverse';

export type NextAction =
  | { kind: 'run'; step: SagaStep }
  | { kind: 'wait'; until: Date }            // awaiting a webhook or a backoff window
  | { kind: 'park'; reason: string }         // → needs_operator
  | { kind: 'done' };

/**
 * PURE. No I/O, no clock reads beyond `now`. The single source of truth for
 * "what happens next", and therefore the thing that makes crash recovery total:
 * a resumed worker computes the same answer the dead one would have.
 */
export function decideNextAction(
  saga: MoneySaga,
  steps: ReadonlyArray<StepExecution>,
  now: Date,
): NextAction;

export interface StepExecution {
  readonly step: SagaStep;
  readonly attempt: number;
  readonly status: 'started' | 'succeeded' | 'failed';
  readonly requestHash: string;
  readonly errorCode: string | null;
  readonly finishedAt: Date | null;
}

/** One poller tick. Claims up to `batchSize` due sagas with FOR UPDATE SKIP LOCKED. */
export function runDueSagas(opts: { batchSize: number; now?: Date }): Promise<
  { claimed: number; advanced: number; parked: number }>;

/** Idempotent by construction: safe to invoke twice for the same (saga, step). */
export function executeStep(sagaId: string, step: SagaStep): Promise<StepExecution>;

// ─── Webhooks ────────────────────────────────────────────────────────────────

export interface RawWebhook {
  readonly provider: 'ach' | 'card';
  readonly rawBody: Buffer;                  // exactly the bytes received; never a re-serialization
  readonly signatureHeader: string;
  readonly receivedAt: Date;
}

export type WebhookReceipt =
  | { outcome: 'accepted';   eventId: string }
  | { outcome: 'duplicate';  eventId: string }
  | { outcome: 'in_flight';  eventId: string }
  | { outcome: 'parked';     eventId: string; reason: string };

/** Verifies the signature over `rawBody`, then durably records. Touches no ledger row. */
export function receiveWebhook(w: RawWebhook): Promise<WebhookReceipt>;

/** The async consumer. Applies one recorded event to its saga. Idempotent. */
export function applyWebhookEvent(provider: 'ach' | 'card', providerEventId: string): Promise<void>;

export function verifyRailSignature(
  provider: 'ach' | 'card', rawBody: Buffer, header: string, now: Date,
): { ok: true } | { ok: false; reason: 'bad_signature' | 'skew' | 'malformed_header' };

// ─── Operator resolution (called by 10/11 tooling; 05 exposes no route for it) ─

export type OperatorResolution = 'force_settle' | 'force_compensate' | 'write_off';

export function resolveIndeterminateSaga(args: { sagaId: string;
  resolution: OperatorResolution; actorId: string; note: string }): Promise<MoneySaga>;
```

---

## 5. HTTP surface

All money-moving POSTs go through 01's `idempotent()` middleware (M3, `processing`-first). **The two webhook routes are explicitly excluded from it** — they carry no `Idempotency-Key`, and their dedupe key is the provider's event ID, which is a different key in a different store with a different lifetime.

### 5.1 `POST /v1/topups` — F4

Headers: `Authorization: Bearer …`, `Idempotency-Key: <uuid>` (required).

```json
{ "fundingSourceId": "fs_7k2m9x", "amountCents": 5000, "currency": "USD" }
```

`202 Accepted`:

```json
{ "topupId": "txn_4b8e1c72", "sagaId": "sag_01JQ…", "status": "processing",
  "amountCents": 5000, "currency": "USD",
  "availableBalanceCents": 14213, "pendingBalanceCents": 5000,
  "estimatedSettlementAt": "2026-07-29T00:00:00Z",
  "createdAt": "2026-07-27T18:42:03Z" }
```

`202`, not `200`: the money has not arrived. The response says the request was accepted and the funds are `pending`, which is exactly what the user's home screen will show. An idempotent replay returns `200` with the stored body, per M3.

| Code | Error | Cause |
|---|---|---|
| 200 | — | Idempotent replay of a completed request. |
| 400 | `idempotency_key_required` | Header absent (M3). |
| 400 | `validation_failed` | Malformed body, non-integer amount, unknown field. |
| 401 | `unauthenticated` | No/invalid principal. |
| 403 | `kyc_not_approved` | 03's gate. No funds move before approval (F1). |
| 403 | `account_frozen` | Wallet frozen by 10 or 06. |
| 403 | `risk_blocked` | `RiskGate.assess` returned `block`; `reason` echoed. |
| 404 | `funding_source_not_found` | Unknown `fs_*`, or not owned by this principal. |
| 409 | `request_still_processing` | Idempotency key in `processing` (M3). |
| 409 | `funding_source_unusable` | Unlinked, expired, or disabled by 04. |
| 422 | `idempotency_key_reused_with_different_body` | M3. |
| 422 | `amount_below_minimum` / `amount_above_limit` | 100 cents ≤ amount ≤ 500 000 cents per transaction. |
| 422 | `daily_topup_limit_exceeded` | Rolling 24 h sum cap. |
| 422 | `currency_unsupported` | Anything but `USD` (X4). |

There is deliberately no `503 rail_unavailable`. **A rail outage never surfaces on this request.** The saga is created and reserved regardless; the rail is called by the worker, retried, and the user learns the outcome by event or poll. Coupling the API's availability to a bank's is the mistake this whole split exists to avoid (N5).

### 5.2 `POST /v1/withdrawals` — F5

```json
{ "fundingSourceId": "fs_7k2m9x", "amountCents": 5000, "currency": "USD" }
```

`202 Accepted`:

```json
{ "withdrawalId": "txn_9c1a7d3e", "sagaId": "sag_01JR…", "status": "processing",
  "amountCents": 5000, "currency": "USD",
  "availableBalanceCents": 9213, "pendingBalanceCents": 0,
  "estimatedArrivalAt": "2026-07-30T00:00:00Z",
  "createdAt": "2026-07-27T18:42:03Z" }
```

Same error table as §5.1, minus `daily_topup_limit_exceeded`, plus:

| Code | Error | Cause |
|---|---|---|
| 422 | `insufficient_funds` | `placeHold` failed the availability assertion **inside the transaction**. Synchronous, because the hold is synchronous. |
| 422 | `daily_withdrawal_limit_exceeded` | Rolling 24 h sum cap. |
| 422 | `funding_source_not_a_bank` | F5 is bank-only; a card `fs_*` is rejected. |

Note the `pendingBalanceCents: 0`. An outbound in flight does **not** appear in `pending` — `pending` means "not yet yours to spend"; an outbound is already not yours. It leaves `available` immediately and is visible in history with `status: processing`.

### 5.3 `GET /v1/topups/:id` · `GET /v1/withdrawals/:id`

Extends requirements §5.1, which lists a poll endpoint only for `/v1/transfers/:id`. F4 and F5 resolve asynchronously by construction and need the same affordance; the shape is the transfer poller's.

`200`:

```json
{ "topupId": "txn_4b8e1c72", "sagaId": "sag_01JQ…", "status": "completed",
  "amountCents": 5000, "currency": "USD",
  "railStatus": "settled", "returnCode": null,
  "createdAt": "2026-07-27T18:42:03Z", "settledAt": "2026-07-29T04:11:52Z" }
```

`status` is the user-facing projection of `money_sagas.status`:

| Saga status | Public `status` |
|---|---|
| `created`, `reserved`, `rail_submitted`, `pending_settlement`, `rail_indeterminate` | `processing` |
| `compensating` | `processing` |
| `settled` | `completed` |
| `failed` | `failed` |
| `returned` | `returned` |
| `needs_operator` | `processing` — a user is never shown an internal escalation state. |

Errors: `401 unauthenticated`, `403 forbidden` (saga belongs to another principal), `404 not_found`. `403` and `404` are distinguished only after ownership is checked, and `404` is returned for both cases to avoid a saga-id oracle.

### 5.4 `POST /webhooks/ach-settlement` — F4, F5

Headers: `X-Rail-Signature: t=<unix-seconds>,v1=<hex-hmac-sha256>`. No `Authorization` — **the signature is the authentication.**

```json
{ "eventId": "evt_ach_8812", "type": "ach.returned",
  "reference": "ach_txn_44f1", "occurredAt": "2026-07-29T04:11:52Z",
  "returnCode": "R01", "amountCents": 5000 }
```

`type` ∈ `ach.acknowledged` | `ach.settled` | `ach.returned`.

| Code | Body / error | Cause |
|---|---|---|
| 200 | `{"received":true,"duplicate":false}` | Verified, recorded, queued for apply. |
| 200 | `{"received":true,"duplicate":true}` | `(provider, eventId)` already present and terminal. |
| 202 | `{"received":true,"parked":true}` | Verified but uncorrelatable (unknown `reference`, or a terminal saga). Parked for finance-ops. **Never `404`** — a 404 makes a provider retry forever against an event we already hold. |
| 400 | `malformed_payload` | Unparseable, or missing `eventId` / `type` / `reference`. |
| 401 | `invalid_signature` | HMAC mismatch. Logged with `body_sha256`; alarms at N per minute. |
| 401 | `signature_timestamp_skew` | `\|now − t\| > 300 s`. Defeats replay of a captured, still-valid body. |
| 409 | `event_still_processing` | Row exists in `processing`. The provider retries; that is correct behaviour, not an error to suppress. |
| 413 | `payload_too_large` | > 64 KiB. |
| 422 | `pan_shaped_content` | Payload contains a Luhn-valid 13–19 digit run (§6.7). Rejected, alarmed, not stored. |

### 5.5 `POST /webhooks/card-network` — F4, F12

Same headers, same status/error table, different `type` vocabulary: `card.authorized` | `card.captured` | `card.settled` | `card.declined` | `card.chargeback.opened`.

`card.chargeback.opened` is the inbound edge 10 depends on. **05 verifies it, dedupes it, correlates it to the original saga's `ref_id` and `txn_id`, and emits `card.chargeback.opened`. It posts no ledger entries and moves no saga into `compensating`.** The dispute lifecycle, the reversal, and the four-eyes authorization are all 10's (M9). 05's contribution is the guarantee that the event is authentic, recorded exactly once, and correctly attached to a transaction.

---

## 6. Mechanisms

### 6.1 Orchestration, not choreography — and the shape of the orchestrator

Choreography answers "what state is this transfer in?" by asking N services and hoping they agree. For a regulated money-movement flow that question has to have exactly one answer, retrievable with one query, at any instant, including three weeks later during an audit. `SELECT status, ref_id, hold_id FROM money_sagas WHERE id = $1` is that answer.

Per **manifest deviation D3**, the orchestrator is code, its state is Postgres, and its steps are driven by the outbox and a due-work poller. It is not AWS Step Functions.

Two components, both stateless. **`services/saga-worker`** runs `runDueSagas()` on a 250 ms tick, claiming work with `FOR UPDATE SKIP LOCKED` so N replicas scale without coordination and a slow saga never blocks a fast one. **The outbox consumer** reacts to `rail.event.received` by calling `applyWebhookEvent`, advancing the saga immediately rather than waiting for the next tick. The poller is the safety net, the outbox is the fast path, every transition is reachable by both, and neither alone is required for correctness.

**The rule that makes it all work: `decideNextAction` is pure.** It takes the saga row, its step rows, and `now`, and returns the next action. It reads no rail, no cache, no clock beyond the one passed in. Therefore any worker can pick up any saga at any moment and compute what the dead worker would have computed. Recovery is not a special path; it is the only path.

### 6.2 The three steps, concretely

**Step 1 — reserve.** Runs on the request thread, inside one `withTransaction`, before the response is written.

```
withTransaction(async (tx) => {
  await requireKycApproved(principal.userId)                     // 03
  const fs = await resolveFundingSource(fundingSourceId)         // 04; ownership + usable + rail kind
  const risk = await riskGate.assess({ principal, action, amountCents, … })   // 06, ≤ 50 ms
  if (risk.decision === 'block') throw RiskBlocked(risk.reason)
  const saga = insertSagaRow(tx, { status: 'created', refId: uuidv7(), … })
  const hold = await placeHold(tx, {
    accountId: kind === 'topup' ? FUNDING_CLEARING : walletAccountId,
    amountCents, sagaId: saga.id, expiresAt: now + 1h,
  })                                                             // 02 — asserts available >= amount
  recordStep(tx, saga.id, 'reserve', 1, 'succeeded')
  updateSaga(tx, saga.id, { status: 'reserved', holdId: hold.id, nextAttemptAt: now })
  enqueueEvent(tx, { type: 'topup.initiated' | 'cashout.initiated', … })       // 01
})
```

One commit. After it, the money is provably not spendable twice — for a cash-out because the wallet's `available` already dropped; for a top-up because the clearing exposure is booked. `insufficient_funds` is raised here and only here, synchronously, which is why it is a `422` on the POST and not an event three seconds later.

The risk gate runs **before** the hold, not after: a blocked transaction should never have touched the ledger at all. Its 50 ms budget (M5) plus the reserve transaction is what N3's 200 ms p50 is spending.

**Step 2 — call the rail.** Runs on the worker. Never on the request thread, never inside an open database transaction.

```
// TX1 — claim this attempt
attempt = saga.attemptCount + 1
INSERT INTO saga_step_executions (saga_id,'submit_rail',attempt,'started',idemKey,requestHash)
  ON CONFLICT (saga_id, step, attempt) DO NOTHING
if 0 rows → another worker owns this attempt; return
COMMIT

// No transaction open. Network call.
railIdemKey = `${saga.id}:submit_rail`          // STABLE across every attempt, forever
result = kind === 'topup'
  ? rail.submitDebit({ token: fs.token, amountCents, idempotencyKey: railIdemKey })
  : rail.submitCredit({ token: fs.token, amountCents, idempotencyKey: railIdemKey })

// TX2 — record the outcome and transition
COMMIT the step row as succeeded|failed, set money_sagas.rail_reference,
       next status, next_attempt_at, enqueueEvent(...)
```

The per-attempt timeout is **10 s**. Retries are exponential with full jitter — 1 s, 2 s, 4 s, 8 s, 16 s, 32 s — for **6 attempts over roughly 60 s of rail time**, all reusing the same `railIdemKey`.

Two layers of idempotency, and both are necessary. `sse_one_success_uq` guarantees we never *record* two successes. `railIdemKey` guarantees the rail never *performs* two submissions. Neither alone is sufficient: without the index, a race records two successes and the saga double-posts legs; without the key, a retry after a timeout is a second real ACH.

**Card top-ups authorize and capture in one call.** A top-up's amount cannot change between authorization and capture — there is no shipping, no tip, no partial fulfilment — so the two-step dance buys nothing and costs a state. **Upgrade trigger:** the first flow that needs an amount to move after authorization (incremental auth for 07's hospitality merchants). The state machine gains one state; nothing else changes.

**Step 3 — confirm, or compensate.**

*Confirm* is two distinct events, and conflating them is the classic error. The rail **accepting** a submission is not the rail **settling** it. ACH accepts in seconds and settles in days, and can still return the money at T+2.

- On accept → `post_pending`: `settleHold(tx, holdId, { counterpartyAccountId })` posts the two balanced legs in `pending_settlement` (contract §3.5 #3), writes the `txn_*` header, and enqueues `topup.pending` / `cashout.pending`. One commit. These are the rows split 11 matches against the settlement file.
- On the settlement webhook → `settle_entries`: advance both legs `pending_settlement → settled` (contract §3.5 #1), set `transactions.status = 'completed'`, enqueue `topup.settled` / `cashout.settled`. One commit. For a top-up this is the moment the credit moves from `pending` to `available`.

*Compensate* is also two distinct shapes, and choosing the wrong one is how a ledger loses a cent:

| Situation | Compensation | Why this one |
|---|---|---|
| No legs posted yet (`reserved`, `rail_submitted` with a rejection, abandoned indeterminate top-up) | `compensate_release` → `releaseHold(tx, holdId, reason)` | Nothing was ever debited. There is nothing to reverse. The hold evaporates and `available` returns. |
| Legs already posted (`pending_settlement`, `settled`) | `compensate_reverse` → `postEntries(tx, { refId: reversalRefId, legs: [mirror of the originals, state 'settled', reverses_ref_id: refId] })`, plus advancing the original legs `pending_settlement → released` if they never settled | Entries are immutable. A correction is new reversing entries carrying a pointer to what they reverse (M9). Advancing the originals to `released` is a reconciliation marker meaning "this will never settle, stop matching it" — it changes no balance. |

### 6.3 Top-up state machine (F4)

`(state, event) → next state`, with the side effect committed on that transition and the compensation that fires if the side effect fails.

| # | State | Event | Next state | Side effect (one transaction) | Compensation if this side effect fails |
|---|---|---|---|---|---|
| T1 | — | `POST /v1/topups` passes KYC + risk + validation | `reserved` | insert saga; `placeHold(funding_clearing, expiresAt=+1h)`; `enqueueEvent(topup.initiated)` | Transaction rolls back. No saga, no hold. `422`/`403` to the caller. |
| T2 | `reserved` | worker due | `reserved` | record `submit_rail` attempt `started` | none — a `started` row with no outcome is retried under a new attempt number |
| T3 | `reserved` | `rail.accepted(reference)` | `rail_submitted` | step → `succeeded`; store `rail_reference`; `rail_outcome_rank = 10` | — |
| T4 | `reserved` | `rail.rejected(code)` | `compensating` | step → `failed`; store `last_error_code` | `compensate_release` → `failed` |
| T5 | `reserved` | `rail.timeout`, attempts remain | `reserved` | step → `failed`; `next_attempt_at = now + backoff(attempt)` | — |
| T6 | `reserved` | `rail.timeout`, 6 attempts exhausted | `rail_indeterminate` | `indeterminate_since = now`; `deadline_at = now + 15 min`; probe schedule armed | — |
| T7 | `rail_submitted` | worker due | `pending_settlement` | `settleHold(holdId, { counterpartyAccountId: userWallet })` → legs `pending_settlement`; insert `txn_*`; `enqueueEvent(topup.pending)` | retry ×5, then `needs_operator` — never auto-compensate a saga whose rail submission succeeded |
| T8 | `pending_settlement` | webhook `ach.settled` / `card.settled` (rank 20) | `settled` | both legs → `settled`; `transactions.status='completed'`; `enqueueEvent(topup.settled)`; `terminal_at = now` | retry ×5, then `needs_operator` |
| T9 | `pending_settlement` | webhook `ach.returned(R-code)` (rank 30) | `compensating` | store `rail_return_code` | `compensate_reverse`: original legs → `released`; reversing legs (debit `user_wallet`, credit `funding_clearing`, `settled`) → `returned` |
| T10 | `settled` | webhook `ach.returned` at T+2…T+60 (rank 30) | `compensating` | store `rail_return_code` | `compensate_reverse`: originals stay `settled`; reversing legs posted → `returned`. **Wallet may go negative** → `enqueueEvent(wallet.overdrawn)` |
| T11 | `settled` | webhook `card.chargeback.opened` (rank 30) | `settled` (unchanged) | record event; `enqueueEvent(card.chargeback.opened, { txnId, refId })` | none — **split 10 owns the dispute and any reversal** |
| T12 | `rail_indeterminate` | probe returns `accepted` | `rail_submitted` | as T3 | — |
| T13 | `rail_indeterminate` | probe returns `rejected` / `not_found` | `compensating` | — | `compensate_release` → `failed` |
| T14 | `rail_indeterminate` | probe still indefinite, `now < deadline_at` | `rail_indeterminate` | `next_attempt_at` per probe schedule | — |
| T15 | `rail_indeterminate` | `now ≥ deadline_at` (15 min) | `compensating` | — | `compensate_release` → `failed`; `enqueueEvent(topup.abandoned_indeterminate)` — see §6.5 for why this is safe for a top-up and not for a cash-out |
| T16 | `compensating` | compensation commits | `failed` \| `returned` | `terminal_at = now`; `enqueueEvent(topup.failed \| topup.returned)` | — |
| T17 | `compensating` | compensation fails ×5 | `needs_operator` | `enqueueEvent(saga.needs_operator)`; alarm | — |
| T18 | any non-terminal | hold `expires_at` approaching (< 10 min) | unchanged | extend `holds.expires_at` to `deadline_at + 1h` | — |
| T19 | `failed` \| `returned` \| `settled` | any further rail webhook | unchanged | record event `status='parked'`, `ignore_reason='saga_terminal'`; finance-ops break | none — see §6.6 |

### 6.4 Cash-out state machine (F5)

Same skeleton, four differences that all trace back to one fact: **the money is leaving, and the user's wallet is the source.**

| # | State | Event | Next state | Side effect (one transaction) | Compensation if this side effect fails |
|---|---|---|---|---|---|
| C1 | — | `POST /v1/withdrawals` passes KYC + risk + validation + **availability** | `reserved` | insert saga; `placeHold(user_wallet, expiresAt=+1h)` — **this is where `insufficient_funds` is raised**; `enqueueEvent(cashout.initiated)` | rollback; `422 insufficient_funds` |
| C2 | `reserved` | worker due | `reserved` | record `submit_rail` attempt `started` | — |
| C3 | `reserved` | `rail.accepted(reference)` | `rail_submitted` | as T3 | — |
| C4 | `reserved` | `rail.rejected(code)` | `compensating` | — | `compensate_release` → `failed`; funds return to `available` |
| C5 | `reserved` | `rail.timeout`, attempts remain | `reserved` | backoff | — |
| C6 | `reserved` | `rail.timeout`, attempts exhausted | `rail_indeterminate` | `indeterminate_since = now`; **`deadline_at = now + 24 h`**; extend hold to `deadline_at + 1h` | — |
| C7 | `rail_submitted` | worker due | `pending_settlement` | `settleHold(holdId, { counterpartyAccountId: payout_clearing })` → legs `pending_settlement`; insert `txn_*`; `enqueueEvent(cashout.pending)` | retry ×5 → `needs_operator` |
| C8 | `pending_settlement` | webhook `ach.settled` | `settled` | legs → `settled`; `enqueueEvent(cashout.settled)` | retry ×5 → `needs_operator` |
| C9 | `pending_settlement` | webhook `ach.returned(R-code)` | `compensating` | store R-code | `compensate_reverse`: originals → `released`; reversing legs (debit `payout_clearing`, credit `user_wallet`, `settled`) → `returned`. **Never negative** |
| C10 | `settled` | webhook `ach.returned` at T+2…T+5 | `compensating` | store R-code | `compensate_reverse`: originals stay `settled`; reversing legs credit the wallet → `returned` |
| C11 | `rail_indeterminate` | probe definite | `rail_submitted` \| `compensating` | as T12/T13 | — |
| C12 | `rail_indeterminate` | `now ≥ deadline_at` (**24 h**) | **`needs_operator`** | `enqueueEvent(saga.needs_operator)`; **hold stays in place, extended**; finance-ops break | **no automatic compensation, ever** |
| C13 | `needs_operator` | `resolveIndeterminateSaga('force_settle')` | `rail_submitted` | audit row; resume at T7/C7 | — |
| C14 | `needs_operator` | `resolveIndeterminateSaga('force_compensate')` | `compensating` | audit row | `compensate_release` or `compensate_reverse` per §6.2 |

The four differences, named:

1. **Where the hold sits** — `user_wallet` (C1) versus `funding_clearing` (T1). Only the cash-out reserves the user's own money, so only the cash-out can fail with `insufficient_funds`.
2. **What `pending` means to the user** — a top-up's inbound credit sits in `pendingCents` until settlement; a cash-out's outbound debit leaves `available` immediately and never appears in `pending`.
3. **The indeterminate deadline and its resolver** — 15 minutes and automatic for a top-up (T15), 24 hours and a human for a cash-out (C12). §6.5.
4. **Whether compensation can overdraw** — a returned top-up claws money back out of a wallet the user may have already emptied (T10, wallet goes negative, `wallet.overdrawn` fires). A returned cash-out only ever puts money back. A cash-out compensation is arithmetically safe; a top-up compensation is not, and pretending they are mirror images is how that gets missed.

### 6.5 The rail call that never resolves

A timeout is not a failure. A failure is information; a timeout is the absence of information. The submission may have been received, queued, and scheduled — we simply did not hear the acknowledgement. Treating it as a failure and compensating is the single most dangerous thing this system can do, because the compensation and the rail then both move the same money.

The protocol, in order:

1. **Retry, because a retry is free.** 6 attempts, exponential with jitter, ~60 s, all on the same `railIdemKey`. A rail that honours the key returns its original outcome and the ambiguity resolves itself. This clears the overwhelming majority of cases.
2. **Probe, because asking beats guessing.** State `rail_indeterminate`. Call `rail.getStatus(railIdemKey)` on a widening schedule — 1 min, 5 min, 15 min, 1 h, then hourly. Any definite answer resumes the machine (T12/T13, C11).
3. **Read the file.** Split 11's nightly settlement-file ingest matches on `rail_reference` and `railIdemKey`; a match is a definite answer arriving by a slower channel, and it feeds back through the same webhook-apply path.
4. **Then, and only then, decide — differently per flow.**

| | Top-up | Cash-out |
|---|---|---|
| Deadline | 15 minutes | 24 hours |
| Decision | **Automatic**: release the hold, mark `failed`, tell the user it did not go through | **Human**: `needs_operator`, hold retained and extended, finance-ops break opened |
| Why | The hold is on `funding_clearing`. Releasing it lets nobody spend anything — the wallet credit was never posted. If the pull *did* happen, the money lands in the settlement file, matches no live saga, parks in `suspense`, and 11 routes it to a human who credits the user. **Recoverable, auditable, and the user is never told money is available when it is not.** | The hold is on `user_wallet`. Releasing it makes the money spendable again. If the push *did* happen, the bank sends it and the user spends it: the same cents leave twice. **Unrecoverable.** No automatic choice is safe, so no automatic choice is made. |

**Who decides, precisely:** a finance-ops operator, on evidence — the rail's own portal, the settlement file, or a phone call to the bank — via `resolveIndeterminateSaga`, which writes an attributed audit record (N8) and is exposed through 10's agent tooling, not through a public route in this split. High-value resolutions inherit 10's four-eyes rule (M9).

The deliberate simplification: **15 minutes is a guess.** It is short enough that a user does not stare at a spinner and long enough for a normal rail hiccup to clear. **Upgrade trigger:** once 11 has a month of data on how long an unacknowledged submission actually takes to appear in a settlement file, set the window to that distribution's p99 instead of to an intuition.

### 6.6 Webhook receive and apply

The receive path is deliberately tiny. It does the minimum that cannot be redone later and nothing that can.

```
receiveWebhook(raw):
  1. size ≤ 64 KiB                            else 413
  2. parse the signature header               else 401 malformed_header
  3. |now − t| ≤ 300 s                        else 401 signature_timestamp_skew
  4. hmacSha256(secret, `${t}.${rawBody}`) constant-time-equals v1
                                              else 401 invalid_signature   ← NO LEDGER TOUCH ABOVE THIS LINE
  5. JSON.parse(rawBody)                      else 400 malformed_payload
  6. PAN-shape scan (§6.7)                    else 422 pan_shaped_content
  7. withTransaction(tx =>
       INSERT INTO webhook_events (…, status='processing', body_sha256, outcome_rank)
         ON CONFLICT (provider, provider_event_id) DO NOTHING
       if 0 rows → read the existing row:
            status='processing'          → 409 event_still_processing
            status in (applied,ignored,parked,rejected) → 200 duplicate:true
       correlate rail_reference → money_sagas; set saga_id (may be NULL)
       enqueueEvent(tx, { type: 'rail.event.received', provider, providerEventId })
     )
  8. 200 / 202
```

Step 4 is the whole of requirements §5.2's "verify a signature header before touching the ledger." It is not merely *before the ledger write* — it is before parsing, before any lookup, before anything that could be steered by an unauthenticated body. And it hashes **the raw bytes**, because a JSON round-trip reorders keys and the HMAC of a re-serialization is a different HMAC.

The receiver returns as soon as the event is durably recorded. Application happens in the outbox consumer. That keeps the endpoint's latency independent of ledger contention: a slow database means a slow apply, not a provider retry-storm on top of a slow database.

**Out-of-order delivery** is handled by a monotonic rank lattice on `money_sagas.rail_outcome_rank`:

| Provider | `type` | Rank |
|---|---|---|
| ach | `ach.acknowledged` | 10 |
| card | `card.authorized` | 10 |
| card | `card.captured` | 15 |
| ach / card | `ach.settled` / `card.settled` | 20 |
| ach | `ach.returned` | 30 |
| card | `card.declined` | 30 |
| card | `card.chargeback.opened` | 30 |

```
applyWebhookEvent(provider, eventId):
  withTransaction(tx =>
    SELECT … FROM webhook_events WHERE (provider,provider_event_id)=… FOR UPDATE
    if status <> 'processing' → return            -- already applied; at-least-once delivery, exactly-once effect
    if saga_id IS NULL       → park('unknown_reference'); open break; return
    SELECT … FROM money_sagas WHERE id = saga_id FOR UPDATE
    if saga.status is terminal → park('saga_terminal'); open break; return    -- §6.6, T19
    if event.outcome_rank <= saga.rail_outcome_rank → ignore('stale_rank'); return
    apply the transition from §6.3 / §6.4
    saga.rail_outcome_rank = event.outcome_rank
    webhook_events.status = 'applied'
    enqueueEvent(tx, …)
  )
```

`rank ≤ current` is a no-op, recorded and answered `200`. This covers both duplicates that slipped past the primary key (they cannot, but defence in depth is free here) and genuine reordering — a `settled` arriving after a `returned` has rank 20 against 30 and is ignored. Ignored **and flagged**: a settlement after a return is not a normal reorder, it is a rail contradicting itself, so it opens a finance-ops break even though it changes nothing.

**A webhook for a saga that has already compensated** is the case worth being explicit about, because the intuitive handling is wrong twice over. Suppose an indeterminate top-up was abandoned at T15, the user was told it failed, and three hours later `ach.settled` arrives for it. The money is real and it is ours to account for. Two tempting answers, both rejected:

- *Ignore it.* Now the bank's books and ours disagree by the amount, permanently, and 11 finds an unmatched credit every night forever.
- *Credit the user automatically.* An out-of-band event now moves money into a wallet with no live saga, no risk assessment, and no idempotency envelope. That is a mechanism worth attacking.

The answer: **park the event, post nothing, open a break.** The funds are already sitting in `funding_clearing`, so the ledger is internally consistent; what is missing is the decision about where they belong, and that decision is 11's and finance-ops', made once, with a human on it. The simplification is deliberate: v1 never auto-resolves a post-terminal webhook. **Upgrade trigger:** once 11 reports a stable auto-match rate, promote the unambiguous shape (exact amount, exact `rail_reference`, saga terminal < 24 h, user not frozen) to an automatic credit and keep everything else on the human path.

### 6.7 PAN safety on the inbound edge

Non-negotiable #8 is "no PAN anywhere, at schema level." 04's schema test covers 04's columns. This split introduces the one place a card network's bytes enter our database, so it gets its own control:

- **The raw body is never stored.** `webhook_events` keeps `body_sha256`, the signature header, and an allow-listed set of parsed fields (`eventId`, `type`, `reference`, `occurredAt`, `returnCode`, `amountCents`). A `jsonb` column holding whatever a provider felt like sending is a PAN column waiting to happen.
- **Ingest scans for PAN shape** — any 13–19 digit run that passes Luhn — and rejects with `422 pan_shaped_content` plus an alarm. A card network should never send one; if one appears that is an incident, not a payload to store and think about later.
- **Upgrade trigger for raw-body retention:** if a provider ever disputes a signature outcome, add a separate KMS-encrypted 7-day-TTL body table, kept out of the main schema.

### 6.8 Merchant payout (07's inbound contract)

`startPayoutSaga` runs the cash-out machine with `kind = 'merchant_payout'`, `source_account_id = <merchant_payout account>`, `destination_account_id = payout_clearing`. Differences from a consumer cash-out: no `requireKycApproved` (07 owns KYB), the risk gate gets a merchant principal, and the daily limit is 07's. Everything else — hold, submit, post pending, settle, return, indeterminate protocol — is the same code path. **07 does not get its own saga.** One machine, one set of failure modes, one set of tests.

---

## 7. Events

All published via `enqueueEvent(tx, …)` inside the transaction that caused them (non-negotiable #6). Delivery is at-least-once; consumers dedupe on `event_id`.

| Event | Emitted on | Payload | Consumers |
|---|---|---|---|
| `topup.initiated` | T1 | `{ sagaId, txnId: null, userId, amountCents, fundingSourceId, refId }` | 06 (async scorer), 09, 13 |
| `topup.pending` | T7 | `{ sagaId, txnId, userId, amountCents, refId, pendingBalanceCents }` | 09 (history + push), 11 |
| `topup.settled` | T8 | `{ sagaId, txnId, userId, amountCents, refId, availableBalanceCents }` | 09, 11, 06 |
| `topup.failed` | T16 | `{ sagaId, userId, amountCents, reasonCode }` | 09, 06 |
| `topup.returned` | T16 | `{ sagaId, txnId, userId, amountCents, returnCode, reversalRefId }` | 09, 10, 11, 06 |
| `topup.abandoned_indeterminate` | T15 | `{ sagaId, userId, amountCents, railIdempotencyKey }` | 11 (watch for a late credit), 13 |
| `cashout.initiated` | C1 | `{ sagaId, userId, amountCents, fundingSourceId, refId }` | 06, 09, 13 |
| `cashout.pending` | C7 | `{ sagaId, txnId, userId, amountCents, refId, availableBalanceCents }` | 09, 11 |
| `cashout.settled` | C8 | `{ sagaId, txnId, userId, amountCents, refId }` | 09, 11, 06 |
| `cashout.failed` | C4→T16 | `{ sagaId, userId, amountCents, reasonCode }` | 09, 06 |
| `cashout.returned` | C9/C10 | `{ sagaId, txnId, userId, amountCents, returnCode, reversalRefId }` | 09, 10, 11 |
| `card.chargeback.opened` | T11 | `{ sagaId, txnId, refId, userId, amountCents, reasonCode, openedAt }` | **10 (owns what happens next)**, 09, 06 |
| `wallet.overdrawn` | T10 | `{ userId, walletAccountId, balanceCents, causeRefId }` | **10 (collection / freeze)**, 09, 13 |
| `saga.needs_operator` | T17, C12 | `{ sagaId, kind, status, amountCents, indeterminateSince, lastErrorCode }` | 11 (break queue), 13 (alarm) |
| `rail.event.received` | §6.6 step 7 | `{ provider, providerEventId, eventType, sagaId }` | 05's own outbox consumer, 13 |
| `saga.resolved_by_operator` | C13/C14 | `{ sagaId, resolution, actorId, note }` | 13 (audit), 09 |

`rail.event.received` is 05 consuming its own event. That is intentional: it keeps the webhook receiver and the applier on the same at-least-once delivery machinery as everything else, instead of inventing a second, less-tested path for the one flow where correctness matters most.

---

## 8. Failure modes

| # | Failure | What actually happens | Why the ledger stays right |
|---|---|---|---|
| 1 | **Rail call times out** | 6 retries on the same `railIdemKey` (~60 s). Still nothing → `rail_indeterminate`, probe schedule, then §6.5's per-flow tie-break: auto-abandon a top-up at 15 min, escalate a cash-out to a human at 24 h with the hold retained. | A timeout is never read as a failure. The only automatic compensation is the one that cannot enable a double-spend. |
| 2 | **Rail returns after compensation already ran** | Webhook lands on a terminal saga → `webhook_events.status = 'parked'`, `ignore_reason = 'saga_terminal'`, `202` to the provider, finance-ops break opened. No entries posted. | The funds sit in `funding_clearing` / `payout_clearing`, which is where an unallocated amount belongs. Nothing is lost; something is *unassigned*, and 11's break queue is the mechanism for assigning it. |
| 3 | **Duplicate webhook** | `INSERT … ON CONFLICT (provider, provider_event_id) DO NOTHING` returns 0 rows → `200 {"duplicate":true}`. If the first copy is still `processing`, `409` and the provider retries. | The dedupe key is a primary key, not a cache. Two receivers racing the identical retry: one inserts, one conflicts, the constraint arbitrates. |
| 4 | **Out-of-order webhook** | `outcome_rank ≤ saga.rail_outcome_rank` → recorded, `ignore_reason = 'stale_rank'`, `200`. A `returned` (30) after a `settled` (20) applies normally — returns legitimately follow settlement. A `settled` (20) after a `returned` (30) is ignored **and** opens a break: that is a rail contradicting itself, not a reorder. | The saga only ever moves forward through the lattice, so replaying history in any order converges on the same terminal state. |
| 5 | **Crash between hold and rail call** | Saga committed as `reserved` with `next_attempt_at` set. The dead worker's absence is invisible; the next poller tick claims the row, `decideNextAction` sees `reserve` succeeded and no `submit_rail` success, and returns `run: submit_rail`. | The hold is durable. The money was already not spendable twice before the crash, and stays that way. |
| 6 | **Crash between rail success and settle** | Two sub-cases, both safe. (a) Crash *before* the outcome was recorded: the `submit_rail` row is stuck at `started`; the poller opens attempt N+1 with the *same* `railIdemKey`, the rail replays its original answer, the outcome is recorded. (b) Crash *after* the outcome was recorded but before `post_pending`: the saga is `rail_submitted`, `decideNextAction` returns `run: post_pending`, `settleHold` runs. | Money exists in exactly one of two places at every instant: the hold, or the posted legs. `settleHold` moves it between them atomically, and `sse_one_success_uq` means it moves once. |
| 7 | **Two workers claim the same saga** | `FOR UPDATE SKIP LOCKED` gives the row to one. If both somehow reach the step-claim insert, `sse_attempt_uq` rejects the loser. If both reach the rail, `railIdemKey` collapses them into one submission and `sse_one_success_uq` records one success. | Three independent guards, at three layers. Any one failing is caught by the next. |
| 8 | **Duplicate `POST /v1/topups`, same `Idempotency-Key`, concurrent** | 01's `processing`-first protocol: first request writes the key and proceeds, second sees `processing` and gets `409 request_still_processing` (M3). Exactly one saga, exactly one hold. | The key is written before ledger work, not after. That ordering is the entire mechanism. |
| 9 | **ACH return on a top-up the user already spent** | `compensate_reverse` posts debit `user_wallet` / credit `funding_clearing` in `settled`, with `reverses_ref_id`. The wallet goes negative. `wallet.overdrawn` fires; 10 opens collection and may freeze. | `postEntries` does not assert availability (contract §3.5 #4). The alternative — refusing the reversal — is a ledger declining to record something that already happened in the real world. |
| 10 | **Hold expires mid-saga** | Cannot happen silently: 02's sweeper skips holds whose `saga_id` is non-terminal (contract §3.5 #6), and 05 extends `expires_at` when it comes within 10 minutes (T18). If it *does* happen, the saga finds `holdId` released, refuses to `settleHold`, and parks at `needs_operator`. | Loud over silent. A missing hold is never treated as "the money must have been fine." |
| 11 | **Risk gate times out** (06 exceeds 50 ms) | Fail **closed** for money movement: `403 risk_blocked` with `reason: 'risk_gate_unavailable'`. No saga, no hold. | M5's budget is a hard budget. A wallet that cannot screen a transaction does not process it. This is the degradation ladder's "read-only" rung arriving early for one endpoint. |
| 12 | **Signature secret rotated mid-flight** | Verification tries the current and previous secret, both constant-time, for a 24 h overlap window. Only after both fail is it `401`. | Rotation is not an outage. Rejecting a legitimate settlement webhook is worse than a 24 h key overlap. |
| 13 | **Webhook for an unknown `rail_reference`** | `202`, `status = 'parked'`, `ignore_reason = 'unknown_reference'`, break opened. Never `404`. | A `404` teaches the provider to retry an event we already durably hold — the worst of both worlds. |
| 14 | **`post_pending` fails repeatedly** (5×) | `needs_operator`. **Never auto-compensate here.** | The rail already accepted the submission. Compensating a saga whose external half succeeded is exactly the double-move this design exists to prevent. |
| 15 | **Rail rejects with a retryable code after acceptance** | Treated as `ach.returned` with that R-code: rank 30, `compensate_reverse`. The user may retry with a **new** `Idempotency-Key`; 05 never auto-resubmits a returned transfer. | Auto-resubmission is a loop that a single bad account number turns into a daily fee. |
| 16 | **Postgres unavailable** | `POST /v1/topups` and `/v1/withdrawals` return `503`. Webhooks return `500`, which providers retry — and that retry is safe, because dedupe is on the provider's event ID, which does not expire. The worker backs off. | Degradation ladder (§9 of requirements): money movement blocks before reads do, and no acknowledged write is ever lost (N2) because none was acknowledged. |

---

## 9. Test plan

TDD, Vitest, integration against the live Compose stack (Postgres `55433`, LocalStack `54567`, Redis `56380`). No mocked database anywhere — a `SERIALIZABLE` interaction tested against a mock tests the mock. The rails are 04's **drivable `Simulated`** implementations on a controllable clock, which is the only reason most of this is testable at all.

### 9.1 State machine — unit, pure

`packages/money-movement/test/decide-next-action.test.ts`

- Table-driven case for **every row in §6.3 and §6.4**, asserting the returned `NextAction`.
- Identical action when called twice with the same inputs (purity).
- `park` for any `(status, steps)` combination not covered by the tables — an unreachable-state assertion that fails loudly if a transition is added without a rule.

### 9.2 Top-up — integration

`packages/money-movement/test/topup.integration.test.ts`

- `settles a bank top-up end to end` — simulator driven to `settle`; asserts legs `pending_settlement` → `settled`, `pendingCents` → `availableCents`, `transactions.status = 'completed'`, both events emitted.
- `holds funds in pending until the settlement webhook arrives` — after `post_pending`, `getBalance` shows `pendingCents = amount`, `availableCents` unchanged.
- `compensates a declined ACH pull` — simulator `fail`; asserts `releaseHold`, zero ledger entries for the `ref_id`, saga `failed`.
- `reverses a top-up returned with R01 before settlement` — asserts original legs `released`, reversing legs `settled` with `reverses_ref_id`, saga `returned`.
- `reverses a top-up returned at T+2 after settlement, overdrawing the wallet` — clock advanced 2 days, user spends the balance first; asserts wallet negative, `wallet.overdrawn` emitted, originals still `settled`.
- `settles a card top-up in one authorize-and-capture step` — `CardRail` driven `authorize` → `capture` → `settle`.
- `compensates a declined card top-up` — `CardRail` driven `decline`.
- `emits card.chargeback.opened without posting entries` — clock advanced 45 days; asserts event emitted with `txnId` and `refId`, ledger byte-identical before and after.
- `abandons an indeterminate top-up after 15 minutes` — simulator `timeout` forever; clock advanced; asserts hold released, saga `failed`, `topup.abandoned_indeterminate` emitted.
- `parks a late settlement for an abandoned top-up` — continues the previous test, then drives `settle`; asserts `webhook_events.status = 'parked'`, break opened, ledger untouched.

### 9.3 Cash-out — integration

`packages/money-movement/test/cashout.integration.test.ts`

- `settles a cash-out end to end`.
- `rejects a cash-out exceeding available balance with 422 insufficient_funds` — synchronous, no saga row created.
- `does not count an in-flight cash-out as pending` — asserts `availableCents` dropped and `pendingCents` is 0.
- `compensates a rejected ACH push` — funds return to `available`.
- `credits the wallet back on an R-code return before settlement`.
- `credits the wallet back on a late return at T+2 after settlement` — asserts the wallet is never negative.
- `escalates an indeterminate cash-out to needs_operator after 24 hours` — asserts hold **still held**, `expires_at` extended past `deadline_at`, `saga.needs_operator` emitted, `available` still reduced.
- `resumes an indeterminate cash-out on force_settle` and `compensates on force_compensate` — both assert an attributed audit record.
- `runs a merchant payout on the identical machine` — `startPayoutSaga` against a `merchant_payout` account; asserts the same transition sequence and no consumer-KYC call.

### 9.4 Idempotency and concurrency — genuinely concurrent

`packages/money-movement/test/idempotency.concurrency.test.ts` — every case uses `Promise.all`, never sequential calls in a suggestive order.

- `two concurrent POST /v1/topups with the same Idempotency-Key create exactly one saga` — `Promise.all` of two identical requests; asserts one `money_sagas` row, one hold, one `409 request_still_processing`.
- `two concurrent workers advance a saga exactly once` — `Promise.all([executeStep(s,'submit_rail'), executeStep(s,'submit_rail')])`; asserts exactly one `saga_step_executions` row with `status='succeeded'` and exactly one rail submission recorded by the simulator.
- `ten concurrent workers on ten sagas produce ten submissions, not more` — `Promise.all` of 10 `runDueSagas` ticks; asserts the simulator's submission count is exactly 10.
- `two concurrent deliveries of the same webhook apply once` — `Promise.all` of two identical `POST /webhooks/ach-settlement`; asserts one `applied`, one `duplicate`/`409`, and one settlement transition.
- `a retried step with a drifting request payload fails to needs_operator` — mutates the step input between attempts; asserts the `request_hash` mismatch parks the saga.
- `concurrent cash-outs against one wallet cannot overdraw it` — `Promise.all` of N withdrawals each worth more than half the balance; asserts exactly one succeeds and the ledger sums to the right number.

### 9.5 Crash recovery — integration

`packages/money-movement/test/crash-recovery.integration.test.ts` — each test kills the worker at a named point (an injected fault, not a mocked function), then runs a fresh `runDueSagas` and asserts the terminal state and the ledger.

- `resumes after a crash between placeHold and the rail call`.
- `resumes after a crash between the rail call and recording its outcome` — asserts the simulator saw the *same* idempotency key and performed **one** submission.
- `resumes after a crash between recording rail success and post_pending`.
- `resumes after a crash between post_pending and the settlement webhook`.
- `resumes after a crash mid-compensation` — asserts exactly one set of reversing legs.
- `sums every ledger entry to zero after every crash scenario` — N1, run as an assertion at the end of each of the above.

### 9.6 Webhooks — integration

`packages/money-movement/test/webhooks.integration.test.ts`

- `rejects an unsigned webhook with 401 and touches no table` — asserts row counts unchanged in `ledger_entries`, `money_sagas`, `webhook_events`.
- `rejects a tampered body with 401` — valid signature over different bytes.
- `rejects a replayed body outside the 300 s skew window with 401`.
- `accepts a body signed with the previous secret during rotation overlap`.
- `verifies against raw bytes, not a re-serialization` — body with reordered keys and non-canonical whitespace still verifies.
- `dedupes on the provider event ID across two different HTTP requests`.
- `returns 409 while the first copy is still processing`.
- `ignores a stale-rank settled event arriving after a returned event, and opens a break`.
- `applies a returned event arriving after a settled event`.
- `parks a webhook whose rail_reference matches no saga with 202`.
- `rejects a payload containing a Luhn-valid 13–19 digit run with 422` — and asserts nothing was written.
- `never stores the raw body` — schema assertion that `webhook_events` has no column capable of holding it.

### 9.7 Ledger invariants — integration

`packages/money-movement/test/ledger-invariants.integration.test.ts`

- `every ref_id this split creates sums to zero` — across all of §9.2–9.5's scenarios.
- `no UPDATE ever touches a money-bearing column` — attempts one; asserts 02's trigger raises.
- `a state advance from settled back to pending_settlement is rejected` — forward-only.
- `the balance cache equals the resum of entries after every scenario` — the same check 11 runs nightly, run per test.

---

## 10. Definition of done

1. `POST /v1/topups` and `POST /v1/withdrawals` exist, are idempotent via 01's `processing`-first middleware, and return `202` having reserved funds and called no rail on the request thread.
2. `GET /v1/topups/:id` and `GET /v1/withdrawals/:id` return the projected status from §5.3.
3. `money_sagas`, `saga_step_executions`, and `webhook_events` exist as SQL migrations with every constraint and index in §3, including `sse_one_success_uq` and `webhook_events`' composite primary key.
4. `decideNextAction` is pure, exhaustive over §6.3 and §6.4, and covered by a table-driven test per transition.
5. Both flows survive every drivable failure mode of `BankRail` and `CardRail` — settle, fail, timeout, return with an R-code, settle late at T+2, authorize, decline, capture, chargeback — with the ledger summing to zero after each.
6. The indeterminate protocol is implemented per §6.5, with the top-up/cash-out asymmetry tested: a top-up auto-abandons at 15 minutes, a cash-out escalates at 24 hours with its hold intact.
7. Both webhooks verify the signature over raw bytes **before** any parse, lookup, or ledger touch, and a test asserts an unsigned call leaves every table byte-identical.
8. Webhook dedupe is on `(provider, provider_event_id)` as a primary key, proven by a `Promise.all` double-delivery test.
9. Out-of-order and post-terminal webhooks are handled per §6.6 — ranked, recorded, parked, never silently dropped.
10. Every crash point in §8 rows 5, 6, and 10 has a test that kills the worker there and asserts correct resumption with exactly one rail submission.
11. Forward legs are created in `pending_settlement` and advance to `settled`, with a fixture 11 can consume unchanged.
12. A returned top-up on a spent balance overdraws the wallet, posts reversing entries with `reverses_ref_id`, and emits `wallet.overdrawn`.
13. `startPayoutSaga` runs the cash-out machine for 07 with no duplicated state machine, and `card.chargeback.opened` is emitted with `txnId` and `refId` while posting no entries.
14. No column in this split can hold a PAN; the ingest scan rejects PAN-shaped payloads; a schema test asserts both.
15. Every event is emitted via `enqueueEvent(tx, …)` inside the causing transaction — asserted by a test that rolls back and finds no event.
16. Local and cloud differ only by `AWS_ENDPOINT_URL`; no `NODE_ENV` branch, and no reference to AWS Step Functions anywhere in the split (D3).

---

## 11. Open questions for the plan

1. **04's rail method signatures.** §3.6 states the capabilities 05 needs — a caller-supplied idempotency key on every submission, a `getStatus(idempotencyKey)` probe, and a distinguishable `rejected(code)` versus timeout. If 04 lands a different shape, the plan must decide whether 04 adjusts or 05 adds an adapter. The adapter is the fallback, not the default: a rail that cannot be probed by our own key makes §6.5 unimplementable, and that is a 04 problem, not a 05 workaround.
2. **02's agreement to §3.5.** Six contracts, all load-bearing, none inferable from the signatures alone. The two that will bite hardest if 02 disagrees are #1 (a forward-only `state` advance being allowlisted by the immutability trigger) and #3 (`settleHold` posting `pending_settlement` when the hold carries a `saga_id`). Settle both before planning either split.
3. **06's `assess(ctx)` field names.** 05 supplies the fields in §3.6; the exact keys are 06's to name.
4. **Where the finance-ops break row lives.** 05 opens breaks for parked webhooks, indeterminate escalations, and rail self-contradictions. 11 owns `reconciliation_breaks`. The plan should decide whether 05 writes that table directly or emits `saga.needs_operator` and lets 11 materialize the row. Emitting is cleaner and is the recommendation; writing directly is one fewer hop if 11 slips.
5. **The 15-minute top-up abandon window** is an intuition, not a measurement (§6.5). Ship it, instrument it, and replace it with 11's observed p99 once a month of data exists.
