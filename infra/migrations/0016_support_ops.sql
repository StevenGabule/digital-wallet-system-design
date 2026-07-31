-- Split 10 §3 — disputes, reversals, freezes, suspense, and the immutable audit store.
-- reverses_ref_id and (account_id, created_at) already ship with 0006; only the partial
-- reverses index is new here.

CREATE INDEX idx_entries_reverses_ref
  ON ledger_entries (reverses_ref_id) WHERE reverses_ref_id IS NOT NULL;

-- §6.3: the header projection needs one more lifecycle value ('reversed' already exists).
-- Allowed inside the runner's transaction on PG16; deliberately not USED in this file.
ALTER TYPE transaction_status ADD VALUE IF NOT EXISTS 'partially_reversed';

-- ── §3.2 the freeze guard — the layer that cannot be bypassed ─────────────────────────────
-- A leg carrying reverses_ref_id is by definition a platform correction; a freeze must
-- never block the platform from correcting itself. Credits pass: inbound money is not what
-- a freeze exists to stop.
CREATE OR REPLACE FUNCTION ledger_freeze_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.direction = 'debit'
     AND NEW.reverses_ref_id IS NULL
     AND EXISTS (SELECT 1 FROM accounts a
                  WHERE a.id = NEW.account_id AND a.status = 'frozen')
  THEN
    RAISE EXCEPTION 'account % is frozen', NEW.account_id USING ERRCODE = '55006';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER ledger_entries_freeze_guard
  BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_freeze_guard();

-- ── §3.3 disputes ─────────────────────────────────────────────────────────────────────────
CREATE TYPE dispute_source AS ENUM ('customer', 'network');
CREATE TYPE dispute_status AS ENUM
  ('open', 'under_review', 'evidence_submitted', 'won', 'lost', 'closed');
CREATE TYPE dispute_resolution AS ENUM
  ('reversed_full', 'reversed_partial', 'denied', 'withdrawn',
   'response_window_expired', 'network_upheld', 'network_reversed');

