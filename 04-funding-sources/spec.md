# Split 04 — Funding Sources

**Requirements owned:** F2 (link a bank account and a debit/credit card), M6 (PCI-DSS scope minimized to SAQ-A, enforced at schema level and verified by a test).

**Depends on:** 01 (`Money`, `withTransaction`, `enqueueEvent`, `Principal`, `idempotent()`, config, AWS SDK clients, migration runner) · 03 (`requireKycApproved(userId)` — linking is blocked until KYC is approved).

**Consumed by:** 05 (`BankRail`, `CardRail`, `FundingSourceReader`, webhook payloads + signature verifier) · 07 (`BankRail.credit` for merchant payouts) · 10 (chargeback events and the `rail_operations` row a chargeback anchors to) · 11 (the three settlement files, byte-for-byte).

---

## 1. Purpose

**F2.** A user links a bank account or a card. The system stores an opaque token reference, a brand, and a last4 — nothing else, ever. There is no column in this database that could hold a primary account number, and this split ships the test that proves it rather than a policy document that claims it (M6). The platform's entire PCI-DSS posture is decided here, by what the schema will physically accept.

**The rails.** `BankRail` and `CardRail` are the boundary to two networks that will never join a database transaction. This split defines those interfaces, a `Log` implementation, and a **drivable `Simulated` implementation** commandable into every failure the real networks produce: an ACH return with an R-code three days after the money looked available, a card chargeback sixty days after the sale, a settlement arriving T+2 when the ledger expected T+1, a submit that times out with the operation in an unknown state.

Splits 05, 10 and 11 exist to handle exactly those cases; a stub that always succeeds would leave saga compensation, dispute intake and reconciliation-break routing untested. The simulators are the test fixture for half the project, so their control surface is specified with the same precision as a public API, and both run on a **controllable clock** that makes a T+2 settlement or a 60-day chargeback a millisecond test. They also emit settlement files in their networks' real shapes; split 11 ingests those files as its only input, so §4.6 is a contract between 04 and 11, pinned field by field.

---

## 2. Scope

### In scope

- `funding_sources` and its `fs_*` identity; token-reference-only storage; ownership; status machine. Bank linking with instant and micro-deposit verification, and the state a source sits in meanwhile. Card linking by processor-token exchange.
- `BankRail` / `CardRail`, their `Log` and drivable `Simulated` implementations with full control surfaces, and `rail_operations` — the durable record of every external call and the anchor row 05, 07, 10 and 11 all reference.
- `Clock`, `SystemClock`, `TestClock`, and the cross-process advance protocol.
- Settlement-file generation: NACHA return file (94-char fixed width), ACH settlement report (CSV), card settlement report (CSV) → S3, catalogued in `settlement_files`.
- Webhook **payload schemas and signature format**, plus the shared `verifyRailSignature` 05 uses.
- The no-PAN schema test, the runtime `panGuard()` filter, the log redactor.
- HTTP: `POST/GET/DELETE /v1/funding-sources`, `POST /v1/funding-sources/:id/verify`.

### Out of scope (and which split owns it instead)

| Excluded | Owner |
|---|---|
| Ledger entries for top-up and cash-out; holds; compensation | 05 (posting through 02) |
| Saga state machine and step orchestration | 05 |
| The webhook **endpoints** `/webhooks/ach-settlement` and `/webhooks/card-network` — handler, dedupe, signature check | 05 (04 supplies the payload schema, signer, verifier) |
| Matching settlement files against `pending_settlement`; break queue | 11 |
| Dispute lifecycle once a chargeback lands | 10 |
| Merchant payout batching and scheduling (04 supplies `BankRail.credit`) | 07 |
| Risk scoring of link attempts, card-testing velocity | 06 (04 emits `funding_source.link_attempted`) |
| KYC status, documents, approval state machine | 03 |
| Idempotency middleware and `IdempotencyKeys` | 01 |
| Client-side card-entry component | Nobody — X8, and by design it is the entire PCI cardholder-data environment |

---

## 3. Data model

Migration `infra/migrations/0040_funding_sources.sql`. All tables in `public`; the no-PAN test walks every table in the database, not only these.

### 3.1 PAN-hostile primitives

```sql
-- Every opaque provider token in the system uses this domain. A bare PAN is not a legal
-- value: an alphabetic prefix, an underscore, and 8+ more characters are required. The
-- no-PAN test asserts every column named '%token%' or '%_ref' uses this domain.
CREATE DOMAIN token_ref AS text
  CONSTRAINT token_ref_shape CHECK (VALUE ~ '^[a-z][a-z0-9]{1,11}_[A-Za-z0-9_-]{8,120}$');
-- A run of 13-19 digits with optional single spaces or hyphens. Used by the CHECK on the
-- one jsonb column this split owns, and by the test-time sweep (which adds Luhn validity).
CREATE FUNCTION contains_pan_like(t text) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT t ~ '(^|[^0-9])([0-9][ -]?){12}[0-9]([ -]?[0-9]){0,6}([^0-9]|$)' $$;
```

### 3.2 `funding_sources`

```sql
CREATE TABLE funding_sources (
  id                  text        PRIMARY KEY CHECK (id ~ '^fs_[0-9a-hjkmnp-tv-z]{26}$'),
  user_id             text        NOT NULL,
  kind                text        NOT NULL CHECK (kind IN ('bank','card')),
  provider            text        NOT NULL CHECK (provider IN ('aggregator','card_processor')),
  provider_token      token_ref   NOT NULL,
  card_brand          text        CHECK (card_brand IN ('visa','mastercard','amex','discover')),
  bank_account_type   text        CHECK (bank_account_type IN ('checking','savings')),
  institution_name    varchar(64),
  rdfi_routing        char(9)     CHECK (rdfi_routing ~ '^[0-9]{9}$'),
  last4               char(4)     NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  exp_month           smallint    CHECK (exp_month BETWEEN 1 AND 12),
  exp_year            smallint    CHECK (exp_year BETWEEN 2000 AND 2100),
  status              text        NOT NULL CHECK (status IN
                        ('pending_verification','active','verification_failed','suspended','unlinked')),
  verification_method text        NOT NULL CHECK (verification_method IN ('none','instant','micro_deposit')),
  verified_at         timestamptz,
  unlinked_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fs_card_shape CHECK (kind <> 'card' OR (
    card_brand IS NOT NULL AND exp_month IS NOT NULL AND exp_year IS NOT NULL
    AND bank_account_type IS NULL AND rdfi_routing IS NULL
    AND verification_method = 'none' AND provider = 'card_processor')),
  CONSTRAINT fs_bank_shape CHECK (kind <> 'bank' OR (
    bank_account_type IS NOT NULL AND institution_name IS NOT NULL AND rdfi_routing IS NOT NULL
    AND card_brand IS NULL AND exp_month IS NULL AND exp_year IS NULL
    AND verification_method IN ('instant','micro_deposit') AND provider = 'aggregator')),
  CONSTRAINT fs_active_verified  CHECK (status <> 'active'   OR verified_at IS NOT NULL),
  CONSTRAINT fs_unlinked_stamped CHECK (status <> 'unlinked' OR unlinked_at IS NOT NULL)
);
-- One live link per (user, token). Re-linking an unlinked source yields a NEW fs_* row,
-- because 10 and 11 must still resolve the old one.
CREATE UNIQUE INDEX fs_unique_live_token ON funding_sources (user_id, provider_token)
  WHERE status <> 'unlinked';
CREATE INDEX fs_by_user ON funding_sources (user_id, created_at DESC) WHERE status <> 'unlinked';
```

`rdfi_routing` is the institution's ABA routing number — a public directory identifier. The **account** number is the sensitive half and this system never receives it; the aggregator holds it behind `provider_token`. `char(9)` cannot hold a PAN; `token_ref` will not accept one. `last4` is `char(4)`: fixed width four is the cheapest possible proof the column is not a truncation of something longer.

### 3.3 `funding_source_verifications`

```sql
CREATE TABLE funding_source_verifications (
  id                    text        PRIMARY KEY CHECK (id ~ '^fsv_[0-9a-hjkmnp-tv-z]{26}$'),
  funding_source_id     text        NOT NULL REFERENCES funding_sources(id),
  method                text        NOT NULL CHECK (method = 'micro_deposit'),
  amount1_cents         smallint    NOT NULL CHECK (amount1_cents BETWEEN 1 AND 99),
  amount2_cents         smallint    NOT NULL CHECK (amount2_cents BETWEEN 1 AND 99),
  attempts              smallint    NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  status                text        NOT NULL CHECK (status IN
                          ('awaiting_deposit','awaiting_amounts','verified','failed','expired')),
  deposits_delivered_at timestamptz,
  expires_at            timestamptz NOT NULL,
  verified_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fsv_delivered CHECK (status <> 'awaiting_amounts' OR deposits_delivered_at IS NOT NULL)
);
CREATE UNIQUE INDEX fsv_one_open_per_fs ON funding_source_verifications (funding_source_id)
  WHERE status IN ('awaiting_deposit','awaiting_amounts');
```

