-- Split 02 §3.8–§3.9.

-- The header row — one per causal event, one ref_id. UNLIKE entries this row is MUTABLE:
-- `status` is a lifecycle and 05's saga advances it. A posting may exist without a header
-- (an internal correction from 11); a header may not exist without legs.
CREATE TYPE transaction_type AS ENUM (
  'p2p_transfer', 'topup', 'withdrawal', 'merchant_payment',
  'refund', 'reversal', 'fee', 'adjustment'
);
CREATE TYPE transaction_status AS ENUM ('pending', 'completed', 'failed', 'reversed');

CREATE TABLE transactions (
  id              text               PRIMARY KEY,
  type            transaction_type   NOT NULL,
  status          transaction_status NOT NULL,
  initiator_id    text               NOT NULL,
  counterparty_id text               NULL,
  amount_cents    bigint             NOT NULL CHECK (amount_cents > 0),
  currency        char(3)            NOT NULL,
  -- UNIQUE is what makes GET /v1/transfers/:id a single-row read and what ties a header to
  -- its legs.
  ref_id          text               NOT NULL UNIQUE,
  note            text               NULL CHECK (length(note) <= 280),
  failure_code    text               NULL,
  created_at      timestamptz        NOT NULL DEFAULT now(),
  updated_at      timestamptz        NOT NULL DEFAULT now(),
  CONSTRAINT chk_txn_id_prefix  CHECK (id LIKE 'txn\_%'),
  CONSTRAINT chk_txn_ref_prefix CHECK (ref_id LIKE 'ref\_%')
);

CREATE INDEX idx_txn_initiator    ON transactions (initiator_id, created_at DESC);
CREATE INDEX idx_txn_counterparty ON transactions (counterparty_id, created_at DESC)
  WHERE counterparty_id IS NOT NULL;

-- The holds row is mutable state ABOUT a reservation; the entries ARE the reservation.
CREATE TYPE hold_state AS ENUM ('pending', 'settled', 'released');

CREATE TABLE holds (
  id             text        PRIMARY KEY,
  account_id     text        NOT NULL REFERENCES accounts (id),
  amount_cents   bigint      NOT NULL CHECK (amount_cents > 0),
  currency       char(3)     NOT NULL,
  state          hold_state  NOT NULL DEFAULT 'pending',
  saga_id        text        NOT NULL,
  place_ref_id   text        NOT NULL,   -- the pending_settlement posting
  resolve_ref_id text        NULL,       -- the released / settled posting
  release_reason text        NULL,
  expires_at     timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz NULL,
  CONSTRAINT chk_holds_id_prefix CHECK (id LIKE 'hld\_%'),
  CONSTRAINT chk_holds_resolved CHECK (
    (state = 'pending'     AND resolve_ref_id IS NULL     AND resolved_at IS NULL)
    OR (state <> 'pending' AND resolve_ref_id IS NOT NULL AND resolved_at IS NOT NULL)
  )
);

-- THE load-bearing line: 05 will retry placeHold after a timeout it cannot distinguish from
-- a failure, and this index turns the second call into a lookup instead of a second
-- reservation of the same money.
CREATE UNIQUE INDEX uq_holds_saga ON holds (saga_id);
-- The expiry sweeper's only scan.
CREATE INDEX idx_holds_expiry ON holds (expires_at) WHERE state = 'pending';

GRANT SELECT, INSERT, UPDATE, DELETE ON transactions, holds TO app_rw;
GRANT SELECT                         ON transactions, holds TO read_side_ro;
