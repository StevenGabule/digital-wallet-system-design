# Split 07 — Merchant Payments

**Requirements owned:** F7 (merchant payments — in-store QR **and** online checkout, settling into the merchant's own payout), M2 (double-entry, specifically the **three-leg** fee posting that is the reason §4.1 says "≥ 2 legs").

**Depends on:** 01 (`Money`, `withTransaction`, `enqueueEvent`, `Principal`, `idempotent()`) · 02 (`postEntries`, `placeHold`, `releaseHold`, `getBalance`, `RiskGate`, the `accounts`/`ledger_entries`/`transactions`/`holds` schema) · 03 (`KycProvider`, `SanctionsScreener`, `requireKycApproved`) · 05 (the cash-out saga orchestrator — merchant payout rides it) · 06 (the real `RiskGate` implementation behind 02's interface).

**Consumed by:** 10 (chargebacks reverse a captured payment; support-initiated reversals call 07's refund posting primitive) · 11 (payout and capture entries are reconciled against rail settlement files) · 09 (indexes and notifies off 07's events) · 12 (owns the hot-account mitigation for the `merchant_payout` row 07 hammers).

---

## 1. Purpose

Let a merchant take money from a wallet user, keep the platform's cut in a separate account from the merchant's, pay the merchant out to a real bank account, and reverse any of it without ever editing a row.

Everything else in this split exists to serve those four verbs. The payment intent is how an online checkout stays correct across a browser that closes mid-flow. The QR payload is how an in-store terminal names a merchant without being handed a secret. The three-leg posting is the only place in the system where one causal event credits two different accounts, and it is where the ledger's sum-to-zero invariant stops being trivially true.

---

## 2. Scope

### In scope

| Area | Content |
|---|---|
| Merchant accounts | `merchants` record, its `merchant_payout` ledger account, fee schedule, payout config, lifecycle status. |
| KYB | Business identity capture, beneficial owners, control person, screening through 03's providers, the gate on accepting payments. |
| In-store QR | Merchant-presented static and dynamic payloads; customer-presented payloads. Payload format, signing, expiry, single-use consumption. **No scanner** (X8). |
| Online checkout | Payment intents: create → confirm → capture, plus cancel and expire. Manual and automatic capture. |
| Fee posting | The 2-leg and 3-leg constructions, the rounding rule, and the residual discipline that makes rounding lossless. |
| Payouts | Batch cadence, minimum threshold, the hold that pins funds during payout, delegation to 05's cash-out saga, rail returns. |
| Refunds | Merchant-initiated, full and partial, as reversing entry sets. The refund-after-payout case. |
| Events | `merchant.*` domain events, all through `enqueueEvent(tx, …)`. |

### Out of scope (and which split owns it instead)

| Excluded | Owner |
|---|---|
| QR scanning, camera, any client rendering of a payload | Nobody — X8. QR is a payload contract. |
| The ledger write itself, holds, balance materialization, sorted-order locking | **02** — 07 calls `postEntries` / `placeHold` / `releaseHold` and never writes `ledger_entries` directly. |
| KYC/KYB provider integration, sanctions screening machinery, document storage | **03** — 07 supplies fields and consumes decisions. |
| The bank rail and the saga that drives it | **04** / **05** — 07 starts 05's cash-out flow; it does not build a second orchestrator. |
| Fraud rules and scoring | **06** — 07 calls `RiskGate.assess`. |
| Chargebacks, disputes, support-agent reversals, four-eyes | **10** — 07 exports the refund posting primitive; 10 owns the actor, approval, and audit around it. |
| Reconciling capture and payout entries against settlement files | **11**. |
| Hot-account write serialization for a viral merchant's `merchant_payout` row | **12** — §6.9 names the seam. |
| Rolling reserves, per-payment aging, merchant lending, multi-currency, interchange modelling | Not built. X2, X4, and YAGNI. Upgrade triggers stated inline. |
| Transaction history search and notifications for merchant events | **09**, off 07's events. |

---

## 3. Data model

07 owns seven tables. It **inserts** into 02's `transactions` header table and calls 02 for `ledger_entries`, `accounts`, and `holds`; it never writes those three directly.

```sql
-- merchants
CREATE TABLE merchants (
  id                     TEXT        PRIMARY KEY CHECK (id LIKE 'mer\_%'),
  owner_user_id          TEXT        NOT NULL,            -- the wallet user who controls it
  legal_name             TEXT        NOT NULL,
  display_name           TEXT        NOT NULL,            -- what the payer sees; DBA
  entity_type            TEXT        NOT NULL
                           CHECK (entity_type IN ('sole_prop','llc','corporation','partnership','nonprofit')),
  mcc                    TEXT        NOT NULL CHECK (mcc ~ '^[0-9]{4}$'),
  country                CHAR(2)     NOT NULL DEFAULT 'US' CHECK (country = 'US'),  -- X4
  currency               CHAR(3)     NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  website                TEXT,
  status                 TEXT        NOT NULL DEFAULT 'draft'
                           CHECK (status IN ('draft','kyb_pending','kyb_review','active','rejected','suspended')),
  status_reason          TEXT,
  payout_account_id      TEXT        UNIQUE,              -- acc_* of kind merchant_payout, set at activation
  payout_funding_source_id TEXT,                          -- fs_* bank source, owned by 04
  fee_bps                INTEGER     NOT NULL DEFAULT 250 CHECK (fee_bps BETWEEN 0 AND 10000),
  fee_fixed_cents        BIGINT      NOT NULL DEFAULT 0   CHECK (fee_fixed_cents >= 0),
  payout_schedule        TEXT        NOT NULL DEFAULT 'daily' CHECK (payout_schedule IN ('daily','weekly','manual')),
  min_payout_cents       BIGINT      NOT NULL DEFAULT 100 CHECK (min_payout_cents > 0),
  payout_blocked_reason  TEXT,                            -- non-null blocks all payout batching
  hot_account            BOOLEAN     NOT NULL DEFAULT FALSE,  -- signal for split 12; 07 never reads it
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Active requires an accrual account. A bank source is required only to pay out,
  -- so a merchant can take payments before 04 has linked one.
  CONSTRAINT merchant_active_needs_payout_account
    CHECK (status <> 'active' OR payout_account_id IS NOT NULL)
);
CREATE INDEX merchants_owner_idx  ON merchants (owner_user_id);
CREATE INDEX merchants_payout_due_idx
  ON merchants (payout_schedule) WHERE status = 'active' AND payout_blocked_reason IS NULL;

-- KYB submissions — append-only; a resubmission is a new row, never an edit
CREATE TABLE merchant_kyb_submissions (
  id                TEXT        PRIMARY KEY CHECK (id LIKE 'kyb\_%'),
  merchant_id       TEXT        NOT NULL REFERENCES merchants(id),
  tax_id_ciphertext BYTEA       NOT NULL,        -- KMS envelope; §9 of requirements
  tax_id_last4      TEXT        NOT NULL CHECK (tax_id_last4 ~ '^[0-9]{4}$'),
  registered_address JSONB      NOT NULL,
  formation_state   TEXT        NOT NULL,
  expected_monthly_volume_cents BIGINT NOT NULL CHECK (expected_monthly_volume_cents >= 0),
  provider_ref      TEXT,                        -- 03's KycProvider case id
  screening_ref     TEXT,                        -- 03's SanctionsScreener result id
  decision          TEXT        NOT NULL DEFAULT 'pending'
                      CHECK (decision IN ('pending','review','approved','rejected')),
  decision_reason   TEXT,
  decided_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX kyb_merchant_idx ON merchant_kyb_submissions (merchant_id, created_at DESC);

CREATE TABLE merchant_principals (
  id             TEXT        PRIMARY KEY CHECK (id LIKE 'mpr\_%'),
  submission_id  TEXT        NOT NULL REFERENCES merchant_kyb_submissions(id),
  role           TEXT        NOT NULL CHECK (role IN ('beneficial_owner','control_person')),
  ownership_bps  INTEGER     NOT NULL DEFAULT 0 CHECK (ownership_bps BETWEEN 0 AND 10000),
  full_name      TEXT        NOT NULL,
  dob            DATE        NOT NULL,
  ssn_last4      TEXT        CHECK (ssn_last4 ~ '^[0-9]{4}$'),
  wallet_user_id TEXT,                           -- set when the principal is already a KYC'd user
  screening_ref  TEXT,
  decision       TEXT        NOT NULL DEFAULT 'pending'
                   CHECK (decision IN ('pending','review','approved','rejected')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT beneficial_owner_min_stake
    CHECK (role <> 'beneficial_owner' OR ownership_bps >= 2500)  -- 25% CDD threshold
);
CREATE INDEX principals_submission_idx ON merchant_principals (submission_id);

-- payment_intents — the payment. There is no second "payments" table.
CREATE TABLE payment_intents (
  id                 TEXT        PRIMARY KEY CHECK (id LIKE 'pi\_%'),
  merchant_id        TEXT        NOT NULL REFERENCES merchants(id),
  payer_user_id      TEXT,                       -- null until bound
  payer_account_id   TEXT,                       -- acc_* user_wallet, resolved at bind
  amount_cents       BIGINT      NOT NULL CHECK (amount_cents > 0),
  currency           CHAR(3)     NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  -- fee schedule frozen at create, so a mid-flight schedule change cannot
  -- make the quoted total differ from the captured total
  fee_bps            INTEGER     NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000),
  fee_fixed_cents    BIGINT      NOT NULL CHECK (fee_fixed_cents >= 0),
  fee_cents          BIGINT      CHECK (fee_cents >= 0),   -- computed at capture
  net_cents          BIGINT      CHECK (net_cents >= 0),   -- computed at capture
  capture_method     TEXT        NOT NULL DEFAULT 'automatic'
                       CHECK (capture_method IN ('automatic','manual')),
  channel            TEXT        NOT NULL
                       CHECK (channel IN ('online','qr_merchant_static','qr_merchant_dynamic','qr_customer')),
  state              TEXT        NOT NULL DEFAULT 'requires_payer'
                       CHECK (state IN ('requires_payer','requires_confirmation','requires_capture',
                                        'captured','canceled','expired','failed')),
  failure_code       TEXT,
  hold_id            TEXT,                       -- 02's holds.id, set on manual-capture confirm
  ref_id             TEXT        UNIQUE,         -- the ledger ref_id of the capture; null until captured
  transaction_id     TEXT        UNIQUE,         -- txn_* header row in 02's transactions
  refunded_cents     BIGINT      NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  merchant_order_ref TEXT,                       -- merchant's own order id, for their reconciliation
  statement_note     TEXT,
  expires_at         TIMESTAMPTZ NOT NULL,
  captured_at        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT captured_is_complete
    CHECK (state <> 'captured' OR (ref_id IS NOT NULL AND fee_cents IS NOT NULL
           AND net_cents IS NOT NULL AND captured_at IS NOT NULL)),
  CONSTRAINT fee_split_sums                       -- the invariant, at rest
    CHECK (fee_cents IS NULL OR net_cents IS NULL OR fee_cents + net_cents = amount_cents),
  CONSTRAINT refund_within_amount
    CHECK (refunded_cents <= amount_cents),
  CONSTRAINT payer_bound_when_past_requires_payer
    CHECK (state = 'requires_payer' OR state IN ('canceled','expired')
           OR (payer_user_id IS NOT NULL AND payer_account_id IS NOT NULL))
);
CREATE INDEX pi_merchant_idx   ON payment_intents (merchant_id, created_at DESC);
CREATE INDEX pi_payer_idx      ON payment_intents (payer_user_id, created_at DESC);
CREATE INDEX pi_expiry_sweep_idx
  ON payment_intents (expires_at) WHERE state IN ('requires_payer','requires_confirmation','requires_capture');
CREATE UNIQUE INDEX pi_merchant_order_ref_idx
  ON payment_intents (merchant_id, merchant_order_ref) WHERE merchant_order_ref IS NOT NULL;

-- refunds — reversing entry sets (M9). Never an edit of the original.
CREATE TABLE refunds (
  id                  TEXT        PRIMARY KEY CHECK (id LIKE 'ref\_%'),
  payment_intent_id   TEXT        NOT NULL REFERENCES payment_intents(id),
  merchant_id         TEXT        NOT NULL REFERENCES merchants(id),
  merchant_refund_ref TEXT        NOT NULL,      -- caller-supplied; the durable dedupe key
  amount_cents        BIGINT      NOT NULL CHECK (amount_cents > 0),
  fee_cents           BIGINT      NOT NULL CHECK (fee_cents >= 0),   -- portion of fee reversed
  net_cents           BIGINT      NOT NULL CHECK (net_cents >= 0),
  reason              TEXT        NOT NULL CHECK (reason IN ('requested_by_customer','duplicate','fraudulent','ops_correction')),
  initiated_by        TEXT        NOT NULL CHECK (initiated_by IN ('merchant','support')),  -- 'support' = split 10
  actor_id            TEXT        NOT NULL,
  ref_id              TEXT        NOT NULL UNIQUE,   -- ledger ref_id of the reversing set
  reverses_ref_id     TEXT        NOT NULL,          -- the capture's ref_id (M9: carry the reference)
  transaction_id      TEXT        NOT NULL UNIQUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT refund_split_sums CHECK (fee_cents + net_cents = amount_cents)
);
CREATE UNIQUE INDEX refunds_dedupe_idx ON refunds (payment_intent_id, merchant_refund_ref);
CREATE INDEX refunds_merchant_idx ON refunds (merchant_id, created_at DESC);

-- wallet_qr_tokens — customer-presented QR. A bearer credential, so it lives in
-- the database: the signature proves integrity, the row proves single use.
CREATE TABLE wallet_qr_tokens (
  id               TEXT        PRIMARY KEY CHECK (id LIKE 'qrt\_%'),   -- the jti in the payload
  user_id          TEXT        NOT NULL,
  wallet_account_id TEXT       NOT NULL,
  max_amount_cents BIGINT      NOT NULL CHECK (max_amount_cents > 0),
  state            TEXT        NOT NULL DEFAULT 'active'
                     CHECK (state IN ('active','consumed','expired','revoked')),
  consumed_by_intent_id TEXT,
  expires_at       TIMESTAMPTZ NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT consumed_has_intent CHECK (state <> 'consumed' OR consumed_by_intent_id IS NOT NULL)
);
CREATE INDEX qrt_user_active_idx ON wallet_qr_tokens (user_id) WHERE state = 'active';
CREATE INDEX qrt_expiry_sweep_idx ON wallet_qr_tokens (expires_at) WHERE state = 'active';

-- merchant_payouts — one row per batch attempt; drives 05's cash-out saga
CREATE TABLE merchant_payouts (
  id                TEXT        PRIMARY KEY CHECK (id LIKE 'pyo\_%'),
  merchant_id       TEXT        NOT NULL REFERENCES merchants(id),
  amount_cents      BIGINT      NOT NULL CHECK (amount_cents > 0),
  hold_id           TEXT        NOT NULL,        -- 02's holds.id pinning the funds
  saga_id           TEXT        NOT NULL UNIQUE, -- 05's cash-out saga
  funding_source_id TEXT        NOT NULL,
  state             TEXT        NOT NULL DEFAULT 'pending'
                      CHECK (state IN ('pending','in_flight','paid','failed','returned')),
  failure_code      TEXT,                        -- rail failure code or NACHA R-code
  batch_date        DATE        NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One live payout per merchant. This is "holds during payout", at schema level.
CREATE UNIQUE INDEX payouts_one_live_per_merchant_idx
  ON merchant_payouts (merchant_id) WHERE state IN ('pending','in_flight');
-- Batch idempotency: re-running today's batch cannot mint a second payout.
CREATE UNIQUE INDEX payouts_batch_idx ON merchant_payouts (merchant_id, batch_date);
CREATE INDEX payouts_state_idx ON merchant_payouts (state, updated_at);
```

**Ledger accounts 07 uses.** No seventh kind is introduced.

| Account | Kind | Cardinality |
|---|---|---|
| Payer wallet | `user_wallet` | one per user, created by 02/03 |
| Merchant accrual | `merchant_payout` | **one per merchant**, `owner_id = mer_*`, created at activation |
| Platform fees | `fee_revenue` | **one, platform-wide**, `owner_id = NULL` |
| Payout in flight | `payout_clearing` | 05's, touched only by 05's saga |

---

## 4. Public interface

Package `@app/merchant-payments`; HTTP edge in `services/merchant-payments`. `Money` is 01's integer-cents type. 07 unwraps it to a raw `number` at exactly one boundary — the `amountCents` field of a `postEntries` leg — and nowhere else.

```ts
// ── Fee arithmetic. Pure, no I/O, no dependencies. The unit-testable core. ──

export interface FeeSchedule {
  readonly bps: number;         // 0..10000
  readonly fixedCents: number;  // >= 0
}

export interface FeeSplit {
  readonly amountCents: number;
  readonly feeCents: number;
  readonly netCents: number;    // always amountCents - feeCents, never independently rounded
}

/** Half-up on the fee only; net is the residual. Integer arithmetic throughout. */
export function computeFeeSplit(amountCents: number, schedule: FeeSchedule): FeeSplit;

/** Cumulative-rounding fee portion for a partial refund. See §6.5. */
export function computeRefundSplit(args: {
  originalAmountCents: number;
  originalFeeCents: number;
  alreadyRefundedCents: number;
  alreadyRefundedFeeCents: number;
  refundAmountCents: number;
}): { feeCents: number; netCents: number };

// ── Leg construction ────────────────────────────────────────────────────────

export type Leg = { accountId: string; direction: 'debit' | 'credit'; amountCents: number; state?: string };

/** 3 legs when feeCents > 0, 2 legs when it is 0. Never a zero-amount leg. */
export function buildCaptureLegs(args: {
  payerAccountId: string;
  merchantPayoutAccountId: string;
  feeRevenueAccountId: string;
  split: FeeSplit;
}): Leg[];

/** Exact mirror of buildCaptureLegs for the refunded portion. */
export function buildRefundLegs(args: {
  payerAccountId: string;
  merchantPayoutAccountId: string;
  feeRevenueAccountId: string;
  split: FeeSplit;
}): Leg[];

// ── Merchants and KYB ───────────────────────────────────────────────────────

export interface MerchantService {
  create(p: Principal, input: CreateMerchantInput): Promise<Merchant>;
  submitKyb(p: Principal, merchantId: string, input: KybSubmissionInput): Promise<KybSubmission>;
  /** Called by 03's decision webhook/consumer. Activates: opens the merchant_payout account. */
  applyKybDecision(submissionId: string, decision: KybDecision): Promise<Merchant>;
  get(p: Principal, merchantId: string): Promise<Merchant>;
  /** Throws MerchantNotActive unless status = 'active'. The payment gate. */
  requireActive(merchantId: string): Promise<Merchant>;
}

// ── Payment intents ─────────────────────────────────────────────────────────

export interface PaymentIntentService {
  create(p: Principal, input: CreateIntentInput): Promise<PaymentIntent>;
  /** Binds the payer, runs RiskGate, places a hold (manual) or captures (automatic). */
  confirm(p: Principal, intentId: string, input: ConfirmInput): Promise<PaymentIntent>;
  capture(p: Principal, intentId: string, input?: { amountCents?: Money }): Promise<PaymentIntent>;
  cancel(p: Principal, intentId: string, reason: string): Promise<PaymentIntent>;
  get(p: Principal, intentId: string): Promise<PaymentIntent>;
  /** Single-shot in-store path behind POST /v1/payments: create+confirm+capture, one tx. */
  payNow(p: Principal, input: PayNowInput): Promise<PaymentIntent>;
  /** Sweeper: expires stale intents and releases their holds. Idempotent, re-runnable. */
  expireStale(now: Date, limit: number): Promise<{ expired: number; holdsReleased: number }>;
}

// ── Refunds. Split 10 calls postRefund with initiatedBy: 'support'. ──────────

export interface RefundService {
  postRefund(input: {
    paymentIntentId: string;
    merchantRefundRef: string;
    amountCents: Money;
    reason: RefundReason;
    initiatedBy: 'merchant' | 'support';
    actorId: string;
  }): Promise<Refund>;
  list(p: Principal, paymentIntentId: string): Promise<Refund[]>;
}

// ── QR payloads. Codec only — there is no scanner (X8). ─────────────────────

export type QrPayload =
  | { v: 1; t: 'mps'; mid: string; amt?: number; cur: 'USD'; kid: string }
  | { v: 1; t: 'mpd'; mid: string; pi: string; amt: number; cur: 'USD'; exp: number; kid: string }
  | { v: 1; t: 'cpm'; jti: string; max: number; cur: 'USD'; exp: number; kid: string };

export interface QrCodec {
  mintMerchantStatic(merchantId: string, amountCents?: Money): Promise<string>;
  mintMerchantDynamic(intent: PaymentIntent): Promise<string>;
  mintCustomer(p: Principal, maxAmountCents: Money, ttlSeconds: number): Promise<{ token: string; id: string }>;
  /** Verifies prefix, kid, HMAC, version, and exp (±30 s skew). Does NOT check single use. */
  verify(token: string): QrPayload;
  /** Single-use consumption for 'cpm'. Conditional UPDATE inside the caller's tx. */
  consumeCustomerToken(tx: Tx, jti: string, intentId: string): Promise<WalletQrToken>;
}

// ── Payouts. 07 assembles and marks; 05 orchestrates. ───────────────────────

export interface PayoutBatchRunner {
  /** Idempotent per (merchant, batchDate). Safe to re-run the same day twice. */
  runBatch(batchDate: Date): Promise<{ initiated: number; skipped: number; blocked: number }>;
  /** Consumes 05's saga terminal events. */
  applySagaOutcome(sagaId: string, outcome: PayoutOutcome): Promise<void>;
}
```

**Binding note on 05.** 07 calls 05's cash-out orchestrator with `{ sourceAccountId: merchant.payout_account_id, fundingSourceId, amountCents, holdId }` and consumes its terminal states. 07 defines no saga states of its own; `merchant_payouts.state` is a projection of 05's, not a parallel machine. The exact exported symbol is 05's to name (§11).

---

## 5. HTTP surface

All money-moving `POST`s require `Idempotency-Key` and go through 01's `idempotent()` middleware with the M3 `processing`-first protocol. Every one of them can additionally return the M3 envelope errors — `400 idempotency_key_required`, `422 idempotency_key_reused_with_different_body`, `409 request_still_processing` — which are not repeated per-route below.

### 5.1 Merchant onboarding

| Method & path | Auth | Request | Success | Errors |
|---|---|---|---|---|
| `POST /v1/merchants` | user | `{ legalName, displayName, entityType, mcc, website? }` | `201 { merchantId, status: "draft" }` | `403 kyc_required` (payer-side `requireKycApproved` fails), `422 invalid_mcc`, `409 merchant_already_exists` |
| `POST /v1/merchants/:id/kyb` | merchant owner | `{ taxId, registeredAddress, formationState, expectedMonthlyVolumeCents, principals: [{ role, ownershipBps, fullName, dob, ssnLast4, walletUserId? }] }` | `202 { submissionId, status: "kyb_pending" }` | `403 not_merchant_owner`, `422 kyb_missing_control_person`, `422 kyb_ownership_incomplete`, `409 kyb_already_pending`, `409 merchant_not_in_draft` |
| `GET /v1/merchants/:id` | merchant owner | — | `200 { id, displayName, status, statusReason?, feeBps, feeFixedCents, payoutSchedule, minPayoutCents, payoutBlockedReason? }` | `403 not_merchant_owner`, `404 merchant_not_found` |
| `POST /v1/merchants/:id/qr` | merchant owner | `{ amountCents? }` | `200 { token, type: "mps" }` | `403 merchant_not_active`, `403 not_merchant_owner` |

`taxId` is accepted once, envelope-encrypted immediately, and never returned. Only `taxIdLast4` is readable.

### 5.2 Online checkout — payment intents

| Method & path | Auth | Request | Success | Errors |
|---|---|---|---|---|
| `POST /v1/payment-intents` | merchant | `{ amountCents, currency: "USD", captureMethod?: "automatic"\|"manual", channel?: "online", merchantOrderRef?, statementNote?, payerHandle?, expiresInSeconds? }` | `201 { paymentIntentId, state, amountCents, expiresAt, clientSecret }` | `403 merchant_not_active`, `403 merchant_payments_suspended`, `422 amount_below_minimum`, `422 unsupported_currency`, `409 duplicate_order_ref` |
| `POST /v1/payment-intents/:id/confirm` | payer (or merchant + `cpm` token) | `{ payerWalletId?, customerToken? }` | `200 { paymentIntentId, state, amountCents, holdId?, newAvailableBalanceCents }` | `403 kyc_required`, `403 payer_account_frozen`, `403 risk_blocked`, `409 intent_not_confirmable`, `410 intent_expired`, `422 insufficient_funds`, `422 payer_is_merchant_owner`, `422 qr_token_consumed`, `410 qr_token_expired` |
| `POST /v1/payment-intents/:id/capture` | merchant | `{ amountCents? }` | `200 { paymentIntentId, state: "captured", amountCents, feeCents, netCents, refId, transactionId, capturedAt }` | `409 intent_not_capturable`, `410 intent_expired`, `422 capture_exceeds_authorized` |
| `POST /v1/payment-intents/:id/cancel` | merchant | `{ reason }` | `200 { paymentIntentId, state: "canceled" }` | `409 intent_not_cancelable` |
| `GET /v1/payment-intents/:id` | merchant or payer | — | `200 { … full intent, refunds: [{ id, amountCents, createdAt }] }` | `403 not_a_party`, `404 intent_not_found` |

`clientSecret` is a random opaque string bound to the intent, returned only at create. A confirm authenticated as the merchant on behalf of an online payer must present it. It is not a QR payload and is never encoded into one.

**Idempotency is per step, and each step has a distinct key.** A client reusing the create key on confirm sends a different body under the same key and gets `422 idempotency_key_reused_with_different_body` — correct, and the intended failure.

### 5.3 In-store — single-shot payment

| Method & path | Auth | Request | Success | Errors |
|---|---|---|---|---|
| `POST /v1/payments` | payer **or** merchant | one of: `{ qr, amountCents?, note? }` (payer scanned a merchant QR) · `{ merchantId, amountCents, note? }` · `{ customerToken, amountCents, note? }` (merchant scanned a customer QR) | `200 { paymentId, transactionId, status: "completed", amountCents, feeCents, merchantDisplayName, newAvailableBalanceCents, createdAt }` | `400 qr_malformed`, `400 qr_bad_signature`, `400 qr_unknown_key_id`, `410 qr_expired`, `409 qr_token_consumed`, `422 amount_required_for_static_qr`, `422 amount_exceeds_token_max`, `403 merchant_not_active`, `403 kyc_required`, `403 risk_blocked`, `403 payer_account_frozen`, `422 insufficient_funds`, `422 amount_below_minimum` |
| `POST /v1/wallet-qr` | payer | `{ maxAmountCents, ttlSeconds? }` | `201 { id, token, expiresAt }` | `403 kyc_required`, `403 payer_account_frozen`, `422 ttl_out_of_range` |
| `DELETE /v1/wallet-qr/:id` | payer | — | `204` | `404 token_not_found`, `409 token_already_consumed` |

`paymentId` is the `pi_*`. `POST /v1/payments` is create + confirm + automatic capture inside **one** `withTransaction`, under **one** idempotency key. There is no partially-completed in-store payment.

### 5.4 Refunds and payouts

| Method & path | Auth | Request | Success | Errors |
|---|---|---|---|---|
| `POST /v1/refunds` | merchant | `{ paymentIntentId, merchantRefundRef, amountCents?, reason }` | `201 { refundId, amountCents, feeCents, netCents, refId, reversesRefId, merchantPayoutBalanceCents }` | `403 merchant_not_active`, `404 payment_not_found`, `409 payment_not_captured`, `409 duplicate_refund_ref` (returns the existing refund body with `200`), `422 refund_exceeds_remaining`, `422 refund_amount_invalid` |
| `GET /v1/merchants/:id/payouts` | merchant owner | `?state=&limit=&cursor=` | `200 { payouts: [...], nextCursor? }` | `403 not_merchant_owner` |
| `GET /v1/payouts/:id` | merchant owner | — | `200 { id, amountCents, state, failureCode?, batchDate, createdAt, updatedAt }` | `403 not_merchant_owner`, `404 payout_not_found` |

`amountCents` omitted on refund means "the full remaining refundable amount".

Note the deliberate asymmetry: `409 duplicate_refund_ref` is documented as an error code but the handler returns `200` with the existing refund. A merchant retrying a refund with a fresh transport key must get the original refund back, not a second one. §6.5 explains why this second dedupe layer exists.

---

## 6. Mechanisms

### 6.1 The three-leg posting, exactly

```ts
function computeFeeSplit(amountCents: number, { bps, fixedCents }: FeeSchedule): FeeSplit {
  // Half-up on a non-negative integer, done in integers. No floats, ever.
  const variable = Math.floor((amountCents * bps + 5000) / 10000);
  const feeCents = variable + fixedCents;
  if (feeCents >= amountCents) throw new AmountBelowMinimum(amountCents, feeCents);
  return { amountCents, feeCents, netCents: amountCents - feeCents };  // residual
}
```

**The rounding rule, stated once and owned here: round the fee half-up to the nearest cent, then define the net as `amount − fee`.** Only one side of the split is ever rounded. The other is a subtraction. A cent cannot be lost or invented because there is no second rounding to disagree with the first.

Rounding half-up rather than banker's rounding is a deliberate simplification: it matches what card processors quote, and it is a single `Math.floor` that a reviewer can check by eye. **Upgrade trigger:** a jurisdiction or a merchant contract that mandates round-half-even on fee accrual. At that point `computeFeeSplit` changes in one place and nothing else moves — which is the reason the arithmetic is a pure function with no I/O.

Leg construction, in sorted account-id order so the caller's lock order matches 02's:

| Condition | Legs |
|---|---|
| `feeCents > 0` | `debit payer amountCents` · `credit merchant_payout netCents` · `credit fee_revenue feeCents` |
| `feeCents == 0` | `debit payer amountCents` · `credit merchant_payout amountCents` |

**A zero-fee merchant posts two legs, not three with a zero.** 02's `ledger_entries` forbids a zero-amount leg, and a zero-value row is noise in a table with 14.6 billion of them. This is the difference M2's "≥ 2" is describing.

`Σ legs = −amount + net + fee = −amount + (amount − fee) + fee = 0`, identically, for every input. The sum-to-zero constraint is satisfied by construction rather than by check — but 02 checks it anyway, and 07's tests assert it independently.

Boundaries that must behave:

| amount | bps | fixed | variable | fee | net | legs |
|---|---|---|---|---|---|---|
| 1 | 250 | 0 | `⌊(250+5000)/10000⌋ = 0` | 0 | 1 | **2** |
| 19 | 250 | 0 | `⌊(4750+5000)/10000⌋ = 0` | 0 | 19 | **2** |
| 20 | 250 | 0 | `⌊(5000+5000)/10000⌋ = 1` | 1 | 19 | 3 |
| 999 | 250 | 0 | `⌊(249750+5000)/10000⌋ = 25` | 25 | 974 | 3 |
| 333 | 333 | 0 | `⌊(110889+5000)/10000⌋ = 11` | 11 | 322 | 3 |
| 100 | 0 | 30 | 0 | 30 | 70 | 3 |
| 30 | 0 | 30 | 0 | → `422 amount_below_minimum` | — | — |
| 5000 | 10000 | 0 | 5000 | → `422 amount_below_minimum` (fee == amount) | — | — |

The rejection at `fee >= amount` exists so `netCents` can never be zero or negative — a zero-amount or negative-amount credit leg is not expressible, and clamping silently would make the merchant's books disagree with the payer's receipt. The effective minimum is `fee_fixed_cents + 1` cents, surfaced at intent create so the merchant learns about it before the payer taps Pay.

### 6.2 Payment intent state machine

| From | Trigger | Guard | To | Ledger effect |
|---|---|---|---|---|
| — | `create` | merchant `active`, `amount > fee_fixed`, currency USD | `requires_payer` | none |
| — | `create` with `payerHandle` | above + payer resolvable | `requires_confirmation` | none |
| `requires_payer` | `confirm` | payer resolved, `requireKycApproved`, not frozen | → runs the `requires_confirmation` row below | binds payer |
| `requires_confirmation` | `confirm`, `capture_method = manual` | `RiskGate` allow, `available >= amount` | `requires_capture` | `placeHold(payer, amount, sagaId=pi_id, expiresAt=intent.expires_at + 60s)` |
| `requires_confirmation` | `confirm`, `capture_method = automatic` | same | `captured` | 2–3 legs posted, `transactions` row inserted |
| `requires_confirmation` | `confirm` | `RiskGate` → `block` | `failed` (terminal) | none |
| `requires_confirmation` | `confirm` | `available < amount` | **stays** `requires_confirmation` | none — `422 insufficient_funds` |
| `requires_capture` | `capture` | `amountCents <= hold.amount_cents` | `captured` | `releaseHold` then `postEntries`, **same tx** |
| `requires_capture` | `cancel` | actor is merchant | `canceled` | `releaseHold(hold, 'canceled')` |
| `requires_capture` | `expire` | `now > expires_at` | `expired` | `releaseHold(hold, 'expired')` |
| `requires_payer` / `requires_confirmation` | `cancel` | actor is merchant | `canceled` | none |
| `requires_payer` / `requires_confirmation` | `expire` | `now > expires_at` | `expired` | none |
| `captured` | `confirm` / `capture` | — | `captured` | none — replay, returns the stored capture |
| `captured` | `cancel` | — | `captured` | none — `409 intent_not_cancelable`; use a refund |
| `canceled` / `expired` / `failed` | anything | — | unchanged | none — `409 intent_not_*` |

Default `expiresInSeconds` is 900 for `online`, 300 for `qr_merchant_dynamic`. Max 86400.

**Insufficient funds is not terminal, and that is load-bearing.** The payer tops up and confirms again. Under M3 the original idempotency key now replays a stored `422`, so the retry carries a fresh key — and the thing that prevents the fresh key from double-charging is the *intent state*, not the key. That is the general rule below.

**Capture on a `requires_capture` intent releases the hold and posts in one transaction.** 02's `settleHold(tx, holdId, { counterpartyAccountId })` takes exactly one counterparty and therefore cannot express a three-leg posting. Rather than special-case zero-fee merchants onto `settleHold` and fee-bearing ones onto `releaseHold` + `postEntries`, 07 uses the second path for **all** captures — one code path, one set of tests. There is no window: the payer's account row is held `FOR UPDATE` under `SERIALIZABLE` for the whole transaction, so the momentarily-freed balance is visible to nobody. 07 therefore calls `settleHold` nowhere.

Partial capture (`amountCents < hold.amount_cents`) is allowed once; the remainder is released with the hold. A second capture on a `captured` intent is a replay, never an incremental capture. Multi-capture is not built — **upgrade trigger:** a merchant category that ships partial orders, at which point `payment_intents` gains a child `captures` table and `ref_id` moves onto it.

### 6.3 Idempotency, per step

Two independent layers. The transport key covers the concurrent-retry window (M3). The durable business key covers the client that mints a fresh key — a client bug the manifest already notes the API cannot detect at the transport layer, but which 07 *can* detect at the resource layer.

| Step | Transport key | Durable guard | Same key again | New key, same intent |
|---|---|---|---|---|
| `POST /v1/payment-intents` | required | `UNIQUE (merchant_id, merchant_order_ref)` when supplied | replay stored `201` | `409 duplicate_order_ref`, or a genuinely new intent if no `merchantOrderRef` — the merchant's choice, documented |
| `.../confirm` | required | `payment_intents.state` | replay stored `200` | `200` current state if already `requires_capture`/`captured`; `409 intent_not_confirmable` from a terminal state |
| `.../capture` | required | `state = 'captured'` ∧ `ref_id IS NOT NULL` | replay stored `200` | `200` returning the **existing** capture — no second posting |
| `POST /v1/payments` | required | `payment_intents.ref_id` UNIQUE + merchant/payer/amount lookup | replay stored `200` | a new payment — this path has no durable dedupe by design; see below |
| `POST /v1/refunds` | required | `UNIQUE (payment_intent_id, merchant_refund_ref)` | replay stored `201` | `200` returning the existing refund |

`POST /v1/payments` is the one place with no second layer, because an in-store payer legitimately buys twice at the same merchant for the same amount within seconds. The transport key is the whole protection there, which is exactly the case requirements §5.1 calls out: the key is minted when the user taps Pay, once.

Refunds get the strongest guard because a duplicated refund is a direct, unrecoverable loss to the merchant. `merchantRefundRef` is **required**, not optional.

### 6.4 QR payloads

There is no scanner (X8). What ships is the payload contract, its signature, and its consumption semantics.

```
DWP1.<base64url(JSON payload)>.<base64url(HMAC-SHA256(key[kid], "DWP1." + b64(payload)))>
```

`kid` names the signing key; keys live in Secrets Manager and rotate without invalidating in-flight payloads, since verification selects by `kid`. Expiry is validated with ±30 s clock skew. No user handle, no wallet id, no merchant tax data, and obviously no PAN goes into a payload — a static QR gets photographed and posted online.

| Type | Direction | Payload | TTL | Bearer? | Replay resistance |
|---|---|---|---|---|---|
| `mps` | merchant-presented, static | `{v,t,mid,amt?,cur,kid}` | none | **no** | None needed. It is a public identifier naming a destination, carries no authority, and grants nothing. Replaying it produces a *new* payment that the payer authenticated and authorized. Signing it prevents `mid` tampering, not replay. |
| `mpd` | merchant-presented, dynamic | `{v,t,mid,pi,amt,cur,exp,kid}` | 300 s | no | `exp` bounds the window; the referenced intent is single-use because capture makes it terminal. A replayed `mpd` after capture gets `409 intent_not_confirmable`. |
| `cpm` | customer-presented | `{v,t,jti,max,cur,exp,kid}` | 60 s default, 300 s max | **yes** | `exp` + `max` bound the blast radius; single use is enforced by a conditional `UPDATE wallet_qr_tokens SET state='consumed' … WHERE id=$jti AND state='active'` inside the payment transaction. If it updates 0 rows, the payment aborts. |

**The signature proves integrity. It cannot prove single use.** Anything that authorizes a debit needs a database row whose state transition is the consumption, inside the same transaction as the ledger write. That is why `cpm` has a table and `mps` does not.

`cpm` is the only payload that is a bearer credential, so it is the only one with a revoke endpoint, the shortest TTL, an amount ceiling, and a `state` column. The merchant presenting it is authenticated as themselves and the `RiskGate` still assesses the *payer*, not the merchant.

### 6.5 Refunds as reversing entry sets

A refund never touches the original entries. It posts a new `ref_id` whose legs mirror the original's directions, and records `reverses_ref_id` so an auditor can walk from either end (M9).

| Original leg | Refund leg |
|---|---|
| `debit payer amountCents` | `credit payer refundAmountCents` |
| `credit merchant_payout netCents` | `debit merchant_payout refundNetCents` |
| `credit fee_revenue feeCents` | `debit fee_revenue refundFeeCents` |

**v1 returns the fee.** A full refund is an exact mirror, so `fee_revenue` nets to zero on a fully refunded payment. **Upgrade trigger:** a merchant agreement in which processing fees are non-refundable — at which point the refund posts two legs (`credit payer` / `debit merchant_payout` for the full amount) and the merchant absorbs the fee, which is a different set of legs and a different test, not a different rounding rule.

**Partial refunds use cumulative rounding, not per-refund rounding.**

```ts
const targetFee = Math.floor(
  (originalFeeCents * (alreadyRefundedCents + refundAmountCents) * 2 + originalAmountCents)
  / (originalAmountCents * 2)
);                                    // half-up of F·cumR/A, in integers
const feeCents = targetFee - alreadyRefundedFeeCents;
const netCents = refundAmountCents - feeCents;
```

Rounding the *cumulative* fee and taking the difference, rather than rounding each refund's fee independently, is what makes a sequence of partial refunds sum to exactly the original fee. When `alreadyRefundedCents + refundAmountCents == originalAmountCents`, `targetFee == originalFeeCents` exactly, so the fee legs across all refunds sum to `F` — no cent lost, none invented. Independent per-refund rounding fails this: three refunds of 333 cents against 1000 at 250 bps round to 8+8+8 = 24 against an original fee of 25.

`feeCents` is monotone non-decreasing and bounded by `refundAmountCents` because `F < A` is guaranteed by §6.1's rejection. When `feeCents == 0` or `netCents == 0`, the corresponding leg is **omitted** — a partial refund can therefore post 2 or 3 legs, same rule as capture.

Guards: `refundAmountCents > 0`, `refunded_cents + refundAmountCents <= amount_cents` (checked inside the transaction with the intent row locked, `422 refund_exceeds_remaining`), intent `state = 'captured'`.

### 6.6 Refund after the payout already swept the funds

This is the case worth spending words on, and 07's payout policy (§6.7, no aging) makes it common rather than exotic.

The merchant is paid out nightly. On day 2 the payer refunds. `merchant_payout` has a balance of 0 and the refund needs to debit it.

**The refund posts anyway and drives `merchant_payout` negative.** It is an internal accrual account, not a custodial one. The alternative — blocking the refund because the merchant has already been paid — would leave the payer's money with a merchant who agreed to return it, and would make the customer's outcome depend on a batch schedule they cannot see. The ledger's job is to record that the merchant now owes the platform; solvency accounting is not a reason to refuse a correct entry.

| Rule | Detail |
|---|---|
| Which accounts may go negative | `merchant_payout`, `fee_revenue`, `funding_clearing`, `payout_clearing`, `suspense`. **Never `user_wallet`** — that check is 02's `InsufficientFunds` assertion and 07 does not weaken it. |
| Contract on 02 | `postEntries` must not reject a debit that drives a `merchant_payout` account negative. 07 ships a test asserting this, so the dependency fails loudly at build time rather than quietly at 2 a.m. |
| Effect on payouts | The batch selects on `availableCents >= min_payout_cents`. A negative balance is below any threshold, so payouts stop automatically without a special case. |
| Recovery | Subsequent captures credit the account back toward zero. Ordinary operation, no intervention. |
| Aged negative | A negative `merchant_payout` older than 7 days emits `merchant.payout.negative_aged` → 10's ops queue. 07 raises the signal; collecting the debt is not built (upgrade trigger: real merchant credit exposure, which needs a reserve product). |
| Never | Do not pull the shortfall from the merchant's bank account. That is a debit against an external party on a rail 07 does not own, and it belongs to a reserve/recovery feature that does not exist. |

The refund response includes `merchantPayoutBalanceCents` precisely so a merchant integration can see it go negative.

### 6.7 Merchant payout batches

| Aspect | v1 |
|---|---|
| Cadence | `daily` (06:00 UTC) or `weekly` (Monday 06:00 UTC) or `manual`. Per merchant. |
| Eligible amount | `getBalance(merchant.payout_account_id).availableCents`. **The whole available balance. No aging, no rolling reserve.** |
| Threshold | `availableCents >= min_payout_cents` (default 100). Below it, skip and roll to the next cycle. |
| Blocked | `payout_blocked_reason IS NOT NULL`, `status <> 'active'`, or `payout_funding_source_id IS NULL` → skip, count as blocked, emit nothing. |
| Concurrency | `payouts_one_live_per_merchant_idx`. A merchant with a `pending`/`in_flight` payout is skipped. |
| Batch idempotency | `payouts_batch_idx` on `(merchant_id, batch_date)`. Re-running the same batch date inserts nothing new. |

Per merchant, in one `withTransaction`:

1. Lock the merchant row, read `getBalance`, apply threshold and blocks.
2. `placeHold(tx, { accountId: payout_account_id, amountCents, sagaId, expiresAt: now + 7d })` — this is what "holds during payout" means: the accrued balance is pinned, so a capture that lands mid-payout accrues freely while a refund cannot race the payout into a double spend.
3. Insert `merchant_payouts` (`state: 'pending'`), start 05's cash-out saga with the hold id.
4. `enqueueEvent(tx, { type: 'merchant.payout.initiated', … })`.

Then 05 owns the flow. 07 projects the outcome:

| 05 outcome | `merchant_payouts.state` | 07's action |
|---|---|---|
| saga in flight | `in_flight` | — |
| settled | `paid` | `merchant.payout.paid`. The hold settled against `payout_clearing` inside 05. |
| failed / compensated | `failed` + `failure_code` | Hold released by 05. Retry next cycle. **3 consecutive failures** → `payout_blocked_reason = 'repeated_failure'` + `merchant.payout.blocked`. |
| **rail return** (ACH R-code, days later) | `returned` + the R-code | 05 posts the compensating entries returning funds to `merchant_payout`. 07 sets `payout_blocked_reason = 'rail_return:<R-code>'` and emits `merchant.payout.blocked`. |

**A rail return blocks payouts until a human clears it.** R01/R02/R03 almost always mean the bank details are wrong, and the next cycle would return too — burning another return fee and another few days. Automatic retry on a return is the wrong default; unblocking is an ops action from split 10's tooling.

**No aging is a stated simplification.** Real processors hold T+2 against refund and chargeback exposure. v1 does not, which is precisely why §6.6 exists and is tested. **Upgrade trigger:** chargeback volume making negative `merchant_payout` balances routine rather than rare — then add `payout_delay_days` and select on captures older than the delay, which needs a per-capture aging query this schema already supports via `payment_intents.captured_at`.

### 6.8 Merchant KYB and the payment gate

07 owns the record and the gate. 03 owns the machine.

| Field group | Captured | Screened by |
|---|---|---|
| Business identity | legal name, DBA, entity type, formation state, tax id (encrypted), registered address | `SanctionsScreener` on the legal name |
| Business risk | MCC, website, expected monthly volume | rules only; a prohibited MCC list rejects at submit |
| Beneficial owners | every natural person with ≥ 25% ownership | `KycProvider` + `SanctionsScreener` per person |
| Control person | exactly one, required | `KycProvider` + `SanctionsScreener` |

Blocks at submit: no control person (`422 kyb_missing_control_person`); beneficial ownership listed below 25% (`422 kyb_ownership_incomplete` — the list must be complete for everyone above the threshold, and the sum of listed `ownership_bps` must not exceed 10000); prohibited MCC.

| `merchants.status` | Can create intents | Can capture | Accrues | Pays out |
|---|---|---|---|---|
| `draft`, `kyb_pending`, `kyb_review` | no | no | no | no |
| `active` | yes | yes | yes | yes |
| `rejected` | no | no | no | no |
| `suspended` | no | **yes**, for already-confirmed intents | yes | **no** — balance frozen |

`suspended` allows capture of intents a payer already confirmed, because the hold is already on the payer's wallet and expiring it silently is worse than completing a payment the payer intended. It never allows a new intent and never allows a payout.

Activation on approval, in one transaction: create the `merchant_payout` account via 02, set `payout_account_id`, set `status = 'active'`, `enqueueEvent('merchant.kyb.approved')`. Taking payments and being paid out are separate gates: an approved merchant with no `payout_funding_source_id` accrues normally and is simply skipped by every payout batch until 04 links a bank source. Accruing money you cannot yet withdraw is a merchant's problem to solve at their own pace; refusing their customers' payments over it is not.

Sanctions rescreening on an ongoing basis (requirements §9) is 03's job; 07 consumes a `sanctions.hit` event on a merchant principal by setting `status = 'suspended'` and `payout_blocked_reason = 'screening_hit'`.

### 6.9 Hot accounts — the seam

A viral merchant's single `merchant_payout` row takes every credit. That is M8's exact pattern, and it is 12's to mitigate.

07's obligations are three lines: post **only** through 02's `postEntries` so 12 has one write path to wrap; expose `merchants.hot_account` as the routing signal 12 reads; never read `getBalance` outside a transaction and act on the result, since 12's FIFO serialization makes that racy regardless. 07 builds nothing else. When 12 lands, capture posting becomes asynchronous for flagged merchants and `POST /v1/payments` responses for those merchants change shape — that contract belongs to 12's spec, not this one.

---

## 7. Events

All emitted via `enqueueEvent(tx, e)` inside the transaction that caused them. At-least-once; consumers dedupe on `event_id`.

| Event | Payload | Consumers |
|---|---|---|
| `merchant.kyb.submitted` | `{ merchantId, submissionId }` | 03, 13 |
| `merchant.kyb.approved` | `{ merchantId, payoutAccountId }` | 09, 13 |
| `merchant.kyb.rejected` | `{ merchantId, reason }` | 09, 13 |
| `merchant.suspended` | `{ merchantId, reason }` | 09, 10, 13 |
| `merchant.payment_intent.created` | `{ paymentIntentId, merchantId, amountCents, channel }` | 09 |
| `merchant.payment_intent.confirmed` | `{ paymentIntentId, payerUserId, holdId? }` | 06 (async scorer), 09 |
| `merchant.payment_intent.expired` / `.canceled` | `{ paymentIntentId, reason }` | 09 |
| **`merchant.payment.captured`** | `{ paymentIntentId, refId, transactionId, merchantId, payerUserId, amountCents, feeCents, netCents, legCount }` | 06, 09, 10, 11, 12 |
| `merchant.payment.failed` | `{ paymentIntentId, failureCode }` | 06, 09 |
| `merchant.refund.created` | `{ refundId, paymentIntentId, refId, reversesRefId, amountCents, feeCents, netCents }` | 09, 10, 11 |
| `merchant.payout.initiated` | `{ payoutId, merchantId, amountCents, holdId, sagaId }` | 11, 13 |
| `merchant.payout.paid` | `{ payoutId, merchantId, amountCents }` | 09, 11 |
| `merchant.payout.failed` | `{ payoutId, failureCode }` | 11, 13 |
| `merchant.payout.returned` | `{ payoutId, returnCode }` | 10, 11, 13 |
| `merchant.payout.blocked` | `{ merchantId, reason }` | 10, 13 |
| `merchant.payout.negative_aged` | `{ merchantId, balanceCents, sinceAt }` | 10, 13 |

`legCount` on the capture event is there so 11 can assert the leg count it expects without re-deriving the fee.

---

## 8. Failure modes

| # | Failure | Behaviour | Guard |
|---|---|---|---|
| 1 | Payer confirms twice concurrently on the same intent | Exactly one hold. The loser sees the intent already past `requires_confirmation`. | Intent row `SELECT … FOR UPDATE` at the top of confirm; M3 `processing` returns `409` for a same-key race. |
| 2 | Merchant captures while the expiry sweeper expires the same intent | One wins; the other finds a terminal state. No hold is both released and settled. | Same row lock, taken by both paths. |
| 3 | Crash between `placeHold` and the intent state write | Impossible — same transaction. | `withTransaction`. |
| 4 | Crash after capture commit, before the HTTP response | Retry with the same key replays the stored `200`; retry with a new key sees `state = 'captured'` and returns the existing capture. | §6.3, both layers. |
| 5 | `cpm` token replayed at two terminals simultaneously | One payment. The other aborts on a 0-row conditional update. | `UPDATE … WHERE state='active'` inside the payment transaction. |
| 6 | `mpd` QR photographed and re-presented after capture | `409 intent_not_confirmable`. | Intent terminal state. |
| 7 | Static QR posted publicly | Nothing happens. It authorizes nothing; every payment against it is separately authenticated and risk-assessed. | §6.4. |
| 8 | Fee schedule changes between intent create and capture | Capture uses the schedule frozen on the intent. | `payment_intents.fee_bps/fee_fixed_cents`. |
| 9 | Refund raced against a payout batch | One transaction takes the account lock first. If the payout won, the refund drives the balance negative (§6.6). If the refund won, the batch reads the smaller balance. Never a double spend. | 02's sorted-order `FOR UPDATE`; the payout hold. |
| 10 | Two refunds concurrently exceeding the remaining balance together | One succeeds, one gets `422 refund_exceeds_remaining`. | Intent row locked; `refunded_cents` read and written inside the same transaction; `refund_within_amount` check as the backstop. |
| 11 | Payout saga times out with the rail's outcome unknown | 05's compensation owns it. Payout stays `in_flight` until 05 resolves; the hold keeps the funds pinned. No second payout can start. | `payouts_one_live_per_merchant_idx`. |
| 12 | ACH return days after `paid` | `state = 'returned'`, funds restored by 05, payouts blocked for the merchant pending ops. | §6.7. |
| 13 | Batch job runs twice for the same date | Second run inserts nothing. | `payouts_batch_idx`. |
| 14 | Merchant suspended mid-checkout | Confirmed intents still capture; new intents rejected. | §6.8. |
| 15 | `RiskGate` exceeds its 50 ms budget | 06's contract; 07 treats a timeout as its configured default and does not invent a second policy. | Deferred to 06. |
| 16 | Payer's KYC lapses between confirm and capture | Capture proceeds. The hold was placed against an approved payer and the funds are already reserved; freezing at capture strands the payer's money without returning it. Freeze handling is 10's. | Stated, not silently absorbed. |
| 17 | Merchant refunds a payment made under a since-deleted intent | Not possible — intents are never deleted. | Immutability, all the way up. |

---

## 9. Test plan

TDD, Vitest, integration tests against the live Compose stack. Ledger assertions always re-sum `ledger_entries` rather than trusting `accounts.balance_cents`, or they are testing the cache.

**Fee arithmetic (unit, pure).** `packages/merchant-payments/test/fee-split.test.ts`

1. `1 cent at 250 bps → fee 0, net 1, two legs` — the sub-cent-fee boundary.
2. `19 cents at 250 bps → fee 0` and `20 cents at 250 bps → fee 1` — the exact half-up tipping point on either side.
3. `999 cents at 250 bps → fee 25, net 974` — an odd amount whose fee is not exact.
4. `333 cents at 333 bps → fee 11, net 322`.
5. `zero-fee merchant (0 bps, 0 fixed) posts exactly two legs and no fee_revenue entry`.
6. `fixed-only fee (0 bps, 30 fixed) on 100 → fee 30, net 70`.
7. `fee >= amount rejects with AmountBelowMinimum` — both the fixed-fee case (30 on 30) and the 10000-bps case.
8. `property: for all amount in 1..100000 and bps in 0..10000, fee + net === amount and net >= 0` — the invariant, exhaustively, not anecdotally.
9. `no float appears in the computation` — asserted by feeding amounts near `Number.MAX_SAFE_INTEGER / 10000` and checking exactness.

**Refund rounding (unit, pure).** `packages/merchant-payments/test/refund-split.test.ts`

10. `three partial refunds of 333/333/334 against 1000 at 250 bps sum to exactly fee 25` — the cumulative-rounding test; independent per-refund rounding gives 24 and fails this.
11. `refunding 1 cent at a time against 1000 at 250 bps: 1000 refunds sum to exactly 25 fee and 975 net`.
12. `a partial refund whose fee portion is 0 posts two legs`.
13. `a partial refund whose net portion is 0 posts two legs` — the token-refund edge.
14. `full refund of a zero-fee payment is an exact two-leg mirror`.
15. `full refund reverses fee_revenue to exactly zero for that ref_id pair`.

**Capture posting (integration).** `services/merchant-payments/test/capture.int.test.ts`

16. `three-leg capture: legs of the ref_id sum to zero, and re-summing ledger_entries per account matches balance_cents`.
17. `two-leg capture for a zero-fee merchant produces no fee_revenue row for that ref_id`.
18. `automatic capture posts inside one transaction — a forced failure after postEntries leaves no entries and no intent state change`.
19. `manual capture releases the hold and posts in the same transaction; holds table shows released, entries show settled, and no intermediate state is observable from a second connection`.
20. `partial capture releases the remainder; payer available balance returns the difference`.
21. `capture writes exactly one transactions header row with type merchant_payment`.

**Concurrency (integration, `Promise.all`).** `services/merchant-payments/test/concurrency.int.test.ts`

22. `Promise.all of two confirms on the same intent → exactly one hold, one succeeds, one 409/state-conflict`.
23. `Promise.all of capture and expire-sweep on the same intent → exactly one terminal state, hold neither double-released nor released-and-settled`.
24. `Promise.all of the same cpm token at two merchants → exactly one payment, one 409 qr_token_consumed, wallet debited once`.
25. `Promise.all of two refunds that individually fit but together exceed the remaining amount → one succeeds, one 422, refunded_cents never exceeds amount_cents`.
26. `Promise.all of a refund and a payout batch for the same merchant → both commit, no deadlock, final balance = accrued − paid − refunded, re-summed from entries`.
27. `Promise.all of 50 captures against one merchant's payout account → no deadlock, merchant_payout balance equals the sum of nets` — the hot-account shape, before 12 mitigates it.

**Refund after payout (integration).** `services/merchant-payments/test/refund-after-payout.int.test.ts`

28. `capture 10000 → payout sweeps to 0 → full refund → merchant_payout is exactly −9750 (net) and fee_revenue is 0`.
29. `the negative-balance refund still sums to zero across its ref_id`.
30. `the next payout batch skips a merchant with a negative balance and records skipped, not failed`.
31. `subsequent captures bring the negative balance back to positive and the following batch pays out the net`.
32. `a user_wallet cannot be driven negative by the same code path` — the asymmetry, asserted so a future relaxation of 02's check is caught here.
33. `a negative balance older than 7 days emits merchant.payout.negative_aged exactly once` — controllable clock.

**Payout batches (integration).** `services/merchant-payments/test/payouts.int.test.ts`

34. `runBatch twice for the same batch_date creates one payout` — re-runnability.
35. `balance below min_payout_cents is skipped and rolls into the next cycle's larger payout`.
36. `a merchant with a pending payout is skipped by the next batch` — the unique partial index, exercised through the runner, not asserted directly on the index.
37. `saga failure releases the hold and leaves the balance intact; three consecutive failures set payout_blocked_reason`.
38. `an ACH return (Simulated BankRail, R01) sets state=returned, restores the balance, and blocks further payouts` — drivable simulator, controllable clock.
39. `a blocked merchant is not selected by runBatch even when above threshold`.

**Payment intents (integration).** `services/merchant-payments/test/intents.int.test.ts`

40. Every transition in §6.2's table, including every rejected one, as a table-driven test.
41. `insufficient funds leaves the intent in requires_confirmation and a later confirm after a top-up succeeds`.
42. `expiry sweeper releases the hold and is idempotent across two runs`.
43. `risk block moves the intent to failed and posts no entries`.
44. `capture replayed with a new idempotency key returns the existing capture and posts nothing`.
45. `create key reused on confirm → 422 idempotency_key_reused_with_different_body`.

**QR (unit + integration).** `packages/merchant-payments/test/qr.test.ts`

46. `a tampered mid in an mps payload fails signature verification`.
47. `an unknown kid returns qr_unknown_key_id, not a generic bad-signature`.
48. `an mpd with a 300 s TTL is accepted at 299 s and at 320 s, and rejected at 331 s` — the ±30 s skew window, both edges.
49. `a cpm payload contains no user id, no wallet id, and no handle` — asserted on the decoded JSON keys.
50. `a consumed cpm token cannot be reused even with a valid signature` — signature-valid, state-invalid.
51. `revoking a cpm token before use rejects the payment`.
52. `amount exceeding a cpm token's max is rejected`.

**KYB (integration).** `services/merchant-payments/test/kyb.int.test.ts`

53. `a merchant in kyb_pending cannot create a payment intent` — the gate.
54. `approval opens exactly one merchant_payout account and sets status active`.
55. `submission without a control person is rejected`.
56. `a beneficial owner at 24% is not required; at 25% it is` — the CDD threshold boundary.
57. `a sanctions hit on a principal suspends the merchant and blocks payouts`.
58. `a suspended merchant can capture a confirmed intent but cannot create a new one`.
59. `tax_id is never returned by any endpoint` — response-shape assertion across every merchant route.

**Cross-cutting.** `services/merchant-payments/test/invariants.int.test.ts`

60. `after a randomized 500-operation run of captures, partial refunds, payouts and returns, the sum of every ledger_entries row in the database is exactly zero` — N1, end to end.
61. `every entry 07 writes has a ref_id whose legs sum to zero, checked per ref_id`.
62. `no UPDATE or DELETE against ledger_entries occurs on any 07 code path` — asserted with a statement-log check against the real database.

---

## 10. Definition of done

1. F7 is demonstrable end to end from `spec.md` plus its plan alone: merchant onboards, passes KYB, takes an in-store QR payment and an online checkout payment, refunds part of one, and is paid out to a bank account.
2. M2's three-leg posting exists, is tested at the rounding boundaries listed in §9, and the fee arithmetic is a pure function with no I/O.
3. Every payment path posts through 02's `postEntries`. No `INSERT INTO ledger_entries` appears anywhere in 07.
4. No refund, cancellation, or correction is ever an `UPDATE` of a ledger entry (test 62).
5. Both QR directions have a payload contract, a signature, an expiry, and a documented replay-resistance story — including the honest answer that a static QR needs none.
6. Every state and transition in §6.2 is implemented and table-tested, including the rejected ones.
7. Every concurrency claim in §8 has a `Promise.all` test in §9. Sequential calls in a suggestive order do not count.
8. Merchant payout runs through 05's cash-out saga. 07 contains no saga state machine, no retry loop over a rail, and no compensation logic.
9. Refund-after-payout drives `merchant_payout` negative, is tested, and is documented in the merchant-facing response.
10. Every event goes out via `enqueueEvent(tx, …)`. No direct SNS/SQS publish in 07.
11. Every money-moving POST uses 01's `idempotent()`; the per-step table in §6.3 is implemented, including the durable second layer on refunds.
12. No PAN, no raw tax id, and no user identifier in a QR payload. Asserted, not asserted-to.
13. `AWS_ENDPOINT_URL` is the only environment switch. No `NODE_ENV` branch, no `isLocal`.
14. Integration tests run green against the Compose stack on ports 55433 / 54567 / 56380 / 59201 with no network access.

---

## 11. Open questions for the plan

1. **`Money`'s runtime shape (01).** 07's signatures use `Money`; `postEntries` takes a raw `amountCents: number`. If 01 ships `Money` as a branded `number`, the boundary unwrap is a cast and §4 stands as written. If it is an object, 07 needs `Money.toCents` / `Money.fromCents` and the pure fee functions should take and return raw cents with conversion at the service edge only. Confirm before writing `computeFeeSplit`'s signature.
2. **05's exported orchestrator symbol and terminal-state names.** §4 and §6.7 bind to the cash-out flow by behaviour, not by name. 07's `applySagaOutcome` maps 05's terminal states onto `merchant_payouts.state`; that mapping cannot be written until 05's states are fixed. This is a naming dependency only — no design question remains open.
3. **Negative-balance policy in 02's `postEntries`.** §6.6 requires that a debit driving a `merchant_payout` account negative is not rejected, while `user_wallet` stays protected. If 02 implemented a blanket non-negative assertion, it needs to become kind-aware. Test 32 is written to fail loudly in that case, but the fix lands in 02, not here.