Amounts are stored in cleartext. **Deliberate simplification:** 1–99 cents twice is ~13 bits of entropy, so hashing buys nothing the three-attempt cap does not already buy, and cleartext lets the simulator's control surface read them instead of inventing a side channel. **Upgrade trigger:** the first caller other than the account owner (support tooling, an ops script) — then the amounts move behind a one-way hash and the control surface keeps the pre-image in a test-only map.

### 3.4 `rail_operations`

The rail's own book of record: one row per external call, created inside the caller's transaction, surviving unlink, and joined by 05 (saga steps), 10 (chargebacks) and 11 (settlement matching).

```sql
CREATE TABLE rail_operations (
  id                       text        PRIMARY KEY CHECK (id ~ '^rop_[0-9a-hjkmnp-tv-z]{26}$'),
  rail                     text        NOT NULL CHECK (rail IN ('bank','card')),
  kind                     text        NOT NULL CHECK (kind IN ('ach_debit','ach_credit',
                             'micro_deposit','card_auth','card_capture','card_refund')),
  funding_source_id        text        NOT NULL REFERENCES funding_sources(id),
  user_id                  text        NOT NULL,
  ref_id                   text,        -- 02's causal group; NULL for micro-deposits (no legs)
  rail_idempotency_key     varchar(80) NOT NULL,
  amount_cents             bigint      NOT NULL CHECK (amount_cents > 0),
  currency                 char(3)     NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  status                   text        NOT NULL CHECK (status IN ('created','submitted',
                             'submitted_unknown','authorized','declined','captured','settled',
                             'returned','charged_back','failed','voided','canceled')),
  token_ref                token_ref   NOT NULL,   -- frozen at submit; survives unlink
  last4                    char(4)     NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  trace_number             char(15)    CHECK (trace_number ~ '^[0-9]{15}$'),
  sec_code                 char(3)     CHECK (sec_code IN ('PPD','WEB','CCD')),
  transaction_code         char(2)     CHECK (transaction_code IN ('22','27','32','37')),
  rdfi_routing             char(9)     CHECK (rdfi_routing ~ '^[0-9]{9}$'),
  effective_date           date,
  expected_settlement_date date,
  return_code              char(3)     CHECK (return_code ~ '^R[0-9]{2}$'),
  network_reference_id     varchar(24),
  auth_code                varchar(8),
  chargeback_reason_code   varchar(4),
  submitted_at             timestamptz,
  settled_at               timestamptz,
  terminal_at              timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rop_bank_shape CHECK (rail <> 'bank' OR
    (sec_code IS NOT NULL AND transaction_code IS NOT NULL AND rdfi_routing IS NOT NULL)),
  CONSTRAINT rop_card_shape CHECK (rail <> 'card' OR
    (sec_code IS NULL AND transaction_code IS NULL AND trace_number IS NULL)),
  CONSTRAINT rop_returned_has_code CHECK (status <> 'returned' OR return_code IS NOT NULL)
);
-- Idempotent submission: 05 retries steps, the second call finds this row and returns it.
CREATE UNIQUE INDEX rop_idem  ON rail_operations (rail, rail_idempotency_key);
CREATE UNIQUE INDEX rop_trace ON rail_operations (trace_number)         WHERE trace_number IS NOT NULL;
CREATE UNIQUE INDEX rop_nref  ON rail_operations (network_reference_id) WHERE network_reference_id IS NOT NULL;
CREATE INDEX rop_open ON rail_operations (rail, status)
  WHERE status NOT IN ('settled','returned','failed','voided','canceled','declined');
CREATE INDEX rop_by_ref  ON rail_operations (ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX rop_by_date ON rail_operations (rail, expected_settlement_date);
CREATE INDEX rop_by_fs   ON rail_operations (funding_source_id, created_at DESC);
```

### 3.5 `rail_operation_events`, `settlement_files`

```sql
-- Append-only. Keyed by the provider's own event ID — the same key 05 dedupes its webhook
-- handler on, so a replayed webhook is a no-op on both sides.
CREATE TABLE rail_operation_events (
  id                bigserial   PRIMARY KEY,
  rail_op_id        text        NOT NULL REFERENCES rail_operations(id),
  provider_event_id varchar(64) NOT NULL,
  event_type        varchar(48) NOT NULL,
  occurred_at       timestamptz NOT NULL,   -- rail clock time, not wall time
  payload           jsonb       NOT NULL,
  recorded_at       timestamptz NOT NULL DEFAULT now(),
  -- The only jsonb column this split owns, so it carries its own PAN guard. Trace and
  -- network-reference keys are excluded because they are legitimately 13-19 digits; the
  -- schema test asserts this exclusion list matches the declared payload types.
  CONSTRAINT roe_no_pan CHECK (NOT contains_pan_like(
    (payload - 'traceNumber' - 'originalTraceNumber'
             - 'networkReferenceId' - 'originalNetworkReferenceId')::text))
);
CREATE UNIQUE INDEX roe_provider_event ON rail_operation_events (provider_event_id);
CREATE INDEX roe_by_op ON rail_operation_events (rail_op_id, occurred_at);

CREATE TABLE settlement_files (
  id                 text        PRIMARY KEY CHECK (id ~ '^sfl_[0-9a-hjkmnp-tv-z]{26}$'),
  rail               text        NOT NULL CHECK (rail IN ('bank','card')),
  file_type          text        NOT NULL CHECK (file_type IN
                       ('nacha_return','ach_settlement','card_settlement')),
  business_date      date        NOT NULL,
  sequence           smallint    NOT NULL DEFAULT 1 CHECK (sequence >= 1),
  s3_bucket          varchar(63) NOT NULL,
  s3_key             varchar(512) NOT NULL,
  record_count       integer     NOT NULL CHECK (record_count >= 0),
  total_debit_cents  bigint      NOT NULL DEFAULT 0 CHECK (total_debit_cents  >= 0),
  total_credit_cents bigint      NOT NULL DEFAULT 0 CHECK (total_credit_cents >= 0),
  sha256             char(64)    NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  sealed_at          timestamptz NOT NULL,
  generated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sfl_unique ON settlement_files (rail, file_type, business_date, sequence);
CREATE UNIQUE INDEX sfl_key    ON settlement_files (s3_bucket, s3_key);
CREATE INDEX sfl_by_date ON settlement_files (business_date, file_type);
```

`rail_operation_events.payload` is a **flat** object — no nesting. The schema test asserts flatness, because `payload - 'key'` removes only top-level keys and a nested PAN would slip the guard.

### 3.6 Simulator state

Simulator state lives in Postgres, not process memory: integration tests run against the live Compose stack, where the test runner, the API service and the pump are three processes that must agree on what the rail was told to do and what time it is.

```sql
CREATE TABLE sim_clock (
  id             boolean     PRIMARY KEY DEFAULT true CHECK (id),
  offset_ms      bigint      NOT NULL DEFAULT 0,
  frozen_at      timestamptz,
  pump_watermark timestamptz NOT NULL DEFAULT '-infinity',
  updated_at     timestamptz NOT NULL DEFAULT now()
);
INSERT INTO sim_clock (id) VALUES (true);

CREATE TABLE sim_rail_programs (
  id             bigserial   PRIMARY KEY,
  rail           text        NOT NULL CHECK (rail IN ('bank','card')),
  scope          text        NOT NULL CHECK (scope IN ('default','funding_source','rail_op','amount')),
  selector_value varchar(64),
  program        jsonb       NOT NULL,
  consumed_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT srp_selector CHECK ((scope = 'default') = (selector_value IS NULL))
);
CREATE UNIQUE INDEX srp_default ON sim_rail_programs (rail) WHERE scope = 'default';
CREATE INDEX srp_lookup ON sim_rail_programs (rail, scope, selector_value) WHERE consumed_at IS NULL;

CREATE TABLE sim_rail_events (
  id         bigserial   PRIMARY KEY,
  rail       text        NOT NULL CHECK (rail IN ('bank','card')),
  rail_op_id text        NOT NULL REFERENCES rail_operations(id),
  fire_at    timestamptz NOT NULL,
  kind       text        NOT NULL CHECK (kind IN ('settle','return','fail',
                 'micro_deposit_delivered','card_capture','card_settle','chargeback')),
  payload    jsonb       NOT NULL,
  attempts   smallint    NOT NULL DEFAULT 0,
  fired_at   timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sre_due ON sim_rail_events (fire_at) WHERE fired_at IS NULL;
```

