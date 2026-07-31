-- Split 07 §3 — Merchant Payments. Five tables (plan D2: the KYB record lives in 03).
-- 07 inserts into 02's `transactions` and posts through postEntries; it never writes
-- ledger_entries/accounts/holds directly.

CREATE TABLE merchants (
  id                     TEXT        PRIMARY KEY CHECK (id LIKE 'mer\_%'),
  owner_user_id          TEXT        NOT NULL,
  legal_name             TEXT        NOT NULL,
  display_name           TEXT        NOT NULL,
  entity_type            TEXT        NOT NULL
                           CHECK (entity_type IN ('sole_prop','llc','corporation','partnership','nonprofit')),
  mcc                    TEXT        NOT NULL CHECK (mcc ~ '^[0-9]{4}$'),
  country                CHAR(2)     NOT NULL DEFAULT 'US' CHECK (country = 'US'),
  currency               CHAR(3)     NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  website                TEXT,
  status                 TEXT        NOT NULL DEFAULT 'draft'
                           CHECK (status IN ('draft','kyb_pending','kyb_review','active','rejected','suspended')),
  status_reason          TEXT,
  payout_account_id      TEXT        UNIQUE,
  payout_funding_source_id TEXT,
  fee_bps                INTEGER     NOT NULL DEFAULT 250 CHECK (fee_bps BETWEEN 0 AND 10000),
  fee_fixed_cents        BIGINT      NOT NULL DEFAULT 0   CHECK (fee_fixed_cents >= 0),
  payout_schedule        TEXT        NOT NULL DEFAULT 'daily' CHECK (payout_schedule IN ('daily','weekly','manual')),
  min_payout_cents       BIGINT      NOT NULL DEFAULT 100 CHECK (min_payout_cents > 0),
  payout_blocked_reason  TEXT,
  hot_account            BOOLEAN     NOT NULL DEFAULT FALSE,  -- split 12's routing signal; 07 never reads it
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT merchant_active_needs_payout_account
    CHECK (status <> 'active' OR payout_account_id IS NOT NULL)
);
CREATE INDEX merchants_owner_idx ON merchants (owner_user_id);
CREATE INDEX merchants_payout_due_idx
  ON merchants (payout_schedule) WHERE status = 'active' AND payout_blocked_reason IS NULL;

-- payment_intents — the payment. There is no second "payments" table.
CREATE TABLE payment_intents (
  id                 TEXT        PRIMARY KEY CHECK (id LIKE 'pi\_%'),
  merchant_id        TEXT        NOT NULL REFERENCES merchants(id),
  payer_user_id      TEXT,
  payer_account_id   TEXT,
  amount_cents       BIGINT      NOT NULL CHECK (amount_cents > 0),
  currency           CHAR(3)     NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  fee_bps            INTEGER     NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000),
  fee_fixed_cents    BIGINT      NOT NULL CHECK (fee_fixed_cents >= 0),
  fee_cents          BIGINT      CHECK (fee_cents >= 0),
  net_cents          BIGINT      CHECK (net_cents >= 0),
  capture_method     TEXT        NOT NULL DEFAULT 'automatic'
                       CHECK (capture_method IN ('automatic','manual')),
  channel            TEXT        NOT NULL
                       CHECK (channel IN ('online','qr_merchant_static','qr_merchant_dynamic','qr_customer')),
  state              TEXT        NOT NULL DEFAULT 'requires_payer'
                       CHECK (state IN ('requires_payer','requires_confirmation','requires_capture',
                                        'captured','canceled','expired','failed')),
  failure_code       TEXT,
  hold_id            TEXT,
  ref_id             TEXT        UNIQUE,
  transaction_id     TEXT        UNIQUE,
  refunded_cents     BIGINT      NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  client_secret      TEXT        NOT NULL,
  merchant_order_ref TEXT,
  statement_note     TEXT,
  expires_at         TIMESTAMPTZ NOT NULL,
  captured_at        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT captured_is_complete
    CHECK (state <> 'captured' OR (ref_id IS NOT NULL AND fee_cents IS NOT NULL
           AND net_cents IS NOT NULL AND captured_at IS NOT NULL)),
  CONSTRAINT fee_split_sums
    CHECK (fee_cents IS NULL OR net_cents IS NULL OR fee_cents + net_cents = amount_cents),
  CONSTRAINT refund_within_amount
    CHECK (refunded_cents <= amount_cents),
  CONSTRAINT payer_bound_when_past_requires_payer
    CHECK (state = 'requires_payer' OR state IN ('canceled','expired')
           OR (payer_user_id IS NOT NULL AND payer_account_id IS NOT NULL))
);
CREATE INDEX pi_merchant_idx ON payment_intents (merchant_id, created_at DESC);
CREATE INDEX pi_payer_idx    ON payment_intents (payer_user_id, created_at DESC);
CREATE INDEX pi_expiry_sweep_idx
  ON payment_intents (expires_at) WHERE state IN ('requires_payer','requires_confirmation','requires_capture');
