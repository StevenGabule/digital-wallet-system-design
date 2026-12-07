-- Split 14 §3 — card issuing: the settlement singleton, cards, authorizations, posted card
-- movements, and the webhook ledger.
--
-- PAN-hostile like 04 (M6): the processor token is a token_ref, every id carries a prefix
-- CHECK, every word-valued column is enum-style, and the columns that must hold network text
-- (merchant names, processor ids) are listed in 04's PAN allow-list with the guard that
-- protects them — the webhook's Luhn scan runs before anything here is written.

-- ── §3.1 the network settlement liability joins the owner-less singletons ─────────────────
-- Re-created NOT VALID: a brief lock and no scan. 0027 validates it in a transaction of its
-- own, where the scan does not block writes.
ALTER TABLE accounts DROP CONSTRAINT chk_accounts_owner;
ALTER TABLE accounts ADD CONSTRAINT chk_accounts_owner CHECK (
  (kind IN ('user_wallet', 'merchant_payout') AND owner_id IS NOT NULL)
  OR (kind IN ('funding_clearing', 'payout_clearing', 'fee_revenue', 'suspense', 'card_settlement')
      AND owner_id IS NULL)
) NOT VALID;

INSERT INTO accounts (id, kind, owner_id, currency)
VALUES ('acc_card_settlement_usd', 'card_settlement', NULL, 'USD')
ON CONFLICT DO NOTHING;

-- ── §3.2 cards ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE cards (
  id                  text        PRIMARY KEY CHECK (id ~ '^crd_[0-9a-hjkmnp-tv-z]{16}$'),
  user_id             text        NOT NULL REFERENCES users (id),
  wallet_account_id   text        NOT NULL REFERENCES accounts (id),
  form                text        NOT NULL CHECK (form IN ('virtual', 'physical')),
  status              text        NOT NULL CHECK (status IN ('inactive', 'active', 'frozen', 'canceled')),
  -- The only handle on the card. The PAN lives at the processor and nowhere here.
  processor_token     token_ref   NOT NULL UNIQUE,
  brand               text        NOT NULL CHECK (brand IN ('visa', 'mastercard')),
  last4               char(4)     NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  exp_month           smallint    NOT NULL CHECK (exp_month BETWEEN 1 AND 12),
  exp_year            smallint    NOT NULL CHECK (exp_year BETWEEN 2000 AND 2100),
  per_txn_limit_cents bigint      NOT NULL DEFAULT 250000
                        CHECK (per_txn_limit_cents BETWEEN 1 AND 1000000),
  daily_limit_cents   bigint      NOT NULL DEFAULT 500000
                        CHECK (daily_limit_cents BETWEEN 1 AND 2000000),
  blocked_categories  text[]      NOT NULL DEFAULT '{}'
                        CHECK (blocked_categories <@ ARRAY['gambling', 'crypto', 'adult']::text[]),
  cancel_reason       text        CHECK (cancel_reason IN ('lost', 'stolen', 'user_request')),
  activated_at        timestamptz,
  canceled_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cards_limits_ordered CHECK (per_txn_limit_cents <= daily_limit_cents),
  -- Freeze is only reachable from active, so a frozen card was activated.
  CONSTRAINT cards_activated_stamped CHECK (status NOT IN ('active', 'frozen') OR activated_at IS NOT NULL),
  CONSTRAINT cards_canceled_shape CHECK (
    (status = 'canceled') = (canceled_at IS NOT NULL AND cancel_reason IS NOT NULL))
);
-- §2: one live physical card per user. The 5-live-cards cap is a count under SERIALIZABLE.
CREATE UNIQUE INDEX cards_one_live_physical ON cards (user_id)
  WHERE form = 'physical' AND status <> 'canceled';
CREATE INDEX cards_by_user ON cards (user_id, created_at DESC);