**Selector precedence, pinned:** `rail_op` › `amount` › `funding_source` › `default`. Within a scope the oldest unconsumed program wins and is stamped `consumed_at` when it fires, so `program()` reads as "the next matching operation behaves like this". `setDefaultOutcome` is never consumed.

---

## 4. Public interface

Package `packages/rails` → `@app/rails`, three entry points. Service `services/funding-sources` is the HTTP edge for §5 and nothing else.

| Entry point | Contents | Importable by |
|---|---|---|
| `@app/rails` | Interfaces, types, `Log*` impls, settlement writers, `verifyRailSignature`, `panGuard`, `SystemClock`, `FundingSourceReader` | anyone |
| `@app/rails/sim` | `SimulatedBankRail`, `SimulatedCardRail`, `TestClock`, the pump | composition roots only — lint-enforced |
| `@app/rails/control` | `SimControl` — the test-facing driver | test files only |

### 4.1 Clock

```ts
export interface Clock {
  now(): Promise<Date>;
  businessDate(): Promise<string>;              // 'YYYY-MM-DD' in America/New_York
}
export interface ControllableClock extends Clock {
  /** Advance, then block until every simulator event due at the new time has fired. */
  advance(by: Duration): Promise<void>;
  setTo(t: Date): Promise<void>;                // rejects a past instant
  reset(): Promise<void>;
}
export type Duration = { ms: number } | { days: number } | { businessDays: number };
export declare const SystemClock: Clock;        // now() = new Date(); no DB access
export declare function makeTestClock(pool: Pool): ControllableClock;
```

`TestClock.now()` = wall clock + `sim_clock.offset_ms`, or `frozen_at` when frozen. Selection is a config value (`CLOCK=system|test`, default `system`), not an environment sniff: **no file in this split reads `NODE_ENV`, and `AWS_ENDPOINT_URL` remains the only local/cloud switch**, consumed by S3 and nothing else.

`{ businessDays: n }` counts weekdays. **Deliberate simplification:** no Federal Reserve holiday calendar. **Upgrade trigger:** the first split-11 test needing a break to survive a holiday-extended settlement window.

### 4.2 Common rail types

```ts
import type { Money } from '@app/core';
export type FundingSourceId = string;           // 'fs_…'
export type RailOpId        = string;           // 'rop_…'
export type NachaReturnCode = 'R01' | 'R02' | 'R03' | 'R07' | 'R10';
export const NACHA_RETURN_CODES = {
  R01: { reason: 'Insufficient funds',                    deadlineBankDays: 2,  retryable: true  },
  R02: { reason: 'Account closed',                        deadlineBankDays: 2,  retryable: false },
  R03: { reason: 'No account / unable to locate account', deadlineBankDays: 2,  retryable: false },
  R07: { reason: 'Authorization revoked by customer',     deadlineBankDays: 60, retryable: false },
  R10: { reason: 'Customer advises unauthorized',         deadlineBankDays: 60, retryable: false },
} as const;

export interface RailOperation {
  id: RailOpId; rail: 'bank' | 'card';
  kind: 'ach_debit' | 'ach_credit' | 'micro_deposit' | 'card_auth' | 'card_capture' | 'card_refund';
  fundingSourceId: FundingSourceId; userId: string; refId: string | null;
  amount: Money; status: RailOpStatus; last4: string;
  traceNumber: string | null; networkReferenceId: string | null;
  effectiveDate: string | null; expectedSettlementDate: string | null;
  returnCode: NachaReturnCode | null; chargebackReasonCode: CardChargebackReason | null;
  submittedAt: Date | null; settledAt: Date | null;
}
export type RailOpStatus =
  | 'created' | 'submitted' | 'submitted_unknown' | 'authorized' | 'declined'
  | 'captured' | 'settled' | 'returned' | 'charged_back' | 'failed' | 'voided' | 'canceled';

export class RailTimeoutError     extends Error { readonly railOpId: RailOpId; }
export class RailRejectedError    extends Error { readonly code: string; readonly retryable: boolean; }
export class RailUnavailableError extends Error {}
```

`retryable: false` means 05 must not re-submit **and 04 suspends the funding source** — R02, R03, R07 and R10 all say the account is unusable or the debit was never authorized, and re-pulling is how an ACH origination agreement gets terminated. R01 leaves the source `active`.

`RailTimeoutError` always carries a `railOpId`, because the operation row is written and committed **before** the external call. A timed-out operation is `submitted_unknown`, never absent — 05 can always find it, 11 can always age it.

### 4.3 `BankRail`

```ts
export interface AchRequest {
  railIdempotencyKey: string;     // caller-derived, stable across retries; e.g. `${refId}:${step}`
  fundingSourceId: FundingSourceId; userId: string; refId: string;
  amount: Money; secCode: 'PPD' | 'WEB' | 'CCD';
  descriptor: string;             // <= 10 chars, becomes the NACHA entry description
}
export interface BankAccountRef {
  providerToken: string;          // token_ref-shaped
  institutionName: string; rdfiRouting: string;   // 9 digits, public ABA identifier
  accountType: 'checking' | 'savings'; last4: string;
  instantlyVerified: boolean;     // true => status goes straight to 'active'
}
export interface BankRail {
  /** Pull from the customer's account — top-ups (05). Transaction codes 27/37. */
  debit(tx: Tx, req: AchRequest): Promise<RailOperation>;
  /** Push out — cash-outs (05), merchant payouts (07). Codes 22/32. */
  credit(tx: Tx, req: AchRequest): Promise<RailOperation>;
  exchangeLinkToken(req: { userId: string; linkToken: string }): Promise<BankAccountRef>;
  /** Send two 1-99c deposits. Amounts are never returned — production cannot read them either. */
  initiateMicroDeposits(tx: Tx, req: { fundingSourceId: FundingSourceId; userId: string })
    : Promise<RailOperation>;
  getOperation(railOpId: RailOpId): Promise<RailOperation | null>;
  /** Best-effort recall before the day's cutoff. Returns false on an already-settled op. */
  cancel(tx: Tx, railOpId: RailOpId): Promise<boolean>;
  generateReturnFile(businessDate: string): Promise<SettlementFileRef>;
  generateSettlementReport(businessDate: string): Promise<SettlementFileRef>;
}
```

`debit`, `credit` and `initiateMicroDeposits` take a `Tx`: the `rail_operations` row is written in the caller's transaction so a saga step and its rail record commit or roll back together. The **external call happens after commit**, driven by the outbox (§6.4).

### 4.4 `CardRail`

```ts
export type CardDeclineCode =
  | 'do_not_honor' | 'insufficient_funds' | 'expired_card' | 'incorrect_cvc'
  | 'lost_card' | 'stolen_card' | 'pickup_card' | 'processing_error';
export type CardChargebackReason =
  | '10.4'    // fraud, card-absent environment
  | '12.5'    // incorrect amount
  | '13.1'    // services not received
  | '13.7';   // cancelled services
export interface CardAuthRequest {
  railIdempotencyKey: string; fundingSourceId: FundingSourceId;
  userId: string; refId: string; amount: Money; descriptor: string;
}
export interface CardRef {
  providerToken: string; brand: 'visa' | 'mastercard' | 'amex' | 'discover';
  last4: string; expMonth: number; expYear: number;
}
export interface CardRail {
  exchangeProcessorToken(req: { userId: string; processorToken: string }): Promise<CardRef>;
  authorize(tx: Tx, req: CardAuthRequest): Promise<RailOperation>;
  capture(tx: Tx, req: { railIdempotencyKey: string; railOpId: RailOpId; amount: Money })
    : Promise<RailOperation>;
  voidAuthorization(tx: Tx, railOpId: RailOpId): Promise<RailOperation>;
  refund(tx: Tx, req: { railIdempotencyKey: string; railOpId: RailOpId; amount: Money; refId: string })
    : Promise<RailOperation>;
  getOperation(railOpId: RailOpId): Promise<RailOperation | null>;
  generateSettlementReport(businessDate: string): Promise<SettlementFileRef>;
}
```

There is no `charge()`. Auth and capture are separate because 05's saga needs a reservable step it can void, and because a chargeback references the settled operation, not the authorization.

### 4.5 Simulator control surfaces

