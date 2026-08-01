-- Split 03 §3 — Identity & KYC. All tables prefixed kyc_, kyb_, sanctions_ or aml_.
--
-- subject_id is polymorphic (usr_* | mer_*) and carries no FK; the CHECK enforces the
-- prefix and 13 audits for orphans.
--
-- Plan D2: `users` gains `email` here, recorded as an additive 01 change. Email is contact
-- data — the same class as the phone number 0002 already stores in plaintext. Identity data
-- (name/DOB/address/government id) never appears outside ciphertext BYTEA.
ALTER TABLE users ADD COLUMN email TEXT UNIQUE;
ALTER TABLE users ADD CONSTRAINT users_email_shape
  CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$');

CREATE TYPE kyc_subject_type   AS ENUM ('user','merchant');
CREATE TYPE kyc_status         AS ENUM ('unverified','pending','manual_review','approved','rejected','suspended');
CREATE TYPE kyc_doc_type       AS ENUM ('government_id_front','government_id_back','passport','selfie',
                                        'proof_of_address','business_formation','ownership_chart');
CREATE TYPE kyc_doc_state      AS ENUM ('awaiting_upload','uploaded','abandoned');
CREATE TYPE kyc_actor_type     AS ENUM ('system','subject','provider','screener','agent');
CREATE TYPE kyc_review_kind    AS ENUM ('provider_pend','provider_timeout','sanctions_fuzzy','sanctions_hit');
CREATE TYPE kyc_review_state   AS ENUM ('open','decided','withdrawn');
CREATE TYPE kyc_decision       AS ENUM ('approve','reject');
CREATE TYPE screening_decision AS ENUM ('clear','fuzzy','hit');
CREATE TYPE screening_context  AS ENUM ('onboarding','list_refresh','movement');
CREATE TYPE aml_case_state     AS ENUM ('open','referred','closed_no_action');

-- One row per subject. This is the row the hard gate reads.
CREATE TABLE kyc_profiles (
  subject_id            TEXT        PRIMARY KEY,
  subject_type          kyc_subject_type NOT NULL,
  status                kyc_status  NOT NULL DEFAULT 'unverified',
  status_reason         TEXT,                       -- reason CODE only, never free text
  attempt               SMALLINT    NOT NULL DEFAULT 1,
  provider_name         TEXT,
  provider_ref          TEXT,
  provider_verdict_seq  INTEGER     NOT NULL DEFAULT 0,
  screened_list_version TEXT,
  screened_at           TIMESTAMPTZ,
  submitted_at          TIMESTAMPTZ,
  decided_at            TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kyc_profiles_prefix CHECK (
    (subject_type = 'user'     AND subject_id LIKE 'usr\_%') OR
    (subject_type = 'merchant' AND subject_id LIKE 'mer\_%')),
  CONSTRAINT kyc_profiles_attempt   CHECK (attempt BETWEEN 1 AND 3),
  CONSTRAINT kyc_profiles_decided   CHECK (status IN ('unverified','pending','manual_review') OR decided_at IS NOT NULL),
  CONSTRAINT kyc_profiles_screened  CHECK (status <> 'approved' OR screened_list_version IS NOT NULL)
);
CREATE UNIQUE INDEX kyc_profiles_provider_ref_key ON kyc_profiles (provider_name, provider_ref)
  WHERE provider_ref IS NOT NULL;
CREATE INDEX kyc_profiles_queue_idx    ON kyc_profiles (status, updated_at) WHERE status IN ('pending','manual_review');
CREATE INDEX kyc_profiles_rescreen_idx ON kyc_profiles (screened_list_version) WHERE status = 'approved';