-- ── §3.3 card_authorizations ───────────────────────────────────────────────────────────────
CREATE TABLE card_authorizations (
  id                text        PRIMARY KEY CHECK (id ~ '^iau_[0-9a-hjkmnp-tv-z]{16}$'),
  card_id           text        NOT NULL REFERENCES cards (id),
  user_id           text        NOT NULL REFERENCES users (id),
  wallet_account_id text        NOT NULL REFERENCES accounts (id),
  network_auth_id   text        NOT NULL CHECK (length(network_auth_id) BETWEEN 1 AND 64),
  status            text        NOT NULL
                      CHECK (status IN ('approved', 'declined', 'reversed', 'expired', 'closed')),
  decline_reason    text        CHECK (decline_reason IN (
                      'card_inactive', 'card_frozen', 'card_canceled', 'card_expired',
                      'currency_not_supported', 'invalid_amount', 'kyc_not_approved',
                      'account_frozen', 'account_closed', 'system_read_only',
                      'merchant_category_blocked', 'exceeds_transaction_limit',
                      'exceeds_daily_limit', 'risk_blocked', 'risk_unavailable',
                      'insufficient_funds')),
  requested_cents   bigint      NOT NULL CHECK (requested_cents > 0),
  -- The CURRENT authorized amount: increments add, partial reversals subtract.
  approved_cents    bigint      NOT NULL CHECK (approved_cents >= 0),
  captured_cents    bigint      NOT NULL DEFAULT 0 CHECK (captured_cents >= 0),
  -- §6.4: the ONE live reservation (the last one, once the authorization is no longer open).
  hold_id           text        REFERENCES holds (id),
  hold_seq          integer     NOT NULL DEFAULT 0 CHECK (hold_seq >= 0),
  merchant_name     varchar(64) NOT NULL,
  merchant_mcc      char(4)     NOT NULL CHECK (merchant_mcc ~ '^[0-9]{4}$'),
  merchant_country  char(2)     CHECK (merchant_country ~ '^[A-Z]{2}$'),
  expires_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  closed_at         timestamptz,
  -- A network that re-asks about one authorization under a new event id gets the first answer.
  CONSTRAINT iau_network_id_per_card UNIQUE (card_id, network_auth_id),
  CONSTRAINT iau_declined_has_reason CHECK ((status = 'declined') = (decline_reason IS NOT NULL)),
  CONSTRAINT iau_declined_reserves_nothing CHECK (
    status <> 'declined' OR (approved_cents = 0 AND hold_id IS NULL AND expires_at IS NULL)),
  CONSTRAINT iau_approved_has_hold CHECK (
    status = 'declined' OR (hold_id IS NOT NULL AND hold_seq > 0 AND expires_at IS NOT NULL)),
  -- An OPEN authorization always has money left to clear; one that does not is closed.
  CONSTRAINT iau_open_has_remainder CHECK (status <> 'approved' OR approved_cents > captured_cents),
  CONSTRAINT iau_terminal_stamped CHECK (
    status IN ('approved', 'declined') OR closed_at IS NOT NULL)
);
CREATE INDEX iau_open_by_expiry ON card_authorizations (expires_at) WHERE status = 'approved';
-- The rolling-24h spend sum and the card's pending view.
CREATE INDEX iau_by_card ON card_authorizations (card_id, created_at DESC);

-- ── §3.4 card_transactions — every POSTED card movement ───────────────────────────────────
CREATE TABLE card_transactions (
  id               text        PRIMARY KEY CHECK (id ~ '^ict_[0-9a-hjkmnp-tv-z]{16}$'),
  card_id          text        NOT NULL REFERENCES cards (id),
  user_id          text        NOT NULL REFERENCES users (id),
  authorization_id text        REFERENCES card_authorizations (id),
  kind             text        NOT NULL CHECK (kind IN ('capture', 'force_capture', 'refund')),
  -- Unique: a second message about one clearing or refund never posts twice (§8 #4).
  network_txn_id   text        NOT NULL UNIQUE CHECK (length(network_txn_id) BETWEEN 1 AND 64),
  amount_cents     bigint      NOT NULL CHECK (amount_cents > 0),
  wallet_cents     bigint      NOT NULL CHECK (wallet_cents >= 0),
  suspense_cents   bigint      NOT NULL CHECK (suspense_cents >= 0),
  txn_id           text        NOT NULL UNIQUE REFERENCES transactions (id),
  ref_id           text        NOT NULL UNIQUE CHECK (ref_id LIKE 'ref\_%'),
  merchant_name    varchar(64) NOT NULL,
  merchant_mcc     char(4)     NOT NULL CHECK (merchant_mcc ~ '^[0-9]{4}$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ict_split_sums CHECK (wallet_cents + suspense_cents = amount_cents),
  CONSTRAINT ict_capture_has_authorization CHECK (kind <> 'capture' OR authorization_id IS NOT NULL)
);
CREATE INDEX ict_by_card ON card_transactions (card_id, created_at DESC);

-- ── §3.5 card_network_events — the webhook ledger ──────────────────────────────────────────
-- The raw body is never stored: its digest proves "same id, same bytes", and `outcome` is the
-- exact answer we gave, so a redelivery gets it back unchanged.
CREATE TABLE card_network_events (
  provider_event_id text        PRIMARY KEY CHECK (length(provider_event_id) BETWEEN 1 AND 128),
  event_type        text        NOT NULL CHECK (event_type IN (
                      'authorization.request', 'authorization.incremental',
                      'authorization.reversal', 'clearing', 'refund')),
  card_id           text        REFERENCES cards (id),
  body_sha256       bytea       NOT NULL CHECK (length(body_sha256) = 32),
  outcome           jsonb       NOT NULL CHECK (NOT contains_pan_like(outcome::text)),
  received_at       timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON cards, card_authorizations, card_transactions,
  card_network_events TO app_rw;
GRANT SELECT ON cards, card_authorizations, card_transactions, card_network_events TO wallet_recon;
