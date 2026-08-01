-- Split 13 §3.2 — mode, SLIs, spans, anchors, consumer dedupe, alarm state.
--
-- Deviation from the spec's `CREATE SCHEMA ops`, per 13-observability-audit/plan.md: these
-- are SCHEMA-LOCAL tables named ops_*. The degradation mode is BEHAVIORAL (it blocks
-- writes), and a global ops schema — the shape 10 chose for the append-only audit store —
-- would let one test suite's `read_only` flip break every parallel suite's postings. In
-- production there is one schema, so the shape is §3.2's exactly, minus the dot.

CREATE TABLE ops_degradation_mode (
  id         smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),   -- one row, forever
  mode       text        NOT NULL CHECK (mode IN ('full','read_only','outage')),
  version    bigint      NOT NULL DEFAULT 1,
  reason     text        NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  actor_id   text        NOT NULL CHECK (actor_id LIKE 'usr\_%' OR actor_id = 'system'),
  changed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ops_degradation_mode (id, mode, reason, actor_id) VALUES (1, 'full', 'initial', 'system');

CREATE TABLE ops_mode_transitions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  from_mode text NOT NULL CHECK (from_mode IN ('full','read_only','outage')),
  to_mode   text NOT NULL CHECK (to_mode IN ('full','read_only','outage')),
  reason    text NOT NULL,
  actor_id  text NOT NULL CHECK (actor_id LIKE 'usr\_%' OR actor_id = 'system'),
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ops_slo_minutes (
  sli    text        NOT NULL CHECK (sli IN ('api','ledger_write')),
  minute timestamptz NOT NULL CHECK (date_trunc('minute', minute) = minute),
  good   bigint      NOT NULL DEFAULT 0 CHECK (good >= 0),
  total  bigint      NOT NULL DEFAULT 0 CHECK (total >= good),
  PRIMARY KEY (sli, minute)
);

CREATE TABLE ops_spans (
  trace_id char(32) NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$'),
  span_id  char(16) NOT NULL CHECK (span_id  ~ '^[0-9a-f]{16}$'),
  parent_span_id char(16), correlation_id text NOT NULL, service text NOT NULL, name text NOT NULL,
  started_at timestamptz NOT NULL, ended_at timestamptz NOT NULL,
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  status      text    NOT NULL CHECK (status IN ('ok','error')),
  attributes  jsonb   NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attributes) = 'object'),
  links       jsonb   NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(links) = 'array'),
  PRIMARY KEY (trace_id, span_id),
  CONSTRAINT spans_interval CHECK (ended_at >= started_at)
);
CREATE INDEX spans_by_correlation ON ops_spans (correlation_id, started_at);
CREATE INDEX spans_recent         ON ops_spans (started_at DESC);

-- How a webhook two days late rejoins the trace that caused it (§6.1 hop 7). Populated by
-- 13's own event consumer, never by a call site in another split.
CREATE TABLE ops_trace_anchors (
  anchor_kind    text NOT NULL CHECK (anchor_kind IN
                   ('saga_id','ref_id','rail_op_id','txn_id','dispute_id','network_case_id')),
  anchor_value   text NOT NULL,
  correlation_id text NOT NULL,
  trace_id       char(32) NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (anchor_kind, anchor_value)
);

-- Non-negotiable 6: the catch-all consumer dedupes on event_id.
CREATE TABLE ops_processed_events (
  event_id     text PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);

-- §7.2: ops.alarm_raised fires on the transition into a firing state and once per
-- ALARM_REFIRE_MINUTES while it persists — never per breached sample.
CREATE TABLE ops_alarm_state (
  alarm         text        PRIMARY KEY CHECK (alarm ~ '^[a-z][a-z0-9_]{0,63}$'),
  firing        boolean     NOT NULL DEFAULT false,
  first_seen_at timestamptz,
  last_fired_at timestamptz
);

-- The API role can read the mode and cannot change it: a bug in a request handler cannot
-- take the system out of read_only, and a compromised API task cannot restore writes.
DO $$ BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO wallet_ops, app_rw, read_side_ro, notifier_rw', current_schema);
END $$;
GRANT SELECT ON ops_degradation_mode TO app_rw, read_side_ro, notifier_rw, wallet_ops;
GRANT UPDATE ON ops_degradation_mode TO wallet_ops;             -- only the ops role flips the ladder
GRANT INSERT, SELECT ON ops_mode_transitions TO wallet_ops;
GRANT SELECT, INSERT, UPDATE ON ops_slo_minutes TO app_rw, wallet_ops;
GRANT INSERT, SELECT ON ops_spans, ops_trace_anchors TO wallet_ops;
GRANT INSERT ON ops_spans TO app_rw;                            -- write-only: emit, never read back
GRANT SELECT, INSERT, DELETE ON ops_processed_events TO wallet_ops;
GRANT SELECT, INSERT, UPDATE ON ops_alarm_state TO wallet_ops;
REVOKE ALL ON ops_mode_transitions FROM app_rw;
GRANT USAGE, SELECT ON SEQUENCE ops_mode_transitions_id_seq TO wallet_ops;
-- setMode's transaction and raiseAlarm's emit run AS wallet_ops (SET LOCAL ROLE), and both
-- end in enqueueEvent — the exact outbox permissions that requires, nothing more.
GRANT INSERT ON outbox_events TO wallet_ops;
DO $$ BEGIN
  EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO wallet_ops',
                 pg_get_serial_sequence('outbox_events', 'seq'));
END $$;
-- The §3.2 retention sweeps run on the ops service.
GRANT DELETE ON ops_spans, ops_slo_minutes TO wallet_ops;