-- CIP payload. Nothing here is readable without KMS. One row per attempt; the current one
-- has superseded_at IS NULL.
CREATE TABLE kyc_cip_records (
  subject_id         TEXT        NOT NULL REFERENCES kyc_profiles(subject_id) ON DELETE RESTRICT,
  attempt            SMALLINT    NOT NULL,
  enc_version        SMALLINT    NOT NULL DEFAULT 1,
  kms_key_id         TEXT        NOT NULL,
  dek_wrapped        BYTEA       NOT NULL,
  iv                 BYTEA       NOT NULL,
  auth_tag           BYTEA       NOT NULL,
  ciphertext         BYTEA       NOT NULL,
  gov_id_fingerprint BYTEA       NOT NULL,          -- HMAC-SHA256(normalized id value)
  name_fingerprint   BYTEA       NOT NULL,          -- HMAC-SHA256(normalized name|dob|country)
  superseded_at      TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (subject_id, attempt),
  CONSTRAINT kyc_cip_iv_len  CHECK (octet_length(iv) = 12),
  CONSTRAINT kyc_cip_tag_len CHECK (octet_length(auth_tag) = 16),
  CONSTRAINT kyc_cip_fp_len  CHECK (octet_length(gov_id_fingerprint) = 32 AND octet_length(name_fingerprint) = 32)
);
CREATE UNIQUE INDEX kyc_cip_gov_id_unique ON kyc_cip_records (gov_id_fingerprint) WHERE superseded_at IS NULL;
CREATE INDEX        kyc_cip_name_fp_idx   ON kyc_cip_records (name_fingerprint)   WHERE superseded_at IS NULL;

-- Beneficial owners of a merchant. Each is itself a CIP subject and is screened individually.
CREATE TABLE kyb_beneficial_owners (
  id                 TEXT        PRIMARY KEY,
  merchant_id        TEXT        NOT NULL REFERENCES kyc_profiles(subject_id) ON DELETE RESTRICT,
  role               TEXT        NOT NULL,
  ownership_bps      INTEGER     NOT NULL DEFAULT 0,
  enc_version SMALLINT NOT NULL DEFAULT 1, kms_key_id TEXT NOT NULL, dek_wrapped BYTEA NOT NULL,
  iv BYTEA NOT NULL, auth_tag BYTEA NOT NULL, ciphertext BYTEA NOT NULL, name_fingerprint BYTEA NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kyb_owner_id_prefix CHECK (id LIKE 'kyo\_%'),
  CONSTRAINT kyb_owner_role  CHECK (role IN ('beneficial_owner','control_person')),
  CONSTRAINT kyb_owner_bps   CHECK (ownership_bps BETWEEN 0 AND 10000),
  CONSTRAINT kyb_owner_share CHECK (role = 'control_person' OR ownership_bps >= 2500),
  CONSTRAINT kyb_owner_iv_len  CHECK (octet_length(iv) = 12),
  CONSTRAINT kyb_owner_tag_len CHECK (octet_length(auth_tag) = 16),
  CONSTRAINT kyb_owner_fp_len  CHECK (octet_length(name_fingerprint) = 32)
);
CREATE INDEX kyb_owners_merchant_idx ON kyb_beneficial_owners (merchant_id);

CREATE TABLE kyc_documents (
  id                TEXT        PRIMARY KEY,
  subject_id        TEXT        NOT NULL REFERENCES kyc_profiles(subject_id) ON DELETE RESTRICT,
  attempt           SMALLINT    NOT NULL,
  doc_type          kyc_doc_type NOT NULL,
  state             kyc_doc_state NOT NULL DEFAULT 'awaiting_upload',
  s3_bucket         TEXT        NOT NULL,
  s3_key            TEXT        NOT NULL,
  content_type      TEXT        NOT NULL,
  byte_size         INTEGER,
  sha256            BYTEA,
  upload_expires_at TIMESTAMPTZ NOT NULL,
  uploaded_at       TIMESTAMPTZ,
  retain_until      TIMESTAMPTZ,                    -- stamped at subject closure (split 10)
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kyc_doc_id_prefix  CHECK (id LIKE 'kyd\_%'),
  CONSTRAINT kyc_doc_ctype    CHECK (content_type IN ('image/jpeg','image/png','application/pdf')),
  CONSTRAINT kyc_doc_size     CHECK (byte_size IS NULL OR byte_size BETWEEN 1 AND 15728640),
  CONSTRAINT kyc_doc_uploaded CHECK ((state = 'uploaded') = (uploaded_at IS NOT NULL AND sha256 IS NOT NULL))
);
CREATE UNIQUE INDEX kyc_doc_s3_key_uniq ON kyc_documents (s3_bucket, s3_key);
CREATE UNIQUE INDEX kyc_doc_slot_uniq   ON kyc_documents (subject_id, attempt, doc_type) WHERE state <> 'abandoned';
CREATE INDEX        kyc_doc_sweep_idx   ON kyc_documents (upload_expires_at) WHERE state = 'awaiting_upload';

