-- Split 13 §3.1/§6.3 — audit.ledger_mutations: every ledger mutation lands in a store the
-- application cannot read, cannot rewrite, and does not know how to write to. Extends 10's
-- audit schema (0016); the trigger is the only writer, so `wallet_app`/`app_rw` receives
-- NOTHING — not SELECT, not INSERT. That difference is the concrete meaning of
-- "independent" and is asserted by test.
--
-- Deviations from the spec DDL, per 13-observability-audit/plan.md:
--   D1: sequential numbering (spec says 1300_).
--   D2: the session GUCs are 01's shipped wallet.correlation_id / wallet.request_id /
--       wallet.principal_id (§11 Q1 landed in 01 before this split); actor_kind is derived
--       from the principal's prefix, and a set correlation with an empty principal is a
--       background job — 'system'. 'unattributed' means the GUCs are absent entirely: a
--       write path outside withTransaction, which is exactly the tripwire §6.1 wants.
--   D3: chain_key is TG_TABLE_SCHEMA || ':' || shard. One schema in production — the spec's
--       per-shard chain — but the audit schema is GLOBAL (10's shipped shape) while every
--       test suite runs in its own schema; without the qualifier the whole parallel fleet
--       would serialize through, and interleave into, one set of chain heads.
--   D4: a chain-head collision surfaces as 40001, not "retried once inside the trigger".
--       Under SERIALIZABLE a retry re-reads its own snapshot and collides forever; raising
--       serialization_failure hands the whole transaction to 01's existing retry loop,
--       which restarts with a fresh snapshot. Same client outcome, one mechanism.

-- Everything below the lock touches GLOBAL catalog tuples (the audit schema's table,
-- functions and ACLs). Two schemas migrating concurrently would race them ("tuple
-- concurrently updated"); the advisory xact lock serializes this file across runners.
SELECT pg_advisory_xact_lock(hashtext('wallet_audit_global_ddl'));

DO $$ BEGIN
  CREATE TABLE audit.ledger_mutations (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    chain_key      text        NOT NULL,
    chain_seq      bigint      NOT NULL,
    txid           bigint      NOT NULL,
    occurred_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
    correlation_id text        NOT NULL,
    actor_kind     text        NOT NULL CHECK (actor_kind IN ('user','agent','system','unattributed')),
    actor_id       text        NOT NULL,
    mutation       text        NOT NULL CHECK (mutation IN ('entry_inserted','balance_changed','status_changed')),
    subject_kind   text        NOT NULL CHECK (subject_kind IN ('ledger_entry','account')),
    subject_id     text        NOT NULL,
    ref_id         text,
    shard          integer     NOT NULL,
    before_json    jsonb,
    after_json     jsonb       NOT NULL,
    prev_hash      char(64)    NOT NULL,
    record_hash    char(64)    NOT NULL,
    CONSTRAINT ledger_mutations_chain_uniq UNIQUE (chain_key, chain_seq),
    -- An insert has no "before". Everything else must have one, or it is not an audit record.
    CONSTRAINT ledger_mutations_before_shape
      CHECK ((mutation = 'entry_inserted') = (before_json IS NULL)),
    CONSTRAINT ledger_mutations_ref_shape
      CHECK (mutation <> 'entry_inserted' OR ref_id IS NOT NULL)
  );
  CREATE INDEX ledger_mutations_by_ref     ON audit.ledger_mutations (ref_id) WHERE ref_id IS NOT NULL;
  CREATE INDEX ledger_mutations_by_subject ON audit.ledger_mutations (subject_kind, subject_id, occurred_at DESC);
  CREATE INDEX ledger_mutations_by_corr    ON audit.ledger_mutations (correlation_id, occurred_at);
  CREATE INDEX ledger_mutations_by_txid    ON audit.ledger_mutations (txid);
EXCEPTION WHEN duplicate_table OR unique_violation THEN NULL; END $$;

-- Byte-stable serialisation the verifier reproduces years later. Same contract as
-- audit.canonical; a near-copy on purpose — generalising over TG_TABLE_NAME needs dynamic
-- SQL inside SECURITY DEFINER, the one place an injection would be unrecoverable (§3.1).
CREATE OR REPLACE FUNCTION audit.canonical_mutation(r audit.ledger_mutations) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object(
    'chain_key', r.chain_key, 'chain_seq', r.chain_seq, 'txid', r.txid,
    'occurred_at', to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'correlation_id', r.correlation_id, 'actor_kind', r.actor_kind, 'actor_id', r.actor_id,
    'mutation', r.mutation, 'subject_kind', r.subject_kind, 'subject_id', r.subject_id,
    'ref_id', COALESCE(r.ref_id, ''), 'shard', r.shard,
    'before_json', COALESCE(r.before_json, 'null'::jsonb), 'after_json', r.after_json
  )::text
$$;

CREATE OR REPLACE FUNCTION audit.chain_link_mutation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = audit, pg_catalog AS $$
DECLARE prev RECORD;
BEGIN
  SELECT m.chain_seq, m.record_hash INTO prev FROM audit.ledger_mutations m
   WHERE m.chain_key = NEW.chain_key ORDER BY m.chain_seq DESC LIMIT 1;
  NEW.chain_seq   := COALESCE(prev.chain_seq, 0) + 1;
  NEW.prev_hash   := COALESCE(prev.record_hash, repeat('0', 64));
  NEW.record_hash := encode(public.digest(NEW.prev_hash || audit.canonical_mutation(NEW), 'sha256'), 'hex');
  RETURN NEW;
END $$;

-- The actor, from 01's shipped session GUCs (plan D2). 'unattributed' only when the
-- correlation GUC is absent entirely — the self-verifying loud failure §6.1 demands.
CREATE OR REPLACE FUNCTION audit.session_actor(OUT a_kind text, OUT a_id text, OUT a_corr text)
LANGUAGE plpgsql STABLE AS $$
DECLARE corr text; princ text;
BEGIN
  corr  := NULLIF(current_setting('wallet.correlation_id', true), '');
  princ := NULLIF(current_setting('wallet.principal_id', true), '');
  IF corr IS NULL THEN
    a_kind := 'unattributed'; a_id := 'unattributed'; a_corr := 'unattributed';
  ELSIF princ IS NULL THEN
    a_kind := 'system'; a_id := 'system'; a_corr := corr;
  ELSIF princ LIKE 'usr\_%' THEN
    a_kind := 'user'; a_id := princ; a_corr := corr;
  ELSIF princ LIKE 'agt\_%' THEN
    a_kind := 'agent'; a_id := princ; a_corr := corr;
  ELSE
    a_kind := 'system'; a_id := princ; a_corr := corr;
  END IF;
END $$;

-- §6.3: writing is a trigger, not a call site — N8 must not be twelve splits remembering
-- to call an audit function. AFTER INSERT on the partitioned parent propagates to every
-- existing and future partition.
CREATE OR REPLACE FUNCTION audit.on_ledger_entry() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = audit, public, pg_catalog AS $$
DECLARE actor RECORD;
BEGIN
  SELECT * INTO actor FROM audit.session_actor();
  BEGIN
    INSERT INTO audit.ledger_mutations
      (chain_key, txid, correlation_id, actor_kind, actor_id, mutation,
       subject_kind, subject_id, ref_id, shard, before_json, after_json,
       chain_seq, prev_hash, record_hash)
    VALUES (TG_TABLE_SCHEMA || ':' || NEW.account_shard::text, txid_current(),
       actor.a_corr, actor.a_kind, actor.a_id,
       'entry_inserted', 'ledger_entry', NEW.id, NEW.ref_id, NEW.account_shard, NULL,
       jsonb_build_object('accountId', NEW.account_id, 'direction', NEW.direction,
                          'amountCents', NEW.amount_cents, 'currency', trim(NEW.currency),
                          'state', NEW.state, 'reversesRefId', NEW.reverses_ref_id),
       0, '', '');                       -- overwritten by the chain trigger, never by the caller
  EXCEPTION WHEN unique_violation THEN
    -- Plan D4: two shards' postings collided on one chain head. Hand the whole transaction
    -- back to 01's retry loop, whose fresh snapshot sees the new head.
    RAISE EXCEPTION 'audit chain head advanced concurrently' USING ERRCODE = '40001';
  END;
  RETURN NULL;
END $$;

-- The balance half of before/after — the only trigger in the system that sees both.
-- NEW.shard is 0005's generated column — never a call back into caller-schema code from a
-- SECURITY DEFINER body.
CREATE OR REPLACE FUNCTION audit.on_account_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = audit, public, pg_catalog AS $$
DECLARE actor RECORD; mut text;
BEGIN
  SELECT * INTO actor FROM audit.session_actor();
  mut := CASE WHEN OLD.balance_cents IS DISTINCT FROM NEW.balance_cents
                OR OLD.pending_cents IS DISTINCT FROM NEW.pending_cents
              THEN 'balance_changed' ELSE 'status_changed' END;
  BEGIN
    INSERT INTO audit.ledger_mutations
      (chain_key, txid, correlation_id, actor_kind, actor_id, mutation,
       subject_kind, subject_id, ref_id, shard, before_json, after_json,
       chain_seq, prev_hash, record_hash)
    VALUES (TG_TABLE_SCHEMA || ':' || NEW.shard::text, txid_current(),
       actor.a_corr, actor.a_kind, actor.a_id,
       mut, 'account', NEW.id, NULL, NEW.shard,
       jsonb_build_object('balanceCents', OLD.balance_cents, 'pendingCents', OLD.pending_cents,
                          'status', OLD.status),
       jsonb_build_object('balanceCents', NEW.balance_cents, 'pendingCents', NEW.pending_cents,
                          'status', NEW.status),
       0, '', '');
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'audit chain head advanced concurrently' USING ERRCODE = '40001';
  END;
  RETURN NULL;
END $$;

DO $$ BEGIN
  CREATE TRIGGER ledger_mutations_chain BEFORE INSERT ON audit.ledger_mutations
    FOR EACH ROW EXECUTE FUNCTION audit.chain_link_mutation();
  CREATE TRIGGER ledger_mutations_no_update BEFORE UPDATE ON audit.ledger_mutations
    FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();
  CREATE TRIGGER ledger_mutations_no_delete BEFORE DELETE ON audit.ledger_mutations
    FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();
  CREATE TRIGGER ledger_mutations_no_truncate BEFORE TRUNCATE ON audit.ledger_mutations
    FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- These two are per-schema (the tables they observe are), so no idempotency dance.
CREATE TRIGGER ledger_entries_audit AFTER INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION audit.on_ledger_entry();
CREATE TRIGGER accounts_audit AFTER UPDATE ON accounts FOR EACH ROW
  WHEN (OLD.balance_cents IS DISTINCT FROM NEW.balance_cents
     OR OLD.pending_cents IS DISTINCT FROM NEW.pending_cents
     OR OLD.status        IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION audit.on_account_change();

-- Grants — one notch stronger than 10's store (§3.1): wallet_app/app_rw receives NOTHING.
-- The SECURITY DEFINER triggers run as the audit schema's owner, so no application code
-- path — and no SQL injection reachable from one — can read, write, or even detect the
-- contents of this table.
REVOKE ALL ON audit.ledger_mutations FROM PUBLIC;
GRANT SELECT ON audit.ledger_mutations TO wallet_audit_reader;

-- No ledger grant for wallet_audit_reader, deliberately (§3.4): the completeness verifier
-- reads the two populations under two roles — the ledger side on the application posture,
-- the audit side on the reader — and joins them in code, so neither role crosses the
-- independence boundary.
