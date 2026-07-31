-- Split 09 §3.2/§3.3 — read-side tables and the by-construction grant matrix.
-- Roles read_side_ro / notifier_rw were created in 0003 (cluster-global, NOLOGIN).

CREATE TABLE notification_preferences (
  user_id            text        PRIMARY KEY,
  push_enabled       boolean     NOT NULL DEFAULT true,
  sms_enabled        boolean     NOT NULL DEFAULT false,
  email_enabled      boolean     NOT NULL DEFAULT true,
  quiet_hours_start  smallint,
  quiet_hours_end    smallint,
  timezone           text        NOT NULL DEFAULT 'UTC',
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- Absent row = all defaults. The delivery path never inserts; only the PUT upserts.
  CONSTRAINT quiet_hours_paired
    CHECK (num_nonnulls(quiet_hours_start, quiet_hours_end) <> 1),
  CONSTRAINT quiet_hours_range
    CHECK ((quiet_hours_start IS NULL OR quiet_hours_start BETWEEN 0 AND 23)
       AND (quiet_hours_end   IS NULL OR quiet_hours_end   BETWEEN 0 AND 23))
);

CREATE TABLE notifications (
  event_id       uuid        NOT NULL,
  user_id        text        NOT NULL,
  channel        text        NOT NULL
                 CHECK (channel IN ('in_app','push','sms','email')),
  kind           text        NOT NULL,
  urgency        text        NOT NULL DEFAULT 'normal'
                 CHECK (urgency IN ('normal','urgent')),
  state          text        NOT NULL DEFAULT 'queued'
                 CHECK (state IN ('queued','sent','suppressed','failed')),
  title          text        NOT NULL,
  body           text        NOT NULL,
  data           jsonb       NOT NULL DEFAULT '{}'::jsonb,
  deliver_after  timestamptz NOT NULL DEFAULT now(),
  attempts       smallint    NOT NULL DEFAULT 0,
  suppress_reason text,
  provider_message_id text,
  read_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  sent_at        timestamptz,
  -- §6.6: THE dedupe table. Exactly one row per (event, user, channel) can ever exist,
  -- and only the insert that wins calls the provider.
  PRIMARY KEY (event_id, user_id, channel)
);

CREATE INDEX notifications_inbox_idx
  ON notifications (user_id, created_at DESC, event_id)
  WHERE channel = 'in_app';

CREATE INDEX notifications_due_idx
  ON notifications (deliver_after)
  WHERE state = 'queued';

CREATE TABLE statement_jobs (
  id            text        PRIMARY KEY CHECK (id LIKE 'stm\_%'),
  user_id       text        NOT NULL,
  wallet_id     text        NOT NULL,
  period_start  date        NOT NULL,
  period_end    date        NOT NULL,
  format        text        NOT NULL DEFAULT 'csv' CHECK (format IN ('csv')),
  status        text        NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued','generating','ready','failed')),
  s3_key        text,
  byte_size     bigint,
  row_count     integer,
  sha256        text,
  opening_balance_cents bigint,
  closing_balance_cents bigint,
  error_code    text,
  attempts      smallint    NOT NULL DEFAULT 0,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  expires_at    timestamptz NOT NULL,
  CONSTRAINT statement_period_monthly
    CHECK (period_end = (period_start + INTERVAL '1 month')::date
       AND date_trunc('month', period_start) = period_start),
  CONSTRAINT statement_ready_has_object
    CHECK (status <> 'ready' OR (s3_key IS NOT NULL AND sha256 IS NOT NULL))
);

CREATE UNIQUE INDEX statement_jobs_natural_key
  ON statement_jobs (user_id, period_start, format);

CREATE TABLE reindex_jobs (
  id                 text        PRIMARY KEY CHECK (id LIKE 'rix\_%'),
  target_version     text        NOT NULL,
  status             text        NOT NULL DEFAULT 'running'
                     CHECK (status IN ('running','caught_up','swapped','aborted')),
  cursor_created_at  timestamptz,
  cursor_txn_id      text,
  docs_written       bigint      NOT NULL DEFAULT 0,
  started_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz
);

-- ── §3.3 the grant matrix ────────────────────────────────────────────────────────────────
-- read_side_ro: statements generate from the LEDGER (read-only); enrichment reads the
-- header + legs + owners + handles; merchants for display names. Nothing writable there.
GRANT SELECT ON transactions, ledger_entries, accounts, merchants TO read_side_ro;
GRANT SELECT, INSERT, UPDATE ON statement_jobs, reindex_jobs TO read_side_ro;
GRANT SELECT, INSERT, UPDATE ON notifications, notification_preferences TO read_side_ro;

-- notifier_rw: its whole world is the two notification tables.
GRANT SELECT, INSERT, UPDATE ON notifications, notification_preferences TO notifier_rw;
-- The by-construction claim, stated as a REVOKE so intent survives grant drift.
REVOKE ALL ON transactions, ledger_entries, accounts, holds FROM notifier_rw;

-- app_rw runs the API-side upserts and the tests.
GRANT SELECT, INSERT, UPDATE, DELETE ON notifications, notification_preferences,
  statement_jobs, reindex_jobs TO app_rw;
GRANT SELECT ON notifications, statement_jobs TO wallet_recon;