-- Append-only. One row per APPLIED transition; a refused transition writes nothing.
CREATE TABLE kyc_status_history (
  id             BIGSERIAL   PRIMARY KEY,
  subject_id     TEXT        NOT NULL,
  from_status    kyc_status,
  to_status      kyc_status  NOT NULL,
  event          TEXT        NOT NULL,              -- transition id from §6.2
  actor_type     kyc_actor_type NOT NULL,
  actor_id       TEXT,
  reason_code    TEXT,
  review_id      TEXT,
  screening_id   TEXT,
  correlation_id TEXT        NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX kyc_history_subject_idx ON kyc_status_history (subject_id, id);

CREATE FUNCTION kyc_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'kyc_status_history is append-only'; END $$;
CREATE TRIGGER kyc_history_no_mutate BEFORE UPDATE OR DELETE ON kyc_status_history
  FOR EACH ROW EXECUTE FUNCTION kyc_history_immutable();

CREATE TABLE kyc_reviews (
  id                 TEXT        PRIMARY KEY,
  subject_id         TEXT        NOT NULL REFERENCES kyc_profiles(subject_id) ON DELETE RESTRICT,
  kind               kyc_review_kind NOT NULL,
  state              kyc_review_state NOT NULL DEFAULT 'open',
  required_approvals SMALLINT    NOT NULL,
  screening_id       TEXT,
  decision           kyc_decision,
  decided_at         TIMESTAMPTZ,
  sla_due_at         TIMESTAMPTZ NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kyc_review_id_prefix CHECK (id LIKE 'kyr\_%'),
  CONSTRAINT kyc_review_approvals CHECK (required_approvals BETWEEN 1 AND 2),
  CONSTRAINT kyc_review_decided   CHECK ((state = 'decided') = (decision IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT kyc_review_sanctions CHECK (kind NOT IN ('sanctions_fuzzy','sanctions_hit') OR required_approvals = 2)
);
CREATE UNIQUE INDEX kyc_review_one_open_idx ON kyc_reviews (subject_id) WHERE state = 'open';
CREATE INDEX        kyc_review_queue_idx    ON kyc_reviews (kind, sla_due_at) WHERE state = 'open';

-- The PK is the four-eyes rule: one agent cannot vote twice.
CREATE TABLE kyc_review_votes (
  review_id  TEXT        NOT NULL REFERENCES kyc_reviews(id) ON DELETE RESTRICT,
  agent_id   TEXT        NOT NULL,
  vote       kyc_decision NOT NULL,
  note       TEXT,                                  -- agent-authored; never logged, never in an event
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (review_id, agent_id),
  CONSTRAINT kyc_vote_note_len CHECK (note IS NULL OR length(note) <= 500)
);

-- The AML evidence trail. One row per (movement, counterparty), plus onboarding and
-- list-refresh screens. Monthly partitions, same shape as ledger_entries: no DEFAULT
-- partition — misfiling must be an outage before it is silent.
CREATE TABLE sanctions_screenings (
  id                 TEXT        NOT NULL,
  context            screening_context NOT NULL,
  subject_id         TEXT,
  counterparty_kind  TEXT        NOT NULL,
  counterparty_ref   TEXT,
  query_fingerprint  BYTEA       NOT NULL,          -- HMAC of the normalized query. Never the name.
  list_version       TEXT        NOT NULL,
  decision           screening_decision NOT NULL,
  score              NUMERIC(4,3),
  matched_list       TEXT,
  matched_entry_id   TEXT,
  ref_id             TEXT,
  amount_cents       BIGINT,
  cached             BOOLEAN     NOT NULL DEFAULT false,
  latency_ms         INTEGER     NOT NULL,
  screener_name      TEXT        NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (id, created_at),
  CONSTRAINT sanctions_id_prefix CHECK (id LIKE 'scr\_%'),
  CONSTRAINT sanctions_fp_len   CHECK (octet_length(query_fingerprint) = 32),
  CONSTRAINT sanctions_matched  CHECK (decision = 'clear' OR (matched_list IS NOT NULL AND matched_entry_id IS NOT NULL)),
  CONSTRAINT sanctions_movement CHECK (context <> 'movement' OR ref_id IS NOT NULL)
) PARTITION BY RANGE (created_at);

CREATE INDEX sanctions_subject_idx ON sanctions_screenings (subject_id, created_at DESC);
CREATE INDEX sanctions_ref_idx     ON sanctions_screenings (ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX sanctions_open_idx    ON sanctions_screenings (decision, created_at) WHERE decision <> 'clear';

-- Cloned from 02's create_ledger_partition: idempotent, month-aligned, callable by the same
-- partition-maintenance job.
CREATE FUNCTION create_sanctions_partition(month_start date) RETURNS void
  LANGUAGE plpgsql AS $$
  DECLARE
    from_ts timestamptz := date_trunc('month', month_start);
    to_ts   timestamptz := from_ts + interval '1 month';
    part    text := 'sanctions_screenings_' || to_char(from_ts, 'YYYYMM');
  BEGIN
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF sanctions_screenings FOR VALUES FROM (%L) TO (%L)',
      part, from_ts, to_ts);
  END $$;

-- 4 months of runway forward, matching 02's seed — plus 6 months BACK: screening
-- evidence is backdated by replays and by 03's frozen test clocks (July 2026), and a
-- fresh environment must accept those rows. Found the hard way on 2026-08-01, when
-- "now()" rolled past the frozen clocks' month and every July insert lost its
-- partition. Re-arms if the frozen clocks fall more than 6 months behind the calendar;
-- the durable fix is relative clocks in 03's suites.
SELECT create_sanctions_partition((date_trunc('month', now())::date + (n || ' month')::interval)::date)
  FROM generate_series(-6, 3) AS n;

CREATE TABLE aml_cases (
  id           TEXT        PRIMARY KEY,
  subject_id   TEXT        NOT NULL REFERENCES kyc_profiles(subject_id) ON DELETE RESTRICT,
  trigger      TEXT        NOT NULL,
  screening_id TEXT,
  state        aml_case_state NOT NULL DEFAULT 'open',
  opened_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at    TIMESTAMPTZ,
  closed_by    TEXT,
  CONSTRAINT aml_case_id_prefix CHECK (id LIKE 'aml\_%'),
  CONSTRAINT aml_case_closed CHECK ((state = 'open') = (closed_at IS NULL))
);
CREATE INDEX aml_cases_open_idx ON aml_cases (state, opened_at) WHERE state = 'open';

CREATE TABLE sanctions_list_versions (
  version     TEXT        PRIMARY KEY,
  source      TEXT        NOT NULL,
  entry_count INTEGER     NOT NULL,
  loaded_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Grants. app_rw gets DML (history/screenings mutations are stopped by trigger/append use,
-- not by grants — same posture as 02's ledger_entries, where the trigger is the guarantee).
-- read_side_ro deliberately gets NOTHING here: 09 consumes kyc.* events, never these tables,
-- and PII-adjacent rows must not be readable by the read side at all.
GRANT SELECT, INSERT, UPDATE, DELETE ON kyc_profiles, kyc_cip_records, kyb_beneficial_owners,
  kyc_documents, kyc_status_history, kyc_reviews, kyc_review_votes, sanctions_screenings,
  aml_cases, sanctions_list_versions TO app_rw;
GRANT SELECT ON kyc_profiles, kyc_status_history, kyc_reviews, aml_cases TO wallet_audit_reader;