```ts
// @app/rails/control
export interface SimControl {
  readonly bank: SimulatedBankControl;
  readonly card: SimulatedCardControl;
  readonly clock: ControllableClock;
  resetAll(): Promise<void>;                    // truncates programs, events, clock offset
}
export type Selector =
  | { scope: 'default' }
  | { scope: 'fundingSource'; id: FundingSourceId }
  | { scope: 'railOp'; id: RailOpId }
  | { scope: 'amount'; amountCents: number };   // for ops whose id isn't known until the POST returns

export type BankOutcome =
  | { kind: 'settle';      at?: Duration }      // default { businessDays: 1 }
  | { kind: 'settle_late'; at?: Duration }      // default { businessDays: 2 }
  | { kind: 'fail';        reason: 'invalid_routing' | 'rail_rejected' | 'duplicate_entry' }
  | { kind: 'timeout';     afterMs?: number }   // default 30_000 on the rail clock
  | { kind: 'return';      code: NachaReturnCode; at?: Duration };  // default { businessDays: 2 }
export interface SimulatedBankControl {
  setDefaultOutcome(o: BankOutcome): Promise<void>;
  program(selector: Selector, o: BankOutcome): Promise<void>;
  /** The two amounts actually deposited. Test-only; deliberately not on BankRail. */
  microDepositAmounts(fsId: FundingSourceId): Promise<[number, number]>;
  /** Return an already-settled op at a chosen time. Drives 05's late compensation. */
  forceReturn(railOpId: RailOpId, code: NachaReturnCode, at?: Duration): Promise<void>;
  pendingOperations(): Promise<RailOperation[]>;
}

export interface CardScript {
  authorize: { outcome: 'approve' } | { outcome: 'decline'; code: CardDeclineCode };
  capture?:  { outcome: 'approve' } | { outcome: 'fail'; code: 'processing_error' };
  settle?:   { at: Duration } | { never: true };                 // default { businessDays: 1 }
  chargeback?: { at: Duration; reasonCode: CardChargebackReason; amount?: Money };
}
export interface SimulatedCardControl {
  setDefaultScript(s: CardScript): Promise<void>;
  program(selector: Selector, s: CardScript): Promise<void>;
  chargeback(railOpId: RailOpId,
             r: { reasonCode: CardChargebackReason; at?: Duration; amount?: Money }): Promise<void>;
  /** Non-zero fees make 11's net-deposit reconciliation non-trivial. Defaults to zero. */
  setFeeSchedule(f: { interchangeBps: number; networkFeeCents: number }): Promise<void>;
  pendingOperations(): Promise<RailOperation[]>;
}
```

`settle` and `settle_late` differ in one load-bearing way beyond timing: **`settle` writes `expected_settlement_date` equal to the date it will actually settle; `settle_late` writes T+1 and settles on T+2.** That is what makes the T+1 file show the item open and the T+2 file close it — exactly the break split 11 must age and auto-resolve. Two variants exist because the difference is semantic, not a parameter.

Defaults: bank `{ kind: 'settle' }`; card `{ authorize: approve, capture: approve, settle: { businessDays: 1 } }`. The happy path needs no setup; every unhappy path is one `program()` call.

### 4.6 Settlement files

```ts
export interface SettlementFileRef {
  id: string; rail: 'bank' | 'card';
  fileType: 'nacha_return' | 'ach_settlement' | 'card_settlement';
  businessDate: string; sequence: number;
  bucket: string; key: string; recordCount: number; sha256: string; sealedAt: Date;
}
```

S3 layout, which 11 lists by prefix, plus a `.sha256` sidecar object containing the 64-hex digest and nothing else:

```
s3://${SETTLEMENT_BUCKET}/rails/{bank|card}/{fileType}/{YYYY}/{MM}/{DD}/{fileType}-{YYYYMMDD}-{seq}.{txt|csv}
```

#### 4.6.1 `nacha_return` — fixed width, 94 characters per line, `\n`, ASCII

Padded with `'9' × 94` filler lines to a multiple of ten (blocking factor 10).

| Rec | Fields by position |
|---|---|
| `1` File Header | 1 `'1'` · 2–3 `'01'` · 4–13 immediate destination (blank + 9-digit routing) · 14–23 immediate origin · 24–29 creation date `YYMMDD` · 30–33 creation time `HHMM` · 34 file ID modifier (`A`+seq−1) · 35–37 `'094'` · 38–39 `'10'` · 40 `'1'` · 41–63 destination name · 64–86 origin name · 87–94 reference code |
| `5` Batch Header | 1 `'5'` · 2–4 service class (`200`/`220`/`225`) · 5–20 company name · 21–40 discretionary · 41–50 company ID · 51–53 SEC code · 54–63 entry description · 64–69 descriptive date · 70–75 effective entry date · 76–78 settlement date (Julian) · 79 originator status `'1'` · 80–87 ODFI ID · 88–94 batch number |
| `6` Entry Detail | 1 `'6'` · 2–3 transaction code · 4–11 RDFI routing (first 8) · 12 check digit · **13–29 DFI account: `'*'×13 + last4`** · 30–39 amount in cents, zero-padded · 40–54 individual ID = `rail_op_id` (last 15) · 55–76 individual name · 77–78 discretionary · 79 addenda indicator `'1'` · 80–94 trace number |
| `7` Addenda 99 | 1 `'7'` · 2–3 `'99'` · **4–6 return reason code** · 7–21 original entry trace number · 22–27 date of death (blank) · 28–35 original RDFI ID · 36–79 addenda information · 80–94 trace number |
| `8` Batch Control | 1 `'8'` · 2–4 service class · 5–10 entry/addenda count · 11–20 entry hash · 21–32 total debit cents · 33–44 total credit cents · 45–54 company ID · 55–73 MAC (blank) · 74–79 reserved · 80–87 ODFI ID · 88–94 batch number |
| `9` File Control | 1 `'9'` · 2–7 batch count · 8–13 block count · 14–21 entry/addenda count · 22–31 entry hash · 32–43 total debit cents · 44–55 total credit cents · 56–94 reserved |

Entry hash = sum of the first eight digits of each entry's RDFI routing number, rightmost ten digits retained.

**The DFI account number field is masked** — the one place this file departs from a live NACHA return. It has to: this system never receives the account number (§3.2). In production the file comes from the bank partner, who has it; the masked rendering is what a token-only originator sees. **Upgrade trigger:** becoming our own ODFI, which is a different compliance posture entirely, not a format change.

#### 4.6.2 `ach_settlement` — CSV, RFC 4180, `\n`, UTF-8, header row present

```
business_date,rail_op_id,trace_number,direction,sec_code,transaction_code,amount_cents,
effective_date,settlement_date,status,funding_source_id,account_last4,rdfi_routing,
company_entry_description,ref_id
T,<record_count>,<total_debit_cents>,<total_credit_cents>
```

`direction` ∈ `debit | credit`. `status` ∈ `settled | returned | open`; `settlement_date` empty when `open`. `ref_id` empty for micro-deposits. Rows sorted by `(effective_date, trace_number)`; last line is the `T` trailer.

This file carries the **positive** settlement confirmations. The NACHA file carries only returns, and "no return by the deadline" is too weak a signal for 11 to clear a `pending_settlement` entry on.

#### 4.6.3 `card_settlement` — CSV, same conventions

```
business_date,rail_op_id,network_reference_id,funding_source_id,card_brand,last4,record_type,
amount_cents,currency,auth_code,captured_at,settled_at,interchange_fee_cents,network_fee_cents,
net_settlement_cents,chargeback_reason_code,original_network_reference_id,ref_id
T,<record_count>,<gross_sales_cents>,<gross_refunds_cents>,<chargebacks_cents>,<fees_cents>,<net_deposit_cents>
```

`record_type` ∈ `sale | refund | chargeback | chargeback_reversal`. `net_settlement_cents = amount_cents − interchange_fee_cents − network_fee_cents`, negative for `refund` and `chargeback`. Timestamps ISO-8601 UTC. Rows sorted by `(record_type, network_reference_id)`. `net_deposit_cents` is the number 11 must derive from the ledger, and it will not equal gross sales once `setFeeSchedule` is non-zero. That is the point.

### 4.7 Reader, webhooks, guards