CREATE UNIQUE INDEX pi_merchant_order_ref_idx
  ON payment_intents (merchant_id, merchant_order_ref) WHERE merchant_order_ref IS NOT NULL;

-- refunds — reversing entry sets (M9). Never an edit of the original.
-- `rfd_` prefix: 02's ledger already owns `ref_` for causal ref ids.
CREATE TABLE refunds (
  id                  TEXT        PRIMARY KEY CHECK (id LIKE 'rfd\_%'),
  payment_intent_id   TEXT        NOT NULL REFERENCES payment_intents(id),
  merchant_id         TEXT        NOT NULL REFERENCES merchants(id),
  merchant_refund_ref TEXT        NOT NULL,
  amount_cents        BIGINT      NOT NULL CHECK (amount_cents > 0),
  fee_cents           BIGINT      NOT NULL CHECK (fee_cents >= 0),
  net_cents           BIGINT      NOT NULL CHECK (net_cents >= 0),
  -- D1 (R3): the portion the merchant balance could not cover, carried by suspense.
  shortfall_cents     BIGINT      NOT NULL DEFAULT 0 CHECK (shortfall_cents >= 0),
  reason              TEXT        NOT NULL CHECK (reason IN ('requested_by_customer','duplicate','fraudulent','ops_correction')),
  initiated_by        TEXT        NOT NULL CHECK (initiated_by IN ('merchant','support')),
  actor_id            TEXT        NOT NULL,
  ref_id              TEXT        NOT NULL UNIQUE,
  reverses_ref_id     TEXT        NOT NULL,
  transaction_id      TEXT        NOT NULL UNIQUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT refund_split_sums CHECK (fee_cents + net_cents = amount_cents)
);
CREATE UNIQUE INDEX refunds_dedupe_idx ON refunds (payment_intent_id, merchant_refund_ref);
CREATE INDEX refunds_merchant_idx ON refunds (merchant_id, created_at DESC);

-- wallet_qr_tokens — customer-presented QR: the signature proves integrity, the row proves
-- single use.
CREATE TABLE wallet_qr_tokens (
  id                TEXT        PRIMARY KEY CHECK (id LIKE 'qrt\_%'),
  user_id           TEXT        NOT NULL,
  wallet_account_id TEXT        NOT NULL,
  max_amount_cents  BIGINT      NOT NULL CHECK (max_amount_cents > 0),
  state             TEXT        NOT NULL DEFAULT 'active'
                      CHECK (state IN ('active','consumed','expired','revoked')),
  consumed_by_intent_id TEXT,
  expires_at        TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT consumed_has_intent CHECK (state <> 'consumed' OR consumed_by_intent_id IS NOT NULL)
);
CREATE INDEX qrt_user_active_idx  ON wallet_qr_tokens (user_id) WHERE state = 'active';
CREATE INDEX qrt_expiry_sweep_idx ON wallet_qr_tokens (expires_at) WHERE state = 'active';

-- merchant_payouts — one row per batch attempt; a PROJECTION of 05's saga (plan D3).
CREATE TABLE merchant_payouts (
  id                TEXT        PRIMARY KEY CHECK (id LIKE 'pyo\_%'),
  merchant_id       TEXT        NOT NULL REFERENCES merchants(id),
  amount_cents      BIGINT      NOT NULL CHECK (amount_cents > 0),
  hold_id           TEXT        NOT NULL,
  saga_id           TEXT        NOT NULL UNIQUE,
  funding_source_id TEXT        NOT NULL,
  state             TEXT        NOT NULL DEFAULT 'pending'
                      CHECK (state IN ('pending','in_flight','paid','failed','returned')),
  failure_code      TEXT,
  batch_date        DATE        NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX payouts_one_live_per_merchant_idx
  ON merchant_payouts (merchant_id) WHERE state IN ('pending','in_flight');
CREATE UNIQUE INDEX payouts_batch_idx ON merchant_payouts (merchant_id, batch_date);
CREATE INDEX payouts_state_idx ON merchant_payouts (state, updated_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON merchants, payment_intents, refunds,
  wallet_qr_tokens, merchant_payouts TO app_rw;
GRANT SELECT ON merchants, payment_intents, refunds, merchant_payouts TO wallet_recon;
