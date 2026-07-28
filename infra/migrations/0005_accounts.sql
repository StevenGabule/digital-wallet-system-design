-- Split 02 §3.3–§3.4.
CREATE TYPE account_kind AS ENUM (
  'user_wallet', 'funding_clearing', 'payout_clearing',
  'merchant_payout', 'fee_revenue', 'suspense'
);
CREATE TYPE account_status AS ENUM ('active', 'frozen', 'closed');

CREATE TABLE accounts (
  id             text           PRIMARY KEY,
  kind           account_kind   NOT NULL,
  owner_id       text           NULL,   -- user id, merchant id, or NULL for singletons
  currency       char(3)        NOT NULL,
  balance_cents  bigint         NOT NULL DEFAULT 0,  -- Σ signed(settled legs)
  pending_cents  bigint         NOT NULL DEFAULT 0,  -- Σ signed(pending_settlement + released)
  status         account_status NOT NULL DEFAULT 'active',
  shard          smallint       NOT NULL GENERATED ALWAYS AS (shard_of(id)) STORED,
  created_at     timestamptz    NOT NULL DEFAULT now(),
  updated_at     timestamptz    NOT NULL DEFAULT now(),

  CONSTRAINT chk_accounts_id_prefix CHECK (id LIKE 'acc\_%'),
  CONSTRAINT chk_accounts_owner CHECK (
    (kind IN ('user_wallet', 'merchant_payout') AND owner_id IS NOT NULL)
    OR (kind IN ('funding_clearing', 'payout_clearing', 'fee_revenue', 'suspense')
        AND owner_id IS NULL)
  ),
  -- THE LAST LINE OF DEFENCE. If every application assertion fails, the database still
  -- refuses to let a customer-facing account go negative or spend a held cent.
  --
  -- The arithmetic is IDENTICAL to postEntries' in-transaction assertion (§6.3 step 2), by
  -- construction rather than by coincidence: both are expressed as post-state
  -- `balance + LEAST(pending, 0) >= 0`, so the application check and this constraint can
  -- never disagree about the edge case. If you change one, change the other in the same
  -- commit.
  CONSTRAINT chk_accounts_no_overdraft CHECK (
    kind NOT IN ('user_wallet', 'merchant_payout')
    OR (balance_cents >= 0 AND balance_cents + LEAST(pending_cents, 0) >= 0)
  )
);

-- One wallet per user per currency; one payout account per merchant per currency.
CREATE UNIQUE INDEX uq_accounts_owner_kind
  ON accounts (kind, owner_id, currency)
  WHERE owner_id IS NOT NULL;

-- Exactly one of each internal account per currency.
CREATE UNIQUE INDEX uq_accounts_singleton
  ON accounts (kind, currency)
  WHERE owner_id IS NULL;

CREATE INDEX idx_accounts_shard ON accounts (shard);

-- §3.4 chart of accounts. Deterministic ids so migrations and tests reference them without a
-- lookup. Internal accounts are ALLOWED to go negative and that is the point: a negative
-- funding_clearing is exactly "money credited to wallets that the rail has not yet
-- delivered", which is a number finance wants to see, not an error.
INSERT INTO accounts (id, kind, owner_id, currency) VALUES
  ('acc_funding_clearing_usd', 'funding_clearing', NULL, 'USD'),
  ('acc_payout_clearing_usd',  'payout_clearing',  NULL, 'USD'),
  ('acc_fee_revenue_usd',      'fee_revenue',      NULL, 'USD'),
  ('acc_suspense_usd',         'suspense',         NULL, 'USD');

GRANT SELECT, INSERT, UPDATE, DELETE ON accounts TO app_rw;
GRANT SELECT                         ON accounts TO read_side_ro;