```ts
export interface FundingSourceReader {
  get(id: FundingSourceId): Promise<FundingSource | null>;
  listForUser(userId: string): Promise<FundingSource[]>;
  /** Locks the row FOR UPDATE, asserts ownership and status='active'. 05 and 07 call this
   *  inside their transaction so an unlink cannot interleave between check and use. */
  requireUsable(tx: Tx, id: FundingSourceId, userId: string): Promise<FundingSource>;
}
export class FundingSourceNotUsableError extends Error {
  readonly reason: 'not_found' | 'not_owned' | 'pending_verification'
                 | 'verification_failed' | 'suspended' | 'unlinked';
}

export interface AchSettlementWebhook {
  eventId: string;                        // unique; 05 dedupes on this
  eventType: 'ach.settled' | 'ach.returned' | 'ach.failed';
  occurredAt: string;                     // ISO-8601, rail clock
  railOpId: string; traceNumber: string; amountCents: number;
  effectiveDate: string; settlementDate: string | null;
  returnCode: NachaReturnCode | null; returnReason: string | null;
}
export interface CardNetworkWebhook {
  eventId: string;
  eventType: 'card.authorized' | 'card.declined' | 'card.captured'
           | 'card.settled' | 'card.refunded' | 'card.chargeback';
  occurredAt: string; railOpId: string; networkReferenceId: string; amountCents: number;
  authCode: string | null; declineCode: CardDeclineCode | null;
  chargebackReasonCode: CardChargebackReason | null; originalNetworkReferenceId: string | null;
}

/** Header `X-Rail-Signature: t=<unixSeconds>,v1=<hex>`, hex = HMAC-SHA256(secret, `${t}.${rawBody}`).
 *  Tolerance 300 s measured on `clock`, NOT on wall time — a test that advances 60 days must
 *  still produce a valid signature. */
export function verifyRailSignature(rawBody: Buffer, header: string, secret: string, clock: Clock)
  : Promise<{ ok: true } | { ok: false; reason: 'malformed' | 'stale' | 'mismatch' }>;
/** Fastify preHandler. Rejects any request whose body or query holds a Luhn-valid 13-19 digit
 *  run with 400 pan_in_request_body. Logs the field path, never the value. */
export function panGuard(): preHandlerHookHandler;
/** Pino redaction paths: pan, cardNumber, cvv, cvc, track1, track2, accountNumber,
 *  providerToken, processorToken, linkToken — at any depth. */
export const railLogRedaction: string[];
```

---

## 5. HTTP surface

`services/funding-sources`. Every route requires `Principal` from 01's auth; `panGuard()` and `idempotent()` are mounted per §6.1 and §6.9.

| Method & path | Purpose | Idempotency-Key |
|---|---|---|
| `POST /v1/funding-sources` | Link a bank account or a card | Required |
| `GET /v1/funding-sources` | List the caller's live sources | — |
| `GET /v1/funding-sources/:id` | Fetch one | — |
| `POST /v1/funding-sources/:id/verify` | Submit micro-deposit amounts | — |
| `DELETE /v1/funding-sources/:id` | Unlink | — |

### `POST /v1/funding-sources`

Scope `funding_sources:write`. Body discriminated on `kind`:

```json
{ "kind": "bank", "linkToken": "ltok_9f3a…", "verification": "instant" }
{ "kind": "bank", "linkToken": "ltok_9f3a…", "verification": "micro_deposit" }
{ "kind": "card", "processorToken": "ptok_7b2c…" }
```

`201` in every case — status carries the difference. An idempotency replay returns the original status code and body verbatim.

```json
{ "id": "fs_01j9x…", "kind": "card", "brand": "visa", "last4": "4242",
  "status": "active", "verification": "none", "createdAt": "2026-07-27T14:02:11Z" }
{ "id": "fs_01j9y…", "kind": "bank", "institution": "First Example Bank",
  "accountType": "checking", "last4": "6789", "status": "pending_verification",
  "verification": "micro_deposit", "microDepositExpiresAt": "2026-08-06T14:02:11Z",
  "createdAt": "2026-07-27T14:02:11Z" }
```

It carries an `Idempotency-Key` despite moving no ledger money, because the micro-deposit path originates two real transfers and a dropped response otherwise produces two links and four deposits.

| Code | Error | Cause |
|---|---|---|
| `400` | `idempotency_key_required` | Header missing (M3) |
| `400` | `pan_in_request_body` | `panGuard` matched a Luhn-valid digit run |
| `400` | `invalid_body` | Schema violation |
| `401` | `unauthenticated` | No or bad principal |
| `403` | `insufficient_scope` | Missing `funding_sources:write` |
| `403` | `kyc_not_approved` | `requireKycApproved` rejected — F1's hard gate |
| `409` | `request_still_processing` | Concurrent retry, key in `processing` (M3) |
| `409` | `funding_source_already_linked` | `fs_unique_live_token` violated; body names the existing `fs_*` |
| `422` | `idempotency_key_reused_with_different_body` | `bodyHash` differs (M3) |
| `422` | `invalid_link_token` / `invalid_processor_token` | Rail rejected the exchange |
| `503` | `rail_unavailable` | `RailUnavailableError`; `Retry-After: 5` |

### `GET /v1/funding-sources`

Scope `funding_sources:read`. Live sources (`status <> 'unlinked'`), newest first, capped at 50 — a user does not have 51 funding sources, and paginating a list that short is speculative work. `?includeUnlinked=true` for holders of `support:funding_sources:read`.

**The response never includes `provider_token`.** Requirements §5.2 says "token references and last4 only"; a client has no use for the token itself, so the `fs_*` id *is* the reference. Fields: `id`, `kind`, `brand` or `institution`/`accountType`, `last4`, `status`, `verification`, `createdAt`, plus `expMonth`/`expYear` for cards. Errors: `401 unauthenticated`, `403 insufficient_scope`.

### `GET /v1/funding-sources/:id`

`200` with the same object. `404 funding_source_not_found` when the id is unknown **or** owned by another user — a caller must not be able to probe id existence across accounts.

### `POST /v1/funding-sources/:id/verify`

```json
{ "amountsCents": [32, 17] }
```

Compared as a multiset — a bank statement does not preserve which deposit was "first". `200` returns the source with `status: "active"`.

| Code | Error | Cause |
|---|---|---|
| `404` | `funding_source_not_found` | Unknown or not owned |
| `409` | `verification_not_pending` | Source is not `pending_verification` |
| `409` | `micro_deposits_not_delivered` | Verification row still `awaiting_deposit` |
| `410` | `micro_deposit_expired` | Past `expires_at` (10 days); row → `expired` |
| `422` | `micro_deposit_amounts_mismatch` | Wrong; body carries `attemptsRemaining` |
| `429` | `micro_deposit_attempts_exhausted` | Third failure; source → `verification_failed`, permanent |

### `DELETE /v1/funding-sources/:id`

`204`, idempotent by nature — unlinking an already-unlinked source is `204`. Never `409` on in-flight operations (§6.10). `404 funding_source_not_found` when unknown or not owned.

---

## 6. Mechanisms

### 6.1 M6 — the PCI boundary, drawn precisely

Card linking, wire by wire: (1) the client collects the PAN in a component served from the **processor's** domain, inside an iframe the client app cannot read; (2) the client POSTs the PAN **directly to the processor** — it does not transit this system's DNS, load balancers, TLS terminators, processes, logs or database, and there is no endpoint here that accepts a card number; (3) the processor returns `ptok_…` to the client; (4) the client POSTs `{ kind: 'card', processorToken }` here; (5) `exchangeProcessorToken` swaps it for a durable token plus brand, last4 and expiry. Those four values are stored. Nothing else exists to store.

Five enforcement layers, ordered by how hard each is to bypass:

| Layer | Mechanism | Bypassed by |
|---|---|---|
| Schema | `token_ref` domain, `char(4)` last4, `roe_no_pan` CHECK | A migration adding an unconstrained `text` column |
| Schema test | §6.2 — walks the live schema, fails the build | Adding an allow-list entry, which requires a written reason in review |
| Live-data sweep | Post-suite Luhn scan of every text column | Nothing, for anything the suite exercises |
| Request guard | `panGuard()` preHandler | Not mounting it — split 13 audits mounting |
| Log redaction | `railLogRedaction` in 01's pino config | Logging outside the structured logger |

The `note` field on `transactions` (02) is the realistic PAN vector — a user pasting a card number into a payment memo. `panGuard()` is what catches it, which is why it is global rather than scoped to this service.

### 6.2 The no-PAN schema test, concretely

`packages/rails/test/no-pan-schema.test.ts`, against the migrated Compose database. Two halves.

**Structural.** Query `information_schema.columns` joined to `pg_constraint` for every table in every non-system schema — including tables owned by other splits, including tables that do not exist yet when this test is written. Each column classifies as:

