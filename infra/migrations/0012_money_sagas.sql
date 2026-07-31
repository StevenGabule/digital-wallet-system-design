-- Split 05 §3 — the saga orchestrator's state. Ids use 01's grammar (plan §1);
-- ref ids are 02's ref_* text.

CREATE TYPE saga_kind   AS ENUM ('topup', 'cashout', 'merchant_payout');
CREATE TYPE saga_rail   AS ENUM ('bank', 'card');
CREATE TYPE saga_status AS ENUM (
  'created', 'reserved', 'rail_submitted', 'pending_settlement',
  'rail_indeterminate', 'compensating',
  'settled', 'failed', 'returned', 'needs_operator');

CREATE TABLE money_sagas (
  id                     text        PRIMARY KEY CHECK (id LIKE 'sag\_%'),
  kind                   saga_kind   NOT NULL,
  status                 saga_status NOT NULL DEFAULT 'created',
  rail                   saga_rail   NOT NULL,

  initiator_id           text        NOT NULL,
  source_account_id      text        NOT NULL,
  destination_account_id text        NOT NULL,
  funding_source_id      text        NOT NULL,

  amount_cents           bigint      NOT NULL,
  currency               char(3)     NOT NULL DEFAULT 'USD',

  hold_id                text        NULL,
  ref_id                 text        NOT NULL CHECK (ref_id LIKE 'ref\_%'),
  reversal_ref_id        text        NULL CHECK (reversal_ref_id IS NULL OR reversal_ref_id LIKE 'ref\_%'),
  txn_id                 text        NULL,

  rail_idempotency_key   text        NOT NULL,
  rail_reference         text        NULL,
  rail_outcome_rank      smallint    NOT NULL DEFAULT 0,
  rail_return_code       text        NULL,

  attempt_count          smallint    NOT NULL DEFAULT 0,
  next_attempt_at        timestamptz NULL,
  indeterminate_since    timestamptz NULL,
  deadline_at            timestamptz NULL,
  last_error_code        text        NULL,
  last_error_detail      text        NULL,

  resolved_by            text        NULL,
  resolved_at            timestamptz NULL,
  resolution             text        NULL CHECK (resolution IN ('force_settle','force_compensate','write_off')),

  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  terminal_at            timestamptz NULL,

  CONSTRAINT money_sagas_amount_positive   CHECK (amount_cents > 0),
  CONSTRAINT money_sagas_currency_usd      CHECK (currency = 'USD'),
  CONSTRAINT money_sagas_distinct_accounts CHECK (source_account_id <> destination_account_id),
  CONSTRAINT money_sagas_cashout_is_bank   CHECK (kind = 'topup' OR rail = 'bank'),
  CONSTRAINT money_sagas_terminal_stamped  CHECK (
    (status IN ('settled','failed','returned','needs_operator')) = (terminal_at IS NOT NULL)),
  CONSTRAINT money_sagas_resolution_shape  CHECK (
    (resolution IS NULL) = (resolved_by IS NULL) AND (resolved_by IS NULL) = (resolved_at IS NULL)),
  CONSTRAINT money_sagas_reversal_distinct CHECK (reversal_ref_id IS NULL OR reversal_ref_id <> ref_id)
);

CREATE UNIQUE INDEX money_sagas_rail_idem_uq ON money_sagas (rail, rail_idempotency_key);
CREATE UNIQUE INDEX money_sagas_rail_ref_uq
  ON money_sagas (rail, rail_reference) WHERE rail_reference IS NOT NULL;
CREATE INDEX money_sagas_due_idx
  ON money_sagas (next_attempt_at)
  WHERE status IN ('created','reserved','rail_submitted','pending_settlement',
                   'rail_indeterminate','compensating')
    AND next_attempt_at IS NOT NULL;
CREATE INDEX money_sagas_ref_idx     ON money_sagas (ref_id);
CREATE INDEX money_sagas_subject_idx ON money_sagas (initiator_id, created_at DESC);

-- §3.2 — the idempotency ledger for steps.
CREATE TYPE saga_step AS ENUM (
  'reserve', 'submit_rail', 'post_pending', 'settle_entries',
  'probe_rail', 'compensate_release', 'compensate_reverse');
CREATE TYPE step_status AS ENUM ('started', 'succeeded', 'failed');

CREATE TABLE saga_step_executions (
  id              bigserial   PRIMARY KEY,
  saga_id         text        NOT NULL REFERENCES money_sagas(id),
  step            saga_step   NOT NULL,
  attempt         smallint    NOT NULL,
  status          step_status NOT NULL,
  idempotency_key text        NOT NULL,
  request_hash    text        NOT NULL,
  response        jsonb       NULL,
  error_code      text        NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz NULL,

  CONSTRAINT sse_attempt_positive CHECK (attempt >= 1),
  CONSTRAINT sse_finished_shape   CHECK ((status = 'started') = (finished_at IS NULL))
);

CREATE UNIQUE INDEX sse_attempt_uq ON saga_step_executions (saga_id, step, attempt);
-- The load-bearing line: a step succeeds AT MOST ONCE, ever.
CREATE UNIQUE INDEX sse_one_success_uq
  ON saga_step_executions (saga_id, step) WHERE status = 'succeeded';
CREATE INDEX sse_saga_idx ON saga_step_executions (saga_id, step);

-- §3.3 — inbound rail events. The PK is the entire duplicate-webhook defence.
CREATE TYPE webhook_provider     AS ENUM ('ach', 'card');
CREATE TYPE webhook_event_status AS ENUM ('processing', 'applied', 'ignored', 'parked', 'rejected');

CREATE TABLE webhook_events (
  provider          webhook_provider     NOT NULL,
  provider_event_id text                 NOT NULL,
  status            webhook_event_status NOT NULL,
  event_type        text                 NOT NULL,
  rail_reference    text                 NULL,
  saga_id           text                 NULL REFERENCES money_sagas(id),
  outcome_rank      smallint             NOT NULL,
  body_sha256       text                 NOT NULL,
  signature_header  text                 NOT NULL,
  -- Allow-listed parsed fields (§6.7): never the raw body.
  return_code       text                 NULL,
  amount_cents      bigint               NULL,
  provider_sent_at  timestamptz          NULL,
  received_at       timestamptz          NOT NULL DEFAULT now(),
  applied_at        timestamptz          NULL,
  ignore_reason     text                 NULL,
  attempt_count     smallint             NOT NULL DEFAULT 0,

  PRIMARY KEY (provider, provider_event_id),
  CONSTRAINT we_applied_shape CHECK ((status = 'applied') = (applied_at IS NOT NULL))
);

CREATE INDEX we_saga_idx    ON webhook_events (saga_id, received_at);
CREATE INDEX we_pending_idx ON webhook_events (received_at) WHERE status = 'processing';
CREATE INDEX we_parked_idx  ON webhook_events (received_at) WHERE status = 'parked';

GRANT SELECT, INSERT, UPDATE, DELETE ON money_sagas, saga_step_executions, webhook_events TO app_rw;
GRANT SELECT ON money_sagas, saga_step_executions, webhook_events TO wallet_recon;