CREATE TABLE disputes (
  id                  text PRIMARY KEY CHECK (id LIKE 'dsp\_%'),
  source              dispute_source NOT NULL,
  status              dispute_status NOT NULL DEFAULT 'open',
  resolution          dispute_resolution,
  claimant_user_id    text,
  subject_ref_id      text NOT NULL,
  subject_txn_id      text NOT NULL,
  subject_account_id  text NOT NULL,
  amount_cents        bigint NOT NULL CHECK (amount_cents > 0),
  currency            char(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  reason_code         text NOT NULL,
  reason_text         text,
  network_case_id     text,
  network_reason_code text,
  respond_by_at       timestamptz,
  assigned_agent_id   text,
  opened_at           timestamptz NOT NULL DEFAULT now(),
  resolved_at         timestamptz,
  closed_at           timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT disputes_network_shape CHECK (
    source <> 'network'
    OR (network_case_id IS NOT NULL AND network_reason_code IS NOT NULL
        AND respond_by_at IS NOT NULL)),
  CONSTRAINT disputes_customer_shape CHECK (
    source <> 'customer' OR claimant_user_id IS NOT NULL),
  CONSTRAINT disputes_resolution_shape CHECK (
    (status IN ('won', 'lost', 'closed')) = (resolution IS NOT NULL)),
  CONSTRAINT disputes_closed_shape CHECK (
    (status = 'closed') = (closed_at IS NOT NULL))
);

CREATE UNIQUE INDEX disputes_one_live_customer_claim
  ON disputes (subject_ref_id, claimant_user_id)
  WHERE source = 'customer' AND status <> 'closed';
CREATE UNIQUE INDEX disputes_network_case_uniq
  ON disputes (network_case_id) WHERE network_case_id IS NOT NULL;
CREATE INDEX disputes_deadline_sweep ON disputes (respond_by_at)
  WHERE source = 'network' AND status IN ('open', 'under_review', 'evidence_submitted');
CREATE INDEX disputes_agent_queue   ON disputes (status, assigned_agent_id, opened_at DESC);
CREATE INDEX disputes_by_subject    ON disputes (subject_ref_id);
CREATE INDEX disputes_by_claimant   ON disputes (claimant_user_id, opened_at DESC);

CREATE TABLE dispute_transitions (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  dispute_id   text NOT NULL REFERENCES disputes(id),
  from_status  dispute_status,
  to_status    dispute_status NOT NULL,
  actor_kind   text NOT NULL CHECK (actor_kind IN ('user', 'agent', 'system')),
  actor_id     text NOT NULL,
  reason_code  text NOT NULL,
  reason_text  text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispute_transitions_by_dispute ON dispute_transitions (dispute_id, id);

CREATE TABLE dispute_evidence (
  id                text PRIMARY KEY CHECK (id LIKE 'evd\_%'),
  dispute_id        text NOT NULL REFERENCES disputes(id),
  submitted_by_kind text NOT NULL CHECK (submitted_by_kind IN ('user', 'agent')),
  submitted_by_id   text NOT NULL,
  s3_key            text NOT NULL,
  content_type      text NOT NULL,
  byte_size         bigint NOT NULL CHECK (byte_size > 0 AND byte_size <= 10485760),
  sha256            char(64) NOT NULL,
  note              text,
  submitted_to_network_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispute_evidence_by_dispute ON dispute_evidence (dispute_id, created_at);

-- ── §3.4 reversal requests — where four-eyes lives, in the storage layer ──────────────────
CREATE TYPE reversal_shape AS ENUM
  ('full_reversal', 'partial_reversal', 'representment_restore', 'suspense_write_off');
CREATE TYPE reversal_status AS ENUM
  ('pending_approval', 'approved', 'executed', 'rejected', 'expired');

CREATE TABLE reversal_requests (
  id                    text PRIMARY KEY CHECK (id LIKE 'rvr\_%'),
  shape                 reversal_shape NOT NULL,
  status                reversal_status NOT NULL DEFAULT 'pending_approval',
  original_ref_id       text,
  suspense_position_id  text,
  dispute_id            text REFERENCES disputes(id),
  amount_cents          bigint NOT NULL CHECK (amount_cents > 0),
  requires_approval     boolean NOT NULL,
  requested_by_agent_id text NOT NULL,
  requested_by_scopes   text[] NOT NULL,
  requested_at          timestamptz NOT NULL DEFAULT now(),
  approved_by_agent_id  text,
  approved_at           timestamptz,
  rejected_reason       text,
  executed_ref_id       text,
  executed_at           timestamptz,
  expires_at            timestamptz NOT NULL,
  reason_code           text NOT NULL,
  reason_text           text,
  CONSTRAINT rvr_no_self_approval CHECK (
    approved_by_agent_id IS NULL OR approved_by_agent_id <> requested_by_agent_id),
  -- requires_approval is FROZEN at request time: lowering the config threshold afterwards
  -- cannot make a pending high-value request single-signature.
  CONSTRAINT rvr_four_eyes CHECK (
    status <> 'executed' OR requires_approval = false
    OR approved_by_agent_id IS NOT NULL),
  CONSTRAINT rvr_executed_shape CHECK ((status = 'executed') = (executed_ref_id IS NOT NULL)),
  CONSTRAINT rvr_approved_shape CHECK ((approved_by_agent_id IS NULL) = (approved_at IS NULL)),
  CONSTRAINT rvr_rejected_shape CHECK ((status = 'rejected') = (rejected_reason IS NOT NULL)),
  CONSTRAINT rvr_target_shape CHECK (
    CASE shape
      WHEN 'suspense_write_off'
        THEN suspense_position_id IS NOT NULL AND original_ref_id IS NULL
      ELSE original_ref_id IS NOT NULL AND suspense_position_id IS NULL
    END)
);

CREATE UNIQUE INDEX rvr_executed_ref_uniq
  ON reversal_requests (executed_ref_id) WHERE executed_ref_id IS NOT NULL;
CREATE INDEX rvr_pending_sweep ON reversal_requests (expires_at)
  WHERE status IN ('pending_approval', 'approved');
CREATE INDEX rvr_by_original ON reversal_requests (original_ref_id)
  WHERE original_ref_id IS NOT NULL;
CREATE INDEX rvr_by_dispute  ON reversal_requests (dispute_id);
CREATE INDEX rvr_approval_queue ON reversal_requests (status, requested_at DESC);

-- ── §3.5 account freezes — freezes STACK ──────────────────────────────────────────────────
CREATE TABLE account_freezes (
  id                text PRIMARY KEY CHECK (id LIKE 'frz\_%'),
  account_id        text NOT NULL,
  user_id           text NOT NULL,
  origin            text NOT NULL CHECK (origin IN ('risk', 'agent', 'legal', 'dispute')),
  actor_kind        text NOT NULL CHECK (actor_kind IN ('agent', 'system')),
  actor_id          text NOT NULL,
  reason_code       text NOT NULL,
  reason_text       text,
  inflight_saga_ids text[] NOT NULL DEFAULT '{}',
  applied_at        timestamptz NOT NULL DEFAULT now(),
  released_at       timestamptz,
  released_by_agent_id          text,
  released_approved_by_agent_id text,
  release_reason_code           text,
  CONSTRAINT frz_release_shape CHECK (
    (released_at IS NULL) = (released_by_agent_id IS NULL)),
  -- A single compromised support account must not unwind the async fraud control (M5).
  CONSTRAINT frz_risk_release_four_eyes CHECK (
    released_at IS NULL OR origin <> 'risk'
    OR (released_approved_by_agent_id IS NOT NULL
        AND released_approved_by_agent_id <> released_by_agent_id))
);
CREATE INDEX account_freezes_active  ON account_freezes (account_id) WHERE released_at IS NULL;
CREATE INDEX account_freezes_by_user ON account_freezes (user_id, applied_at DESC);

-- ── §3.6 suspense positions ───────────────────────────────────────────────────────────────
CREATE TABLE suspense_positions (
  id                   text PRIMARY KEY CHECK (id LIKE 'spn\_%'),
  opened_by_ref_id     text NOT NULL,
  original_ref_id      text NOT NULL,
  dispute_id           text REFERENCES disputes(id),
  shortfall_account_id text NOT NULL,
  suspense_account_id  text NOT NULL,
  amount_cents         bigint NOT NULL CHECK (amount_cents > 0),
  status               text NOT NULL DEFAULT 'open'
                         CHECK (status IN ('open', 'written_off')),
  opened_at            timestamptz NOT NULL DEFAULT now(),
  resolved_ref_id      text,
  resolved_at          timestamptz,
  CONSTRAINT spn_resolved_shape CHECK ((status = 'written_off') = (resolved_ref_id IS NOT NULL))
);
CREATE UNIQUE INDEX suspense_positions_by_opening_ref ON suspense_positions (opened_by_ref_id);
CREATE INDEX suspense_positions_open ON suspense_positions (opened_at) WHERE status = 'open';
CREATE INDEX suspense_positions_by_shortfall ON suspense_positions (shortfall_account_id);

GRANT SELECT, INSERT, UPDATE ON disputes, dispute_transitions, dispute_evidence,
  reversal_requests, account_freezes, suspense_positions TO app_rw;
GRANT SELECT, INSERT, UPDATE ON disputes, dispute_transitions, dispute_evidence,
  reversal_requests, account_freezes, suspense_positions TO read_side_ro;
GRANT USAGE, SELECT ON SEQUENCE dispute_transitions_id_seq TO app_rw;
GRANT SELECT ON disputes, reversal_requests, suspense_positions, account_freezes TO wallet_recon;

-- ── §3.7 the immutable audit store — GLOBAL schema, idempotent + race-guarded DDL ─────────
-- Parallel test schemas share one cluster (0003's lesson). audit.* has NO foreign keys into
-- public (by design: the record must survive partition archival), which is also exactly what
-- makes one shared schema safe under per-schema test isolation.
-- The audit schema is CLUSTER-SHARED across per-schema test runs. Every statement below
-- (extension, schema, table, CREATE OR REPLACE functions, triggers, grants) races its
-- siblings; the advisory xact lock serialises the whole section — one worker at a time.
SELECT pg_advisory_xact_lock(hashtext('wallet_audit_schema_ddl'));

-- IF NOT EXISTS still loses the race on the catalog's unique index under concurrent
-- workers (0003's CREATE ROLE lesson, verified by migrate-concurrent) — guard both.
-- WITH SCHEMA public: the runner's search_path is the per-schema one, and an extension
-- installed there vanishes with the schema and is invisible to the audit trigger.
DO $$ BEGIN
  CREATE EXTENSION pgcrypto WITH SCHEMA public;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
  BEGIN
    ALTER EXTENSION pgcrypto SET SCHEMA public;
  EXCEPTION WHEN OTHERS THEN NULL; -- already in public, or concurrently moved
  END;
END $$;
DO $$ BEGIN CREATE SCHEMA audit;
EXCEPTION WHEN duplicate_schema OR unique_violation THEN NULL; END $$;

DO $$ BEGIN
  CREATE TABLE audit.support_actions (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    chain_key      text NOT NULL,
    chain_seq      bigint NOT NULL,
    occurred_at    timestamptz NOT NULL DEFAULT now(),
    correlation_id text NOT NULL,
    actor_kind     text NOT NULL CHECK (actor_kind IN ('agent', 'system', 'user')),
    actor_id       text NOT NULL,
    actor_scopes   text[] NOT NULL,
    actor_ip       inet,
    action         text NOT NULL,
    subject_kind   text NOT NULL,
    subject_id     text NOT NULL,
    before_json    jsonb,
    after_json     jsonb,
    reason_code    text,
    reason_text    text,
    prev_hash      char(64) NOT NULL,
    record_hash    char(64) NOT NULL,
    CONSTRAINT support_actions_chain_uniq UNIQUE (chain_key, chain_seq)
  );
  CREATE INDEX support_actions_by_subject
    ON audit.support_actions (subject_kind, subject_id, occurred_at DESC);
  CREATE INDEX support_actions_by_actor ON audit.support_actions (actor_id, occurred_at DESC);
  CREATE INDEX support_actions_by_time  ON audit.support_actions (occurred_at DESC);
EXCEPTION WHEN duplicate_table OR unique_violation THEN NULL; END $$;

-- Byte-stable serialisation the verifier reproduces years later. IMMUTABLE on purpose.
CREATE OR REPLACE FUNCTION audit.canonical(r audit.support_actions) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object(
    'chain_key', r.chain_key,
    'chain_seq', r.chain_seq,
    'occurred_at', to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'correlation_id', r.correlation_id,
    'actor_kind', r.actor_kind,
    'actor_id', r.actor_id,
    'actor_scopes', to_jsonb(r.actor_scopes),
    'actor_ip', COALESCE(host(r.actor_ip), ''),
    'action', r.action,
    'subject_kind', r.subject_kind,
    'subject_id', r.subject_id,
    'before_json', COALESCE(r.before_json, 'null'::jsonb),
    'after_json', COALESCE(r.after_json, 'null'::jsonb),
    'reason_code', COALESCE(r.reason_code, ''),
    'reason_text', COALESCE(r.reason_text, '')
  )::text
$$;

-- SECURITY DEFINER: the application supplies only the payload; it cannot influence
-- chain_seq, prev_hash, or record_hash.
CREATE OR REPLACE FUNCTION audit.chain_link() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = audit, public, pg_catalog AS $$
DECLARE prev RECORD;
BEGIN
  SELECT a.chain_seq, a.record_hash INTO prev FROM audit.support_actions a
   WHERE a.chain_key = NEW.chain_key ORDER BY a.chain_seq DESC LIMIT 1;
  NEW.chain_seq   := COALESCE(prev.chain_seq, 0) + 1;
  NEW.prev_hash   := COALESCE(prev.record_hash, repeat('0', 64));
  NEW.record_hash := encode(digest(NEW.prev_hash || audit.canonical(NEW), 'sha256'), 'hex');
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION audit.reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit.support_actions is append-only (attempted %)', TG_OP
    USING ERRCODE = '55006';
END $$;

-- Triggers, not RULEs: a store that lies about accepting a DELETE is worse than none.
DO $$ BEGIN
  CREATE TRIGGER support_actions_chain BEFORE INSERT ON audit.support_actions
    FOR EACH ROW EXECUTE FUNCTION audit.chain_link();
  CREATE TRIGGER support_actions_no_update BEFORE UPDATE ON audit.support_actions
    FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();
  CREATE TRIGGER support_actions_no_delete BEFORE DELETE ON audit.support_actions
    FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();
  CREATE TRIGGER support_actions_no_truncate BEFORE TRUNCATE ON audit.support_actions
    FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

REVOKE ALL ON audit.support_actions FROM PUBLIC;
GRANT USAGE  ON SCHEMA audit TO app_rw, wallet_audit_reader;
GRANT INSERT ON audit.support_actions TO app_rw;                -- INSERT and nothing else
GRANT SELECT ON audit.support_actions TO wallet_audit_reader;   -- SELECT and nothing else
