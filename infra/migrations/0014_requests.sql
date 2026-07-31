-- Split 08 §3 — Requests & Split Bill. Three tables, no shard key: one row per request,
-- never joined to ledger_entries. transfer_id carries NO FK (02's tables are
-- shard/partition-managed; the dependency is API-level, manifest §4).

CREATE TABLE bill_splits (
  id            TEXT        PRIMARY KEY CHECK (id LIKE 'spl\_%'),
  creator_id    TEXT        NOT NULL,
  total_cents   BIGINT      NOT NULL CHECK (total_cents > 0),
  currency      TEXT        NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  mode          TEXT        NOT NULL CHECK (mode IN ('even','custom')),
  memo          TEXT                 CHECK (memo IS NULL OR length(memo) <= 140),
  cancelled_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX bill_splits_creator_idx ON bill_splits (creator_id, created_at DESC);

CREATE TABLE money_requests (
  id            TEXT        PRIMARY KEY CHECK (id LIKE 'req\_%'),
  requester_id  TEXT        NOT NULL,
  payer_id      TEXT        NOT NULL,
  amount_cents  BIGINT      NOT NULL CHECK (amount_cents > 0),
  currency      TEXT        NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  note          TEXT                 CHECK (note IS NULL OR length(note) <= 140),
  status        TEXT        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','accepted','declined','expired','cancelled')),
  split_id      TEXT                 REFERENCES bill_splits(id),
  transfer_id   TEXT,
  expires_at    TIMESTAMPTZ NOT NULL,
  resolved_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT no_self_request    CHECK (requester_id <> payer_id),
  -- The central claim at schema level: no representable "accepted, money did not move".
  CONSTRAINT accepted_has_xfer  CHECK ((status = 'accepted') = (transfer_id IS NOT NULL)),
  CONSTRAINT pending_unresolved CHECK ((status = 'pending')  = (resolved_at IS NULL))
);
CREATE INDEX money_requests_payer_idx     ON money_requests (payer_id, status, created_at DESC);
CREATE INDEX money_requests_requester_idx ON money_requests (requester_id, status, created_at DESC);
CREATE INDEX money_requests_split_idx     ON money_requests (split_id) WHERE split_id IS NOT NULL;
CREATE INDEX money_requests_sweep_idx     ON money_requests (expires_at) WHERE status = 'pending';

CREATE TABLE split_participants (
  split_id      TEXT     NOT NULL REFERENCES bill_splits(id),
  position      SMALLINT NOT NULL CHECK (position >= 0 AND position < 25),
  payer_id      TEXT     NOT NULL,
  share_cents   BIGINT   NOT NULL CHECK (share_cents >= 0),
  request_id    TEXT     UNIQUE REFERENCES money_requests(id),
  PRIMARY KEY (split_id, position),
  UNIQUE (split_id, payer_id),
  -- §6.3's 0-cent participant rule in one line: on the roster, nothing to accept.
  CONSTRAINT zero_share_has_no_request CHECK ((share_cents = 0) = (request_id IS NULL))
);

-- Shares sum to the total — 02's balanced-legs discipline applied to allocation. Deferred,
-- so participants insert one at a time inside one transaction and the sum is checked at commit.
CREATE FUNCTION assert_split_shares_sum() RETURNS TRIGGER AS $$
DECLARE sid TEXT; s BIGINT; t BIGINT;
BEGIN
  sid := COALESCE(NEW.split_id, OLD.split_id);
  SELECT total_cents INTO t FROM bill_splits WHERE id = sid;
  IF t IS NULL THEN RETURN NULL; END IF;
  SELECT COALESCE(SUM(share_cents), 0) INTO s FROM split_participants WHERE split_id = sid;
  IF s <> t THEN
    RAISE EXCEPTION 'split % shares sum to %, total is %', sid, s, t USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER split_shares_sum_to_total
  AFTER INSERT OR UPDATE OR DELETE ON split_participants
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_split_shares_sum();

GRANT SELECT, INSERT, UPDATE, DELETE ON bill_splits, money_requests, split_participants TO app_rw;
GRANT SELECT ON bill_splits, money_requests, split_participants TO wallet_recon;
