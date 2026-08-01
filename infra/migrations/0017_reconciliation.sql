-- Split 11 §3 — reconciliation: files, runs, records, expectations, breaks,
-- resolutions, the posting guard, and drift checkpoints.
--
-- Deviations from the spec DDL, per 11-reconciliation/plan.md:
--   D6: recon_resolutions immutability is enforced with RAISE triggers, not
--       DO INSTEAD NOTHING rules — a store that silently swallows a DELETE lies
--       about accepting it (10's audit-store precedent).
--   Id columns use the repo's LIKE-prefix convention; ledger refs minted by this
--   split are derived 'rcn_<24 hex>' (spec §6.4), CHECK-pinned on recon_postings.

-- 02's ledger admits a second ref vocabulary: 11's derived reconciliation refs
-- (rcn_<24 hex>, spec §6.4 — deterministic, never minted). Everything else about the
-- entries contract is untouched.
ALTER TABLE ledger_entries DROP CONSTRAINT chk_entries_ref_prefix;
ALTER TABLE ledger_entries ADD CONSTRAINT chk_entries_ref_prefix
  CHECK (ref_id LIKE 'ref\_%' OR ref_id ~ '^rcn_[0-9a-f]{24}(_settle|_release)?$');

-- ── 3.1 settlement files: the unit of idempotence ─────────────────────────────────────────
CREATE TABLE recon_files (
  id                TEXT PRIMARY KEY CHECK (id LIKE 'rcf\_%'),
  rail              TEXT NOT NULL CHECK (rail IN ('bank_ach', 'card_network')),
  business_date     DATE NOT NULL,                 -- the date the FILE covers, not arrival
  s3_key            TEXT NOT NULL,
  content_sha256    CHAR(64) NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  byte_size         BIGINT  NOT NULL CHECK (byte_size > 0),
  record_count      INTEGER,                       -- NULL until parsed
  declared_count    INTEGER,                       -- from the file's own trailer, if present
  declared_total_cents BIGINT,
  state             TEXT NOT NULL DEFAULT 'discovered'
                      CHECK (state IN ('discovered','parsing','matching','completed','rejected')),
  reject_reason     TEXT,
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at      TIMESTAMPTZ,
  CONSTRAINT recon_files_rejected_has_reason
    CHECK (state <> 'rejected' OR reject_reason IS NOT NULL),
  CONSTRAINT recon_files_completed_has_ts
    CHECK ((state = 'completed') = (completed_at IS NOT NULL))
);

-- THE idempotence anchor. Same bytes = same file, forever, regardless of S3 key or
-- how many times a rail redelivers it.
CREATE UNIQUE INDEX recon_files_content_uq ON recon_files (content_sha256);
CREATE INDEX recon_files_rail_date_idx     ON recon_files (rail, business_date DESC);
CREATE INDEX recon_files_open_idx          ON recon_files (state) WHERE state <> 'completed';

-- ── 3.2 run attempts: many attempts, one effect — this table is the evidence ──────────────
CREATE TABLE recon_file_runs (
  id                TEXT PRIMARY KEY CHECK (id LIKE 'rcr\_%'),
  file_id           TEXT NOT NULL REFERENCES recon_files(id),
  attempt_no        INTEGER NOT NULL CHECK (attempt_no >= 1),
  trigger           TEXT NOT NULL CHECK (trigger IN ('schedule','manual','resume')),
  actor_id          TEXT,                          -- Principal id when trigger = 'manual'
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at       TIMESTAMPTZ,
  outcome           TEXT CHECK (outcome IN ('completed','no_op','failed')),
  records_parsed    INTEGER NOT NULL DEFAULT 0,
  records_matched   INTEGER NOT NULL DEFAULT 0,
  breaks_opened     INTEGER NOT NULL DEFAULT 0,
  postings_made     INTEGER NOT NULL DEFAULT 0,    -- MUST be 0 on every attempt after the first
  error_detail      TEXT
);
CREATE UNIQUE INDEX recon_file_runs_attempt_uq ON recon_file_runs (file_id, attempt_no);
-- One run at a time per file. A concurrent second trigger loses this insert and 409s.
CREATE UNIQUE INDEX recon_file_runs_active_uq  ON recon_file_runs (file_id)
  WHERE finished_at IS NULL;

-- ── 3.3 normalized records: dedupe is GLOBAL per rail, not per file ────────────────────────
CREATE TABLE recon_records (
  id                TEXT PRIMARY KEY CHECK (id LIKE 'rrd\_%'),
  rail              TEXT NOT NULL CHECK (rail IN ('bank_ach', 'card_network')),
  first_file_id     TEXT NOT NULL REFERENCES recon_files(id),
  record_sha256     CHAR(64) NOT NULL CHECK (record_sha256 ~ '^[0-9a-f]{64}$'),
  seq_in_file       INTEGER NOT NULL,
  rail_reference    TEXT,                          -- ACH trace number / network reference id
  batch_reference   TEXT,
  direction         TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  gross_amount_cents BIGINT NOT NULL CHECK (gross_amount_cents > 0),
  fee_cents         BIGINT NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  net_amount_cents  BIGINT NOT NULL CHECK (net_amount_cents > 0),
  currency          CHAR(3) NOT NULL CHECK (currency = 'USD'),
  effective_date    DATE NOT NULL,
  record_type       TEXT NOT NULL
                      CHECK (record_type IN ('settlement','return','chargeback','fee','adjustment')),
  return_code       TEXT,                          -- NACHA R-code, when record_type = 'return'
  counterparty_ref  TEXT CHECK (counterparty_ref IS NULL OR NOT contains_pan_like(counterparty_ref)),
  raw               JSONB NOT NULL,                -- normalized fields only; see §6.1
  match_state       TEXT NOT NULL DEFAULT 'unmatched'
                      CHECK (match_state IN ('unmatched','matched','broken','superseded')),
  matched_pass      TEXT CHECK (matched_pass IN ('P1','P2','P4','P5')),
  ingested_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recon_records_net_plus_fee CHECK (net_amount_cents + fee_cents = gross_amount_cents),
  CONSTRAINT recon_records_return_has_code
    CHECK (record_type <> 'return' OR return_code IS NOT NULL),
  CONSTRAINT recon_records_matched_has_pass
    CHECK ((match_state = 'matched') = (matched_pass IS NOT NULL)),
  -- Rail references (15-digit ACH traces) are legitimate long digit runs; everything
  -- else in the normalized payload must scan clean.
  CONSTRAINT recon_records_raw_no_pan CHECK (NOT contains_pan_like(
    (raw - 'trace_number' - 'network_reference_id' - 'original_network_reference_id'
         - 'rail_op_id' - 'ref_id')::text))
);
CREATE UNIQUE INDEX recon_records_dedupe_uq ON recon_records (rail, record_sha256);
CREATE INDEX recon_records_ref_idx          ON recon_records (rail, rail_reference)
  WHERE rail_reference IS NOT NULL;
CREATE INDEX recon_records_batch_idx        ON recon_records (rail, batch_reference)
  WHERE batch_reference IS NOT NULL;
CREATE INDEX recon_records_open_idx         ON recon_records (rail, effective_date)
  WHERE match_state = 'unmatched';
CREATE INDEX recon_records_composite_idx    ON recon_records
  (rail, direction, gross_amount_cents, effective_date) WHERE match_state = 'unmatched';

-- ── 3.4 expectations: the ledger↔rail cross-reference, written by 05's post_pending ───────
CREATE TABLE settlement_expectations (
  id                TEXT PRIMARY KEY CHECK (id LIKE 'exp\_%'),
  ref_id            TEXT NOT NULL,                 -- the ledger ref_id whose legs are pending
  clearing_account_id TEXT NOT NULL,
  rail              TEXT NOT NULL CHECK (rail IN ('bank_ach','card_network')),
  rail_reference    TEXT,                          -- NULL only while the rail call is in flight
  batch_reference   TEXT,
  direction         TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  amount_cents      BIGINT NOT NULL CHECK (amount_cents > 0),
  currency          CHAR(3) NOT NULL CHECK (currency = 'USD'),
  counterparty_ref  TEXT CHECK (counterparty_ref IS NULL OR NOT contains_pan_like(counterparty_ref)),
  initiated_at      TIMESTAMPTZ NOT NULL,
  expected_by       TIMESTAMPTZ NOT NULL,          -- initiated_at + rail SLA; drives stale_pending
  state             TEXT NOT NULL DEFAULT 'open'
                      CHECK (state IN ('open','settled','returned','written_off')),
  closed_at         TIMESTAMPTZ,
  closed_by_record_id TEXT REFERENCES recon_records(id),
  CONSTRAINT settlement_expectations_closed_ts CHECK ((state = 'open') = (closed_at IS NULL))
);
-- One expectation per ledger ref_id. Re-running the saga step cannot create a second.
CREATE UNIQUE INDEX settlement_expectations_ref_uq ON settlement_expectations (ref_id);
CREATE UNIQUE INDEX settlement_expectations_rail_ref_uq
  ON settlement_expectations (rail, rail_reference) WHERE rail_reference IS NOT NULL;
CREATE INDEX settlement_expectations_open_idx
  ON settlement_expectations (rail, expected_by) WHERE state = 'open';
CREATE INDEX settlement_expectations_composite_idx
  ON settlement_expectations (rail, direction, amount_cents, initiated_at) WHERE state = 'open';
CREATE INDEX settlement_expectations_batch_idx
  ON settlement_expectations (rail, batch_reference) WHERE batch_reference IS NOT NULL;

-- ── 3.5 breaks: anything that did not match ────────────────────────────────────────────────
CREATE TABLE recon_breaks (
  id                TEXT PRIMARY KEY CHECK (id LIKE 'brk\_%'),
  classification    TEXT NOT NULL CHECK (classification IN (
                      'unmatched_in_file',
                      'unmatched_in_ledger',
                      'amount_mismatch',
                      'duplicate_in_file',
                      'stale_pending')),
  rail              TEXT NOT NULL CHECK (rail IN ('bank_ach','card_network')),
  business_date     DATE NOT NULL,                 -- ages against this, never arrival date
  -- NULL only for the sweeper's stale_pending breaks: no file, no run (plan D8).
  detected_by_run_id TEXT REFERENCES recon_file_runs(id),
  record_id         TEXT REFERENCES recon_records(id),
  expectation_id    TEXT REFERENCES settlement_expectations(id),
  amount_cents      BIGINT NOT NULL CHECK (amount_cents > 0),
  delta_cents       BIGINT,                        -- amount_mismatch only: record − expectation
  suspense_ref_id   TEXT,                          -- ledger ref_id of the suspense posting, if any
  severity          TEXT NOT NULL DEFAULT 'normal' CHECK (severity IN ('normal','high')),
  state             TEXT NOT NULL DEFAULT 'open'
                      CHECK (state IN ('open','assigned','pending_approval','resolved','auto_resolved')),
  assignee_id       TEXT,
  version           INTEGER NOT NULL DEFAULT 1,    -- optimistic lock for the two-operator race
  -- The four-eyes parking spot (plan D9): the proposed resolution waits here until a
  -- second operator approves; recon_resolutions stays strictly one-row-per-break.
  pending_action    JSONB CHECK (pending_action IS NULL OR NOT contains_pan_like(pending_action::text)),
  opened_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at       TIMESTAMPTZ,
  CONSTRAINT recon_breaks_pending_action_state
    CHECK ((state = 'pending_approval') = (pending_action IS NOT NULL)),
  CONSTRAINT recon_breaks_has_a_side CHECK (record_id IS NOT NULL OR expectation_id IS NOT NULL),
  CONSTRAINT recon_breaks_sweeper_or_run
    CHECK (detected_by_run_id IS NOT NULL OR classification = 'stale_pending'),
  CONSTRAINT recon_breaks_mismatch_has_delta
    CHECK ((classification = 'amount_mismatch') = (delta_cents IS NOT NULL)),
  CONSTRAINT recon_breaks_resolved_ts
    CHECK ((state IN ('resolved','auto_resolved')) = (resolved_at IS NOT NULL))
);
-- One open break per (record, classification) and per (expectation, classification).
-- This is what makes re-running the same file open zero additional breaks.
CREATE UNIQUE INDEX recon_breaks_record_uq
  ON recon_breaks (record_id, classification) WHERE record_id IS NOT NULL;
CREATE UNIQUE INDEX recon_breaks_expectation_uq
  ON recon_breaks (expectation_id, classification) WHERE expectation_id IS NOT NULL;
CREATE INDEX recon_breaks_queue_idx ON recon_breaks (state, severity, business_date)
  WHERE state IN ('open','assigned','pending_approval');
CREATE INDEX recon_breaks_assignee_idx ON recon_breaks (assignee_id)
  WHERE state IN ('assigned','pending_approval');

-- ── 3.6 resolutions: append-only, same posture as the ledger ───────────────────────────────
CREATE TABLE recon_resolutions (
  id                TEXT PRIMARY KEY CHECK (id LIKE 'rrs\_%'),
  break_id          TEXT NOT NULL REFERENCES recon_breaks(id),
  action            TEXT NOT NULL CHECK (action IN (
                      'match_to_expectation',
                      'reclassify_to_account',
                      'write_off',
                      'route_to_returns',
                      'dismiss_duplicate',
                      'no_action_required')),
  actor_id          TEXT NOT NULL,                 -- Principal.id of the proposer
  approver_id       TEXT,                          -- second operator, when four-eyes applies
  target_account_id TEXT,
  target_ref_id     TEXT,
  amount_cents      BIGINT CHECK (amount_cents IS NULL OR amount_cents > 0),
  posting_ref_id    TEXT,
  before_state      JSONB NOT NULL CHECK (NOT contains_pan_like(before_state::text)),
  after_state       JSONB NOT NULL CHECK (NOT contains_pan_like(after_state::text)),
  note              TEXT NOT NULL CHECK (length(note) BETWEEN 1 AND 2000
                                         AND NOT contains_pan_like(note)),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recon_resolutions_distinct_eyes
    CHECK (approver_id IS NULL OR approver_id <> actor_id)
);
-- A break resolves exactly once. The second operator's INSERT loses here.
CREATE UNIQUE INDEX recon_resolutions_break_uq ON recon_resolutions (break_id);
CREATE INDEX recon_resolutions_actor_idx ON recon_resolutions (actor_id, created_at DESC);

-- Append-only, loudly (plan D6): an UPDATE or DELETE errors instead of silently
-- doing nothing, so a misbehaving caller cannot believe it edited the audit trail.
CREATE OR REPLACE FUNCTION recon_resolutions_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'recon_resolutions is append-only (% blocked)', TG_OP
    USING ERRCODE = '55000';
END $$;

CREATE TRIGGER recon_resolutions_no_update
  BEFORE UPDATE ON recon_resolutions
  FOR EACH ROW EXECUTE FUNCTION recon_resolutions_immutable();
CREATE TRIGGER recon_resolutions_no_delete
  BEFORE DELETE ON recon_resolutions
  FOR EACH ROW EXECUTE FUNCTION recon_resolutions_immutable();

-- ── 3.7 postings guard: inserted BEFORE postEntries, in the same transaction ──────────────
CREATE TABLE recon_postings (
  ref_id            TEXT PRIMARY KEY CHECK (ref_id ~ '^rcn_[0-9a-f]{24}$'),
  kind              TEXT NOT NULL CHECK (kind IN ('settle','suspense','resolution')),
  file_id           TEXT REFERENCES recon_files(id),
  record_id         TEXT REFERENCES recon_records(id),
  expectation_id    TEXT REFERENCES settlement_expectations(id),
  break_id          TEXT REFERENCES recon_breaks(id),
  amount_cents      BIGINT NOT NULL CHECK (amount_cents > 0),
  posted_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX recon_postings_record_idx ON recon_postings (record_id);

-- ── 3.8 drift check: checkpoints make the resum incremental ───────────────────────────────
CREATE TABLE recon_drift_checkpoints (
  account_id            TEXT PRIMARY KEY,
  checked_through       TIMESTAMPTZ NOT NULL,      -- high-water mark on ledger_entries.created_at
  settled_sum_cents     BIGINT NOT NULL,
  pending_sum_cents     BIGINT NOT NULL,
  last_full_resum_at    TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE recon_drift_runs (
  id                TEXT PRIMARY KEY CHECK (id LIKE 'drf\_%'),
  mode              TEXT NOT NULL CHECK (mode IN ('incremental','full')),
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at       TIMESTAMPTZ,
  accounts_checked  BIGINT NOT NULL DEFAULT 0,
  entries_scanned   BIGINT NOT NULL DEFAULT 0,
  drift_count       INTEGER NOT NULL DEFAULT 0,
  outcome           TEXT CHECK (outcome IN ('clean','drift_detected','failed')),
  error_detail      TEXT
);

CREATE TABLE recon_drift_findings (
  id                TEXT PRIMARY KEY CHECK (id LIKE 'dfn\_%'),
  run_id            TEXT NOT NULL REFERENCES recon_drift_runs(id),
  account_id        TEXT NOT NULL,
  cached_balance_cents  BIGINT NOT NULL,
  resummed_balance_cents BIGINT NOT NULL,
  cached_pending_cents   BIGINT NOT NULL,
  resummed_pending_cents BIGINT NOT NULL,
  snapshot_through  TIMESTAMPTZ NOT NULL,
  found_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A zero-delta "finding" is a bug in the checker; make it loud at insert time.
  CONSTRAINT recon_drift_findings_actually_drifted CHECK (
    cached_balance_cents <> resummed_balance_cents
    OR cached_pending_cents <> resummed_pending_cents)
);
CREATE UNIQUE INDEX recon_drift_findings_run_account_uq
  ON recon_drift_findings (run_id, account_id);

-- ── grants ─────────────────────────────────────────────────────────────────────────────────
GRANT SELECT, INSERT, UPDATE ON recon_files, recon_file_runs, recon_records,
  settlement_expectations, recon_breaks, recon_drift_checkpoints, recon_drift_runs TO app_rw;
-- Append-only stores: no UPDATE grant; the triggers above are the second lock.
GRANT SELECT, INSERT ON recon_resolutions, recon_postings, recon_drift_findings TO app_rw;
GRANT SELECT ON recon_files, recon_file_runs, recon_records, settlement_expectations,
  recon_breaks, recon_resolutions, recon_postings, recon_drift_checkpoints,
  recon_drift_runs, recon_drift_findings TO wallet_recon;