1. **Name deny-list → immediate fail.** Any column matching `pan|card_?num|cc_?num|cvv|cvc|track[12]|account_?number|acct_?num` fails unconditionally. No allow-list escape.
2. **Cannot hold a PAN → pass.** Numeric, boolean, date/time, uuid, `char(n)`/`varchar(n)` with n ≤ 12, `text` under `token_ref`, or any column whose CHECKs include an anchored regex forbidding a 13-digit run.
3. **Could hold a PAN → must be allow-listed.** Every other `text`/`varchar`/`jsonb` column must appear in `packages/rails/test/pan-allowlist.ts` as `{ table, column, reason, guardedBy }`, where `guardedBy` names a runtime guard (`panGuard`, a CHECK, a trigger). An empty `reason` fails the test — the allow-list is a review artifact, not a mute button.
4. **jsonb** additionally requires a `contains_pan_like` CHECK or an explicit `guardedBy: 'panGuard'`.

**Live-data.** After the full integration suite, scan every `text`/`varchar`/`jsonb` column for any value containing a 13–19 digit run that is **Luhn-valid**. Luhn is applied here and not in the CHECK constraints because a 15-digit ACH trace number passes Luhn one time in ten — a flaky constraint is worse than no constraint. In a test sweep a hit is investigated, not retried.

The test prints the full column inventory on failure, so "new column added" and "new hole opened" are distinguishable at a glance.

### 6.3 The controllable clock

`sim_clock` holds one row; `TestClock.now()` returns `frozen_at ?? new Date(Date.now() + offset_ms)`.

`advance(by)` is the load-bearing operation, and its contract is: **when the promise resolves, every simulator event whose `fire_at` fell inside the interval has already fired, its webhook has been delivered, and its `rail_operations` row is updated.** Otherwise every test needs a poll loop and the suite is flaky by construction.

```
advance(by):
  withTransaction(serializable):
    SELECT * FROM sim_clock FOR UPDATE
    assert by > 0                              -- the clock never runs backwards
    UPDATE sim_clock SET offset_ms = offset_ms + ms
    target := now()                            -- on the new clock
  poll sim_clock.pump_watermark until >= target, or 10 s wall timeout -> throw
```

The **pump** is a loop every service process runs when either rail is `simulated`. Each tick, in one transaction: read the clock, `SELECT … FROM sim_rail_events WHERE fired_at IS NULL AND fire_at <= now FOR UPDATE SKIP LOCKED LIMIT 50`, apply each event (update `rail_operations`, insert `rail_operation_events`, `enqueueEvent`), stamp `fired_at`, then set `pump_watermark = min(now, next unfired fire_at)`. Tick interval 25 ms; idle-cheap because `sre_due` is partial.

Webhook delivery happens **outside** that transaction, after commit, from the outbox — so a webhook is never sent for a state change that rolled back, and a redelivery is a duplicate 05 already dedupes on `eventId`.

```ts
await sim.bank.program({ scope: 'amount', amountCents: 5000 }, { kind: 'return', code: 'R01' });
await post('/v1/topups', { amountCents: 5000, fundingSourceId: fs.id });
await sim.clock.advance({ businessDays: 2 });     // returns after the R01 webhook has landed
expect(await getSaga(refId)).toMatchObject({ state: 'compensated' });
```

`SystemClock` is a plain object with no database access; production pays nothing for any of this.

### 6.4 Simulated bank rail lifecycle

Inside the caller's `Tx`: `INSERT INTO rail_operations` with `status='created'`, the frozen `token_ref`/`last4` snapshot, a generated 15-digit trace number (8-digit ODFI prefix + 7-digit sequence), `effective_date = businessDate + 1`, and `expected_settlement_date` per the resolved program — `ON CONFLICT (rail, rail_idempotency_key) DO NOTHING RETURNING *`, falling back to a `SELECT` of the existing row. A retried saga step gets the same operation, never a second debit. Then `enqueueEvent(tx, 'rail.operation.submitted')`. On outbox delivery the simulator resolves the program by selector precedence, marks it consumed, sets `status='submitted'`, and inserts `sim_rail_events` rows at their clock times.

| Outcome | At submit | At `fire_at` |
|---|---|---|
| `settle` | `submitted`, `expected_settlement_date` = actual settle date | `settled`, `ach.settled` webhook, `settled` row in that date's `ach_settlement` |
| `settle_late` | `submitted`, `expected_settlement_date` = T+1 | settles T+2; `open` in the T+1 file, `settled` in the T+2 file |
| `fail` | throws `RailRejectedError`; row `failed`; no webhook | — |
| `timeout` | throws `RailTimeoutError` after `afterMs`; row `submitted_unknown` | resolves per a queued follow-on outcome, else stays unknown for 11 to age |
| `return` | `submitted` | `returned` + `return_code`, `ach.returned` webhook, Entry Detail + `99` Addenda pair in that date's `nacha_return` |

`forceReturn` on a `settled` op is legal and produces `settled → returned`. Real R07/R10 returns arrive up to 60 calendar days after settlement; a rail that could not express that would leave 05's late-compensation path and 11's reopened-break path untested. On any non-retryable R-code the rail also sets `funding_sources.status='suspended'` in the same transaction and emits `funding_source.suspended`.

### 6.5 Simulated card rail lifecycle

`authorize` → `authorized` or `declined` synchronously per the script; declines throw `RailRejectedError` carrying the decline code, and the row persists as `declined` so 06 can count decline velocity. `capture` → `captured` and schedules `card_settle`. Settlement flips `settled` and emits a `sale` row into that business date's `card_settlement`. A programmed `chargeback` schedules an event at its `Duration`; on firing the op moves `settled → charged_back`, a `card.chargeback` webhook is delivered, a `chargeback` row appears in that day's file, and `rail.card.chargeback_received` is enqueued for 10. `voidAuthorization` before capture cancels the settle event and marks `voided`. `refund` creates a new `card_refund` operation referencing the original via `original_network_reference_id` and settles on its own schedule. Fees apply at settlement: `interchange = round(amount × bps / 10_000)`, `network = networkFeeCents`, both zero by default.

### 6.6 Webhooks and the signature the two splits share

The simulator POSTs to `${RAIL_WEBHOOK_BASE_URL}/webhooks/ach-settlement` and `/webhooks/card-network` with `Content-Type: application/json` and `X-Rail-Signature: t=<unixSeconds>,v1=<hex>`, `hex = HMAC-SHA256(RAIL_WEBHOOK_SECRET, "${t}.${rawBody}")`. `t` is **rail clock time**, and `verifyRailSignature` compares it against `clock.now()`, not wall time. A verifier using wall time would reject every webhook in any test that advanced the clock, and the failure would look like a signature bug rather than a clock bug. 05 imports the verifier from `@app/rails` rather than writing its own; that is the entire reason it is exported.

Delivery is at-least-once with backoff (5 attempts at 0 / 100 / 400 / 1600 / 6400 ms, 5 s per-attempt timeout). `eventId` is `evt_` + ULID, generated once per event row and stable across retries.

### 6.7 Settlement file generation

1. Cutoff = `businessDate 23:59:59.999 America/New_York`. Every rail deadline is quoted Eastern; pinning the timezone here means 11 never has to guess which day a 20:00 Pacific settlement belongs to.
2. Select qualifying operations with `updated_at <= cutoff`, ordered deterministically (§4.6).
3. Render bytes, compute sha256.
4. If a `settlement_files` row exists for `(rail, fileType, businessDate)` with the **same** sha256, return it unchanged — regeneration is free and safe, which is the property 11's re-runnability depends on. If the digest **differs**, write a new object at `sequence + 1` and insert a new row. **A sealed file is never overwritten.** 11 processes every sequence for a date; because its matching is idempotent, reprocessing sequence 1 alongside sequence 2 is a no-op on the second pass.
5. `PutObject` the file and its `.sha256` sidecar (S3 via LocalStack, addressed by `AWS_ENDPOINT_URL` and no other switch), insert the row, `enqueueEvent(tx, 'settlement_file.generated')`.

Under `TestClock` the bytes are deterministic — creation date and time come from the rail clock, the file ID modifier from the sequence, ordering is total. `packages/rails/test/golden/` holds the committed expected files.

### 6.8 Bank verification

**Instant.** `exchangeLinkToken` returns `instantlyVerified: true` (the aggregator authenticated the user against their bank). One transaction: insert with `status='active'`, `verification_method='instant'`, `verified_at=now()`. No rail operation; usable immediately.

**Micro-deposit.** Insert `status='pending_verification'`, `verification_method='micro_deposit'`, plus a verification row with two random 1–99 cent amounts, `status='awaiting_deposit'`, `expires_at = now + 10 days`; `initiateMicroDeposits` creates a `micro_deposit` rail operation. On delivery (T+1 by default) the verification row moves to `awaiting_amounts`. Verification compares as a multiset under `SELECT … FOR UPDATE` on the verification row, so two concurrent submissions cannot both consume attempt 3. Three failures → `failed`, and the source → `verification_failed`, terminal; the user re-links, producing a new `fs_*`.

