-- Split 15 §3 — card network settlement: the interchange singleton, 11's tables learning the
-- card_issuing rail, and the match ledger that settles each card movement at most once.
--
-- Every widened CHECK is re-added NOT VALID: a brief lock and no scan. 0031 validates them in a
-- transaction of its own, where the scan does not block writes. Every existing row already
-- satisfied the old, strictly narrower constraint.

-- ── §3.1 interchange revenue joins the owner-less singletons ────────────────────────────────
ALTER TABLE accounts DROP CONSTRAINT chk_accounts_owner;
ALTER TABLE accounts ADD CONSTRAINT chk_accounts_owner CHECK (
  (kind IN ('user_wallet', 'merchant_payout') AND owner_id IS NOT NULL)
  OR (kind IN ('funding_clearing', 'payout_clearing', 'fee_revenue', 'suspense', 'card_settlement',
               'interchange_revenue')
      AND owner_id IS NULL)
) NOT VALID;

INSERT INTO accounts (id, kind, owner_id, currency)
VALUES ('acc_interchange_revenue_usd', 'interchange_revenue', NULL, 'USD')
ON CONFLICT DO NOTHING;

-- ── §3.2 11's tables learn the third rail ───────────────────────────────────────────────────
ALTER TABLE recon_files DROP CONSTRAINT recon_files_rail_check;
ALTER TABLE recon_files ADD CONSTRAINT recon_files_rail_check
  CHECK (rail IN ('bank_ach', 'card_network', 'card_issuing')) NOT VALID;

ALTER TABLE recon_records DROP CONSTRAINT recon_records_rail_check;
ALTER TABLE recon_records ADD CONSTRAINT recon_records_rail_check
  CHECK (rail IN ('bank_ach', 'card_network', 'card_issuing')) NOT VALID;

ALTER TABLE recon_breaks DROP CONSTRAINT recon_breaks_rail_check;
ALTER TABLE recon_breaks ADD CONSTRAINT recon_breaks_rail_check
  CHECK (rail IN ('bank_ach', 'card_network', 'card_issuing')) NOT VALID;

-- A ledger-side issuing break names the card movement no report has settled (§6.4). It has no
-- record and no expectation, so the has-a-side rule learns the third side.
ALTER TABLE recon_breaks ADD COLUMN card_txn_id text REFERENCES card_transactions (id);
ALTER TABLE recon_breaks DROP CONSTRAINT recon_breaks_has_a_side;
ALTER TABLE recon_breaks ADD CONSTRAINT recon_breaks_has_a_side
  CHECK (record_id IS NOT NULL OR expectation_id IS NOT NULL OR card_txn_id IS NOT NULL) NOT VALID;
-- One break per (movement, class): what makes the sweep idempotent, like 11's record and
-- expectation indexes do for file runs.
CREATE UNIQUE INDEX recon_breaks_card_txn_uq
  ON recon_breaks (card_txn_id, classification) WHERE card_txn_id IS NOT NULL;

-- ── §3.3 card_settlement_matches — one row per card movement the network settled ────────────
CREATE TABLE card_settlement_matches (
  -- The key is the MOVEMENT: whatever the network sends later, a movement settles once.
  card_txn_id          text        PRIMARY KEY REFERENCES card_transactions (id),
  -- And a report line settles one movement.
  record_id            text        NOT NULL UNIQUE REFERENCES recon_records (id),
  file_id              text        NOT NULL REFERENCES recon_files (id),
  settle_ref_id        text        NOT NULL UNIQUE CHECK (settle_ref_id ~ '^rcn_[0-9a-f]{24}$'),
  network_amount_cents bigint      NOT NULL CHECK (network_amount_cents > 0),
  interchange_cents    bigint      NOT NULL CHECK (interchange_cents >= 0),
  matched_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX card_settlement_matches_file_idx ON card_settlement_matches (file_id);

-- Append-only, raise-not-swallow (10's audit-store precedent, as 11 adopted in plan D6).
CREATE OR REPLACE FUNCTION card_settlement_matches_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'card_settlement_matches is append-only (% blocked)', TG_OP
    USING ERRCODE = '55000';
END $$;

CREATE TRIGGER card_settlement_matches_no_update
  BEFORE UPDATE ON card_settlement_matches
  FOR EACH ROW EXECUTE FUNCTION card_settlement_matches_immutable();
CREATE TRIGGER card_settlement_matches_no_delete
  BEFORE DELETE ON card_settlement_matches
  FOR EACH ROW EXECUTE FUNCTION card_settlement_matches_immutable();

-- ── grants ──────────────────────────────────────────────────────────────────────────────────
GRANT SELECT, INSERT ON card_settlement_matches TO app_rw;
GRANT SELECT ON card_settlement_matches TO wallet_recon;
