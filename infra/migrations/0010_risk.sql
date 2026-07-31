-- Split 06 §3 — Risk & Fraud. Six tables, none written inside a ledger transaction.

CREATE OR REPLACE FUNCTION risk_reject_mutation() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME;
END $$;

-- ---------------------------------------------------------------- rules
CREATE TABLE risk_rules (
  rule_key    text        PRIMARY KEY,
  enabled     boolean     NOT NULL DEFAULT true,
  action      text        NOT NULL CHECK (action IN ('block', 'flag')),
  params      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  version     bigint      NOT NULL DEFAULT 1,
  updated_by  text        NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE risk_rule_audit (
  id         bigserial   PRIMARY KEY,
  rule_key   text        NOT NULL,
  actor      text        NOT NULL,
  before     jsonb,
  after      jsonb       NOT NULL,
  reason     text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_rule_audit_key_idx ON risk_rule_audit (rule_key, created_at DESC);
CREATE TRIGGER risk_rule_audit_immutable BEFORE UPDATE OR DELETE ON risk_rule_audit
  FOR EACH ROW EXECUTE FUNCTION risk_reject_mutation();

-- ------------------------------------------------------------- denylist
CREATE TABLE risk_denylist (
  id         bigserial   PRIMARY KEY,
  kind       text        NOT NULL CHECK (kind IN ('device', 'ip', 'ip_cidr')),
  value      text        NOT NULL,
  reason     text        NOT NULL,
  added_by   text        NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, value)
);

-- --------------------------------------------------------- subject state
CREATE TABLE risk_subject_state (
  user_id            text        PRIMARY KEY,
  frozen             boolean     NOT NULL DEFAULT false,
  frozen_at          timestamptz,
  freeze_reason_code text,
  step_up_required   boolean     NOT NULL DEFAULT false,
  step_up_set_at     timestamptz,
  last_score         smallint,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE risk_actions (
  id          bigserial   PRIMARY KEY,
  user_id     text        NOT NULL,
  action      text        NOT NULL CHECK (action IN
                ('freeze', 'unfreeze', 'step_up_set', 'step_up_cleared')),
  source      text        NOT NULL CHECK (source IN ('async_scorer', 'support_agent', 'system')),
  actor       text        NOT NULL,
  reason_code text        NOT NULL,
  case_ref    text,
  detail      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_actions_user_idx ON risk_actions (user_id, created_at DESC);
CREATE TRIGGER risk_actions_immutable BEFORE UPDATE OR DELETE ON risk_actions
  FOR EACH ROW EXECUTE FUNCTION risk_reject_mutation();

-- ----------------------------------------------------------- decisions
CREATE TABLE risk_decisions (
  id              bigserial   PRIMARY KEY,
  request_id      text        NOT NULL,
  idempotency_key text        NOT NULL,
  user_id         text        NOT NULL,
  action_type     text        NOT NULL,
  amount_cents    bigint      NOT NULL,
  decision        text        NOT NULL CHECK (decision IN ('allow', 'block')),
  reason          text,
  signals         text[]      NOT NULL DEFAULT '{}',
  outcome         text        NOT NULL CHECK (outcome IN ('evaluated', 'fail_open')),
  elapsed_ms      numeric(6,2) NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_decisions_user_idx ON risk_decisions (user_id, created_at DESC);
CREATE INDEX risk_decisions_idem_idx ON risk_decisions (idempotency_key);

-- -------------------------------------------------------------- scores
CREATE TABLE risk_scores (
  id          bigserial   PRIMARY KEY,
  event_id    text        NOT NULL UNIQUE,
  user_id     text        NOT NULL,
  ref_id      text        NOT NULL,
  score       smallint    NOT NULL CHECK (score BETWEEN 0 AND 100),
  signals     text[]      NOT NULL DEFAULT '{}',
  recommended text        NOT NULL CHECK (recommended IN ('none', 'step_up', 'freeze')),
  applied     boolean     NOT NULL,
  scorer      text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_scores_user_idx ON risk_scores (user_id, created_at DESC);

-- ------------------------------------------------------ consumer dedupe
CREATE TABLE risk_processed_events (
  event_id     text        PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------- seeds
-- §6.1 defaults, actor system:migration, with the audit rows the PATCH path would write.
-- Load-bearing: a process whose risk_rules load returns zero rows refuses to start (§6.7).
INSERT INTO risk_rules (rule_key, enabled, action, params, updated_by) VALUES
  ('account_frozen',   true, 'block', '{}',                                        'system:migration'),
  ('step_up_required', true, 'block', '{}',                                        'system:migration'),
  ('velocity_count',   true, 'block', '{"windowMin": 10, "max": 5}',               'system:migration'),
  ('velocity_amount',  true, 'block', '{"windowHours": 24, "maxCents": 200000}',   'system:migration'),
  ('amount_ceiling',   true, 'block', '{"maxCents": 500000, "perAction": {}}',     'system:migration'),
  ('device_denylist',  true, 'block', '{}',                                        'system:migration'),
  ('ip_denylist',      true, 'block', '{}',                                        'system:migration'),
  ('device_shared',    true, 'block', '{"windowDays": 30, "maxUsers": 4}',         'system:migration'),
  ('ip_multi_user',    true, 'flag',  '{"windowHours": 24, "maxUsers": 10}',       'system:migration'),
  ('device_strikes',   true, 'block', '{"maxStrikes": 3}',                         'system:migration'),
  ('gate.fail_mode',   true, 'flag',  '{"mode": "open"}',                          'system:migration');

INSERT INTO risk_rule_audit (rule_key, actor, before, after, reason)
SELECT rule_key, 'system:migration', NULL,
       jsonb_build_object('enabled', enabled, 'action', action, 'params', params),
       'seeded §6.1 defaults'
  FROM risk_rules;

GRANT SELECT, INSERT, UPDATE, DELETE ON risk_rules, risk_denylist, risk_subject_state,
  risk_decisions, risk_scores, risk_processed_events, risk_actions, risk_rule_audit TO app_rw;
GRANT SELECT ON risk_subject_state, risk_actions, risk_scores, risk_decisions TO wallet_audit_reader;