**Meanwhile the source sits in `pending_verification`**, and `requireUsable` rejects it with that reason. It is visible in `GET /v1/funding-sources` with its status so a client can render "verifying". Nothing may be pulled from or pushed to it.

Micro-deposits post **no ledger entries** in v1. **Deliberate simplification:** the simulated rail moves no real money, and the production aggregator's micro-deposit product originates from the aggregator's funds, not ours. **Upgrade trigger:** originating micro-deposits as our own ODFI — then each deposit posts a two-leg entry against `suspense` and the reclaim posts the reversal.

### 6.9 The KYC gate

`POST /v1/funding-sources` calls `requireKycApproved(principal.userId)` before touching the rail — before the token exchange, so a non-approved user cannot even burn a processor token. `403 kyc_not_approved`.

The gate is **on creation only**. Re-checking KYC at every use is 05's and 06's business: a user whose KYC is later revoked keeps their `active` funding sources and the money-movement path refuses them. Duplicating the check here would create two places that can disagree about whether a user may transact, and the ledger-adjacent one is the one that must win.

### 6.10 Unlinking while a saga is in flight

Unlink is a soft state change, never a refusal: `UPDATE funding_sources SET status='unlinked', unlinked_at=now() WHERE id=$1 AND user_id=$2`, then `enqueueEvent(tx, 'funding_source.unlinked')`. Three consequences, all deliberate:

1. **New operations are refused.** `requireUsable` locks the row `FOR UPDATE`, so an unlink committing between a saga's check and its rail call is impossible — one of the two waits.
2. **In-flight operations complete.** `rail_operations` froze `token_ref` and `last4` at submit, so a settlement, an R01 return two days later, or a chargeback sixty days later all resolve against the operation row without reading the funding source. 05 compensates and 10 opens a dispute exactly as they otherwise would.
3. **The row is never deleted.** A hard delete would orphan the FK from `rail_operations`, break 11's reconciliation of a still-open item, and destroy the record 10 needs to defend a chargeback.

Refusing the unlink would be worse: the common reason a user unlinks in a hurry is that the instrument is compromised, which is precisely when a pending debit is most likely to be outstanding.

### 6.11 Ownership and configuration

Every route resolves `principal.userId` and every query filters on it; a mismatched owner is `404`, not `403`, so ids are not probeable. Support reads require `support:funding_sources:read` and get the same masked projection — there is no privileged view with more card data in it, because there is no more card data.

| Config key | Values | Default |
|---|---|---|
| `BANK_RAIL`, `CARD_RAIL` | `log` \| `simulated` | `log` |
| `CLOCK` | `system` \| `test` | `system` |
| `RAIL_WEBHOOK_BASE_URL`, `RAIL_WEBHOOK_SECRET` | URL, secret ref | — |
| `SETTLEMENT_BUCKET` | bucket name | — |
| `ODFI_ROUTING`, `ODFI_NAME`, `COMPANY_ID`, `COMPANY_NAME` | NACHA header identity | — |

These select behaviour; they are not environment detection. No file in this split reads `NODE_ENV`, and `AWS_ENDPOINT_URL` is consumed only by 01's S3 client factory.

---

## 7. Events

All via `enqueueEvent(tx, …)` inside `withTransaction`. Consumers dedupe on `event_id`; delivery is at-least-once.

| Type | Aggregate | Payload | Consumed by |
|---|---|---|---|
| `funding_source.link_attempted` | user | `{ userId, kind, outcome, reason? }` | 06 (card-testing velocity), 13 |
| `funding_source.linked` | `fs_*` | `{ fundingSourceId, userId, kind, brand, last4, status }` | 09, 13 |
| `funding_source.verified` | `fs_*` | `{ fundingSourceId, userId, method }` | 09, 13 |
| `funding_source.verification_failed` | `fs_*` | `{ fundingSourceId, userId, reason }` | 09, 13 |
| `funding_source.suspended` | `fs_*` | `{ fundingSourceId, userId, reason: NachaReturnCode }` | 06, 09, 13 |
| `funding_source.unlinked` | `fs_*` | `{ fundingSourceId, userId }` | 09, 13 |
| `rail.operation.submitted` | `rop_*` | `{ railOpId, rail, kind, refId, amountCents, traceNumber? }` | 13 · the simulator's own dispatcher |
| `rail.operation.settled` | `rop_*` | `{ railOpId, refId, settlementDate }` | 11, 13 |
| `rail.operation.returned` | `rop_*` | `{ railOpId, refId, returnCode, retryable }` | 11, 13 |
| `rail.operation.failed` | `rop_*` | `{ railOpId, refId, reason }` | 11, 13 |
| `rail.card.chargeback_received` | `rop_*` | `{ railOpId, refId, reasonCode, amountCents }` | 10, 11, 13 |
| `settlement_file.generated` | `sfl_*` | `{ fileId, rail, fileType, businessDate, sequence, bucket, key, sha256, recordCount }` | 11 |

**Webhooks are the control path; events are the observation path.** 05 advances its saga from the webhook handler only, never from a `rail.*` event. Two paths that can both advance a state machine are two chances to advance it twice, and the webhook is the one that exists in production. Split 11 is the exception and may trigger on `settlement_file.generated`, because it is idempotent by design and re-reads the file either way.

---

## 8. Failure modes

| Symptom | Cause | Behaviour | Follow-up owner |
|---|---|---|---|
| Rail call times out mid-submit | Network or processor stall | Row is `submitted_unknown` — written and committed before the call, so never lost. No automatic re-submit of a debit. | 05 keeps the hold; 11 ages the open item |
| Same saga step retried | 05 retries after a crash | `ON CONFLICT (rail, rail_idempotency_key)` returns the existing operation | — |
| Webhook delivered twice | At-least-once delivery | `roe_provider_event` unique index; second insert is a no-op | 05's handler dedupes on the same `eventId` |
| Return arrives after settle | R07/R10 up to 60 days | `settled → returned`; `rail.operation.returned`; return lands in a later date's `nacha_return` | 05 compensates; 11 reopens the match |
| Settle arrives after return | Out-of-order webhooks | Rejected — `returned`, `failed`, `charged_back` are terminal for settlement. Logged and routed as a break | 11 |
| Chargeback on an unknown operation | A network reference we never issued | Persisted as an unmatched record in the card settlement file; no `rail_operations` row created | 11 → `suspense`, 10 triages |
| Micro-deposit brute force | 99×99 guessing | `attempts` CHECK ≤ 3, incremented under `FOR UPDATE`; third failure terminal | — |
| Two concurrent verify submissions | Client double-tap | Row lock serialises; one attempt consumed per request | — |
| Duplicate link of the same token | Retry without an idempotency key | `fs_unique_live_token` → `409 funding_source_already_linked` naming the existing `fs_*` | — |
| Unlink during an in-flight operation | User unlinks a compromised card | Operation completes against its frozen snapshot; source refuses new work | §6.10 |
| File regenerated with new content | Operations updated after first generation | New `sequence`; sealed file untouched | 11 processes both |
| Clock advanced backwards | Test bug | `advance` rejects; `setTo` rejects a past instant | — |
| Pump watermark stalls | Pump process down | `advance` throws after 10 s with the watermark in the message | — |
| S3 unavailable during generation | LocalStack down | No `settlement_files` row written; generation retried whole | — |
| Card expired between link and use | Time passes | Rail declines `expired_card`; source → `suspended` | 05 surfaces the decline |

---

## 9. Test plan

TDD: every test below is written failing first. Integration tests run against the live Compose stack (Postgres `55433`, LocalStack `54567`), never mocks. Every test described as concurrent uses `Promise.all` with both requests genuinely in flight; sequential calls in a suggestive order do not count and do not ship.

### M6

| Test | Asserts |
|---|---|
| `no column in the live schema can hold a PAN` | §6.2 structural walk over **all** tables in all non-system schemas |
| `pan allow-list entries all carry a written reason` | Empty/missing `reason` or `guardedBy` fails |
| `adding an unconstrained text column fails the schema test` | Creates `pan_probe(v text)` in a transaction, asserts failure, rolls back — proves the test *can* fail |
| `no live row contains a Luhn-valid 13-19 digit run` | Post-suite sweep of every text/varchar/jsonb column |
| `token_ref rejects a bare PAN` | `provider_token = '4111111111111111'` → constraint violation |
| `rail_operation_events rejects a PAN in payload` | 16-digit value in a non-excluded key violates; a 15-digit `traceNumber` inserts fine |
| `panGuard rejects a PAN in any request field` | Body, nested body, query → `400 pan_in_request_body`; the value never appears in the log record |
| `log redaction drops token and card fields` | Serialised log line contains no `providerToken` |

