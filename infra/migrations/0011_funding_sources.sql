-- Split 04 §3 — Funding Sources. PAN-hostile by construction: there is no column in this
-- database that could hold a primary account number, and the no-PAN test proves it.

-- §3.1 PAN-hostile primitives ---------------------------------------------------------------
CREATE DOMAIN token_ref AS text
  CONSTRAINT token_ref_shape CHECK (VALUE ~ '^[a-z][a-z0-9]{1,11}_[A-Za-z0-9_-]{8,120}$');

CREATE FUNCTION contains_pan_like(t text) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT t ~ '(^|[^0-9])([0-9][ -]?){12}[0-9]([ -]?[0-9]){0,6}([^0-9]|$)' $$;

-- §3.2 funding_sources ----------------------------------------------------------------------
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
CREATE UNIQUE INDEX fs_unique_live_token ON funding_sources (user_id, provider_token)
  WHERE status <> 'unlinked';
CREATE INDEX fs_by_user ON funding_sources (user_id, created_at DESC) WHERE status <> 'unlinked';

-- §3.3 funding_source_verifications ----------------------------------------------------------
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

-- §3.4 rail_operations ------------------------------------------------------------------------
CREATE TABLE rail_operations (
  id                       text        PRIMARY KEY CHECK (id ~ '^rop_[0-9a-hjkmnp-tv-z]{26}$'),
  rail                     text        NOT NULL CHECK (rail IN ('bank','card')),
  kind                     text        NOT NULL CHECK (kind IN ('ach_debit','ach_credit',
                             'micro_deposit','card_auth','card_capture','card_refund')),
  funding_source_id        text        NOT NULL REFERENCES funding_sources(id),
  user_id                  text        NOT NULL,
  ref_id                   text,
  rail_idempotency_key     varchar(80) NOT NULL,
  amount_cents             bigint      NOT NULL CHECK (amount_cents > 0),
  currency                 char(3)     NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  status                   text        NOT NULL CHECK (status IN ('created','submitted',
                             'submitted_unknown','authorized','declined','captured','settled',
                             'returned','charged_back','failed','voided','canceled')),
  token_ref                token_ref   NOT NULL,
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
CREATE UNIQUE INDEX rop_idem  ON rail_operations (rail, rail_idempotency_key);
CREATE UNIQUE INDEX rop_trace ON rail_operations (trace_number)         WHERE trace_number IS NOT NULL;
CREATE UNIQUE INDEX rop_nref  ON rail_operations (network_reference_id) WHERE network_reference_id IS NOT NULL;
CREATE INDEX rop_open ON rail_operations (rail, status)
  WHERE status NOT IN ('settled','returned','failed','voided','canceled','declined');
CREATE INDEX rop_by_ref  ON rail_operations (ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX rop_by_date ON rail_operations (rail, expected_settlement_date);
CREATE INDEX rop_by_fs   ON rail_operations (funding_source_id, created_at DESC);

-- §3.5 rail_operation_events, settlement_files -------------------------------------------------
CREATE TABLE rail_operation_events (
  id                bigserial   PRIMARY KEY,
  rail_op_id        text        NOT NULL REFERENCES rail_operations(id),
  provider_event_id varchar(64) NOT NULL,
  event_type        varchar(48) NOT NULL,
  occurred_at       timestamptz NOT NULL,
  payload           jsonb       NOT NULL,
  recorded_at       timestamptz NOT NULL DEFAULT now(),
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

-- §3.6 simulator state --------------------------------------------------------------------------
CREATE TABLE sim_clock (
  id                boolean     PRIMARY KEY DEFAULT true CHECK (id),
  offset_ms         bigint      NOT NULL DEFAULT 0,
  frozen_at         timestamptz,
  pump_watermark    timestamptz NOT NULL DEFAULT '-infinity',
  -- §4.5 setFeeSchedule: cross-process like everything else in simulator state.
  interchange_bps   integer     NOT NULL DEFAULT 0,
  network_fee_cents integer     NOT NULL DEFAULT 0,
  updated_at        timestamptz NOT NULL DEFAULT now()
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

GRANT SELECT, INSERT, UPDATE, DELETE ON funding_sources, funding_source_verifications,
  rail_operations, rail_operation_events, settlement_files, sim_clock, sim_rail_programs,
  sim_rail_events TO app_rw;
GRANT SELECT ON funding_sources, rail_operations, settlement_files TO wallet_recon;
