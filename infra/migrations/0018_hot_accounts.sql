-- Split 12 §3 — hot accounts: the designation table and the durable async-write record.
--
-- The load-bearing property of this schema is what it does NOT touch: no ledger table
-- changes, no new constraint on 02's write path. The queue is a contention mitigation;
-- `hot_writes.ref_id UNIQUE` mirrors the ledger's own ref uniqueness so a duplicate
-- `postRouted` is a constraint violation rather than a second queued command.
--
-- Deviation from the spec's `12xx_` numbering, per 12-hot-accounts/plan.md D1: the shipped
-- repo numbers migrations sequentially.

CREATE TYPE hot_account_state  AS ENUM ('cold', 'hot', 'draining');
CREATE TYPE hot_account_reason AS ENUM ('manual', 'auto_contention');

CREATE TABLE hot_accounts (
  account_id         TEXT PRIMARY KEY REFERENCES accounts (id),
  state              hot_account_state  NOT NULL,
  reason             hot_account_reason NOT NULL,
  -- Prefix-CHECKed (04's no-PAN schema walk): a support principal, never free text.
  actor_id           TEXT        NULL CHECK (actor_id LIKE 'usr\_%'),
  note               TEXT        NULL CHECK (length(note) <= 280),
  promoted_at        TIMESTAMPTZ NULL,
  drain_started_at   TIMESTAMPTZ NULL,
  drain_marker_ref   TEXT        NULL CHECK (drain_marker_ref LIKE 'ref\_%'),  -- §6.5's sentinel
  demoted_at         TIMESTAMPTZ NULL,
  last_transition_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_hot_state_coherent CHECK (
       (state = 'hot'      AND promoted_at IS NOT NULL AND demoted_at IS NULL)
    OR (state = 'draining' AND promoted_at IS NOT NULL AND drain_started_at IS NOT NULL
                           AND drain_marker_ref IS NOT NULL AND demoted_at IS NULL)
    OR (state = 'cold'     AND demoted_at IS NOT NULL))
);
-- Demoted rows are KEPT, not deleted: last_transition_at is the flap-cooldown source and the
-- row is the history an operator wants when the account goes hot again next payday.
CREATE INDEX idx_hot_accounts_active ON hot_accounts (account_id) WHERE state <> 'cold';

CREATE TYPE hot_write_state AS ENUM ('queued', 'posted', 'failed');

-- The durable record of a posting accepted but not yet applied. Exists because a 202 cannot
-- carry an outcome; doubles as the enqueue-recovery source and the per-account depth gauge.
CREATE TABLE hot_writes (
  id                TEXT     PRIMARY KEY,        -- hw_*
  ref_id            TEXT     NOT NULL UNIQUE,    -- ledger causality key; the exactly-once fence
  -- Prefix-CHECKed columns satisfy 04's no-PAN schema walk by construction.
  message_group_id  TEXT     NOT NULL CHECK (message_group_id LIKE 'acc\_%'),
  account_ids       TEXT[]   NOT NULL,
  posting           JSONB    NOT NULL,           -- legs + header + declared events, verbatim
  state             hot_write_state NOT NULL DEFAULT 'queued',
  principal_id      TEXT     NOT NULL CHECK (principal_id LIKE 'usr\_%' OR principal_id = 'system'),
  correlation_id    TEXT     NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 64),
  transaction_id    TEXT     NULL CHECK (transaction_id LIKE 'txn\_%'),
  failure_code      TEXT     NULL CHECK (failure_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  enqueued_at       TIMESTAMPTZ NULL,            -- set after SendMessage returns
  resolved_at       TIMESTAMPTZ NULL,
  CONSTRAINT chk_hw_id_prefix  CHECK (id LIKE 'hw\_%'),
  CONSTRAINT chk_hw_ref_prefix CHECK (ref_id LIKE 'ref\_%'),
  CONSTRAINT chk_hw_terminal CHECK (
       (state = 'queued' AND resolved_at IS NULL     AND failure_code IS NULL)
    OR (state = 'posted' AND resolved_at IS NOT NULL AND failure_code IS NULL)
    OR (state = 'failed' AND resolved_at IS NOT NULL AND failure_code IS NOT NULL))
);
CREATE INDEX idx_hw_unsent ON hot_writes (created_at)                -- enqueue-recovery sweeper
  WHERE state = 'queued' AND enqueued_at IS NULL;
CREATE INDEX idx_hw_depth ON hot_writes (message_group_id) WHERE state = 'queued';
CREATE INDEX idx_hw_sweep ON hot_writes (resolved_at) WHERE resolved_at IS NOT NULL;

-- Split 12 plan D6: a queued one-shot capture parks its intent between accept and the
-- consumer's posting transaction. The only 07-table touch this split makes.
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_state_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_state_check
  CHECK (state IN ('requires_payer','requires_confirmation','requires_capture',
                   'captured','canceled','expired','failed','processing'));