### Bank rail — one test per drivable outcome

| Test | Asserts |
|---|---|
| `settles at T+1 and appears settled in that day's ach_settlement` | Status `settled`, CSV row `status=settled` |
| `settle_late shows open on T+1 and settled on T+2` | T+1 file `open`, T+2 file `settled`, `expected_settlement_date` stayed T+1 |
| `fail throws RailRejectedError and leaves the op failed` | No webhook delivered, row `failed` |
| `timeout throws RailTimeoutError carrying a railOpId` | Row exists as `submitted_unknown`, error carries the id |
| `returns R01 insufficient funds at T+2` | `return_code='R01'`, source stays `active`, event `retryable: true` |
| `returns R02 account closed and suspends the source` | Source → `suspended`, `retryable: false` |
| `returns R03 no account and suspends the source` | As above |
| `returns R07 authorization revoked 30 days after settling` | `forceReturn`, `settled → returned`, `rail.operation.returned` emitted |
| `returns R10 unauthorized 45 days after settling` | As above; appears in day-45's `nacha_return` |
| `a retried debit with the same railIdempotencyKey yields one operation` | One row, one `rop_*`, one trace number |
| `credit issues transaction code 22 for checking and 32 for savings` | Column values |
| `cancel before cutoff marks canceled; after settlement returns false` | Both branches |

### Card rail — one test per drivable outcome

| Test | Asserts |
|---|---|
| `authorize approves and records an auth code` | Status `authorized` |
| `decline throws with the programmed code and persists a declined op` | `do_not_honor`, row `declined` |
| `capture moves authorized to captured` | Status, `captured_at` |
| `settles at T+1 and appears as a sale row` | `card_settlement` row, `record_type=sale` |
| `chargeback lands 60 days later and emits rail.card.chargeback_received` | `advance({days:60})`, status `charged_back`, `chargeback` row in day-60's file, event carries `reasonCode` |
| `refund creates a linked operation and settles independently` | `original_network_reference_id` set |
| `voidAuthorization before capture cancels the settle event` | No settlement row after advancing |
| `fee schedule reduces net settlement below gross` | `net_settlement_cents < amount_cents`; trailer `net_deposit_cents` matches |

### Clock and settlement files

| Test | Asserts |
|---|---|
| `advance resolves only after due events have fired` | Op already `settled` on the first read after `advance` — no polling |
| `advance across processes is observed by the service` | Event fired by the API container's pump, asserted from the test process |
| `advance rejects a negative duration and setTo rejects the past` | Throws |
| `businessDays skips weekends` | Friday + 1 business day = Monday |
| `SystemClock performs no database access` | Query counter is zero |
| `every nacha_return line is exactly 94 characters` | Including filler |
| `nacha file blocks to a multiple of ten records` | `lineCount % 10 === 0` |
| `nacha control totals and entry hash match the entries` | Batch and file control records |
| `nacha addenda 99 carries the return reason code and original trace` | Positions 4–6 and 7–21 |
| `nacha DFI account field is masked to 13 stars plus last4` | Positions 13–29 |
| `golden file byte-match under TestClock` | Fixture compare, all three formats |
| `regeneration with unchanged data returns the same row and sha256` | No new sequence, no second S3 object |
| `regeneration after new activity writes sequence 2 and leaves sequence 1 intact` | Both objects present, first digest unchanged |
| `business dates are computed in America/New_York` | An op at 20:00 Pacific lands in the next Eastern day's file |
| `ach_settlement trailer totals equal the sum of its rows` | Debit and credit totals |
| `card_settlement trailer net deposit equals gross minus refunds, chargebacks and fees` | Arithmetic |

### Linking, verification, HTTP, concurrency

| Test | Asserts |
|---|---|
| `linking is refused until KYC is approved` | `403 kyc_not_approved`, no token exchange attempted |
| `card link stores only token, brand, last4, expiry` | Column-by-column assertion on the inserted row |
| `card link response omits the provider token` | No token field in the body |
| `instant bank verification activates immediately` | `status=active`, `verified_at` set |
| `micro-deposit link sits in pending_verification and is unusable` | `requireUsable` → `pending_verification` |
| `micro-deposit verification succeeds in any amount order` | `[17,32]` and `[32,17]` both pass |
| `third wrong attempt fails the source permanently` | `429`, source `verification_failed` |
| `expired micro-deposit returns 410` | `advance({days:11})` |
| `concurrent link with the same Idempotency-Key produces one funding source` | `Promise.all` of two identical POSTs → one `fs_*`; the loser is `409 request_still_processing` or an identical replay |
| `concurrent link of the same token without a key produces one live row` | `Promise.all` → one `201`, one `409 funding_source_already_linked` |
| `concurrent verify attempts consume at most one attempt each` | `Promise.all` of three wrong submissions → `attempts = 3`, never 4 |
| `unlink during an in-flight ACH lets the return still land` | Unlink, `advance`, assert `returned` plus the compensation event |
| `unlink blocks a new operation on the same source` | `requireUsable` → `unlinked` |
| `requireUsable serialises against a concurrent unlink` | `Promise.all(useIt, unlink)` → exactly one succeeds, never both |
| `GET filters unlinked sources and caps at 50` | Listing |
| `fetching another user's funding source returns 404` | Not `403` |
| `simulator signatures verify under verifyRailSignature, including after advance(60 days)` | Contract test with 05's verifier |
| `a signature older than 300 rail-seconds is stale; a tampered body mismatches` | `reason='stale'`, `reason='mismatch'` |

---

## 10. Definition of done

- [ ] All eight tables migrated with every constraint and index in §3; `token_ref` and `contains_pan_like` shipped, and every token-bearing column in the system uses the domain.
- [ ] `BankRail` and `CardRail` exported from `@app/rails` with `Log` and `Simulated` implementations behind `BANK_RAIL` / `CARD_RAIL`.
- [ ] Every drivable outcome in §4.5 implemented and covered by its own test: bank settle · settle_late · fail · timeout · R01 · R02 · R03 · R07 · R10; card authorize · decline · capture · settle · chargeback.
- [ ] `TestClock.advance` resolves only after due events have fired, verified across two processes.
- [ ] All three settlement files generate to S3 through LocalStack, byte-deterministic under `TestClock`, golden fixtures committed; regeneration is a no-op on unchanged data and never overwrites a sealed file.
- [ ] `verifyRailSignature` exported and proven against a simulator-produced signature after a 60-day advance.
- [ ] `panGuard()` mounted in `services/funding-sources` and exported for every other service; redaction wired into 01's logger config.
- [ ] The no-PAN schema test passes, is proven able to fail, and covers tables owned by every other split; the live-data Luhn sweep runs as the last step of the integration suite.
- [ ] KYC gate enforced on creation via `requireKycApproved`, and duplicated nowhere.
- [ ] Unlink-in-flight proven: the return still lands, new operations are refused, the row survives.
- [ ] Every concurrency claim in §9 backed by a `Promise.all` test against the real stack.
- [ ] No file reads `NODE_ENV`; `AWS_ENDPOINT_URL` is the only local/cloud switch; `@app/rails/sim` is import-restricted to composition roots by lint rule.
- [ ] Splits 05, 07, 10 and 11 can be planned against §4 alone, without reading this split's source.

---

## 11. Open questions for the plan

1. **Where does `panGuard()` live long-term?** It is specced here because 04 owns M6 and the schema test backing it, but it is a global request filter and 01 owns the default plugin chain. If 01's Fastify bootstrap is still open when 04 is planned, moving the guard into that chain is strictly better — "mounted everywhere" becomes the default instead of something split 13 has to audit. The interface is unchanged either way.
2. **Does 11 want `ach_settlement` at all, or only `nacha_return`?** Requirements M7 names one ACH file. This spec generates two, because "no return by the deadline" is a weak signal to clear a `pending_settlement` entry on. If 11 prefers deadline-based clearing, `ach_settlement` is dead weight and should be cut rather than maintained.
3. **Should `TestClock` be constructible in a deployed non-production environment?** It is selected by `CLOCK=test`, so a misconfigured staging deployment gets a controllable clock. The safe answer refuses construction when `SETTLEMENT_BUCKET` names a non-ephemeral bucket; the simpler answer accepts the risk in a system with no production deployment. Decide in the plan, not at 3 a.m.
4. **Interchange fee direction.** `card_settlement` models fees as a deduction from our settlement, correct for card top-ups (we pay to pull). Merchant-side fee accounting is 07's three-leg posting and does not appear in this file. Confirm with 07 before 11 starts matching, since 11 sees both.
