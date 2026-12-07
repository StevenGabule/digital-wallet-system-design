-- Split 16 §3 — issuer-side card chargebacks: two new card movement kinds, the chargeback
-- table, the cardholder dispute source, and the representment line on 15's report.
--
-- Every widened CHECK is re-added NOT VALID under its existing name (15's 0030 convention):
-- a brief lock and no scan. 0034 validates them in a transaction of its own.

-- ── plan D2: refuse a database 10's reversal path has already corrupted ─────────────────────
-- Before this split, 10 would reverse a card purchase like any wallet transaction: credit the
-- wallet, debit card_settlement, and tell the network nothing. Such a row means
-- card_settlement already disagrees with the network, and spec §9.1 #6 could not be claimed
-- over it. Fix it by hand first; the runner's per-file transaction leaves the schema at 0031.
DO $$
DECLARE bad text;
BEGIN
  SELECT r.id INTO bad
    FROM reversal_requests r
    JOIN card_transactions c ON c.ref_id = r.original_ref_id
   WHERE r.status = 'executed'
   LIMIT 1;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'split 16 (0033): executed reversal % targets a card movement; card_settlement '
      'no longer matches the network. Correct it by hand before migrating.', bad;
  END IF;
END $$;

-- ── §3.1 card_transactions learns two kinds ────────────────────────────────────────────────
ALTER TABLE card_transactions DROP CONSTRAINT card_transactions_kind_check;
ALTER TABLE card_transactions ADD CONSTRAINT card_transactions_kind_check
  CHECK (kind IN ('capture', 'force_capture', 'refund', 'chargeback', 'representment')) NOT VALID;

-- The representment arrives on 14's webhook as a sixth message type.
ALTER TABLE card_network_events DROP CONSTRAINT card_network_events_event_type_check;
ALTER TABLE card_network_events ADD CONSTRAINT card_network_events_event_type_check
  CHECK (event_type IN (
    'authorization.request', 'authorization.incremental', 'authorization.reversal',
    'clearing', 'refund', 'chargeback.representment')) NOT VALID;

-- ── §6.6 / plan D14: 15's report gains a representment line ───────────────────────────────
-- 'chargeback' is already admitted (11). Direction alone cannot tell a chargeback from a
-- refund, so the line's kind is (record_type, direction).
ALTER TABLE recon_records DROP CONSTRAINT recon_records_record_type_check;
ALTER TABLE recon_records ADD CONSTRAINT recon_records_record_type_check
  CHECK (record_type IN ('settlement', 'return', 'chargeback', 'fee', 'adjustment', 'representment')) NOT VALID;

-- ── §3.3 disputes learns the source ────────────────────────────────────────────────────────
ALTER TABLE disputes ADD CONSTRAINT disputes_cardholder_shape CHECK (
  source <> 'cardholder' OR (claimant_user_id IS NOT NULL AND respond_by_at IS NOT NULL)
) NOT VALID;

-- The twin of 10's customer index: a repeat POST /v1/disputes returns the live dispute.
CREATE UNIQUE INDEX disputes_one_live_cardholder_claim
  ON disputes (subject_ref_id, claimant_user_id)
  WHERE source = 'cardholder' AND status <> 'closed';
CREATE INDEX disputes_cardholder_deadline_sweep ON disputes (respond_by_at)
  WHERE source = 'cardholder' AND status IN ('open', 'under_review', 'evidence_submitted');

-- Plan D13: each deadline notice fires once. Set by UPDATE … WHERE <marker> IS NULL RETURNING
-- in the transaction that enqueues the event. Both sources use deadline_warned_at.
ALTER TABLE disputes ADD COLUMN deadline_warned_at timestamptz;
ALTER TABLE disputes ADD COLUMN window_missed_at   timestamptz;

-- ── §3.2 card_chargebacks ──────────────────────────────────────────────────────────────────
-- One row per chargeback, from the agent's request to the network's last word. Four-eyes lives
-- in the storage layer, copied from 10's reversal_requests (plan D8).
CREATE TABLE card_chargebacks (
  id                        text        PRIMARY KEY CHECK (id ~ '^icb_[0-9a-hjkmnp-tv-z]{16}$'),
  dispute_id                text        NOT NULL REFERENCES disputes (id),
  capture_txn_id            text        NOT NULL REFERENCES card_transactions (id),
  card_id                   text        NOT NULL REFERENCES cards (id),
  user_id                   text        NOT NULL REFERENCES users (id),
  amount_cents              bigint      NOT NULL CHECK (amount_cents > 0),
  reason                    text        NOT NULL CHECK (reason IN (
                              'fraud', 'not_received', 'not_as_described', 'duplicate',
                              'incorrect_amount', 'credit_not_processed')),
  status                    text        NOT NULL CHECK (status IN (
                              'pending_approval', 'approved', 'filed', 'represented',
                              'rejected', 'network_declined', 'expired')),
  requires_approval         boolean     NOT NULL,
  requested_by_agent_id     text        NOT NULL CHECK (requested_by_agent_id ~ '^agt_'),
  approved_by_agent_id      text        CHECK (approved_by_agent_id ~ '^agt_'),
  approved_at               timestamptz,
  rejected_reason           text        CHECK (length(rejected_reason) BETWEEN 1 AND 500
                                               AND NOT contains_pan_like(rejected_reason)),
  -- A snake_case code from the processor's answer. It starts with a letter, so no bare digit
  -- run fits, and the PAN CHECK covers one embedded after it (plan D20).
  decline_reason            text        CHECK (decline_reason ~ '^[a-z][a-z0-9_]{0,63}$'
                                               AND NOT contains_pan_like(decline_reason)),
  expires_at                timestamptz NOT NULL,
  -- The processor's case id, from its synchronous filing answer (plan D10 scans it).
  network_case_id           text        UNIQUE CHECK (length(network_case_id) BETWEEN 1 AND 64),
  filed_at                  timestamptz,
  respond_by_at             timestamptz,
  chargeback_card_txn_id    text        UNIQUE REFERENCES card_transactions (id),
  representment_card_txn_id text        UNIQUE REFERENCES card_transactions (id),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT icb_no_self_approval CHECK (approved_by_agent_id <> requested_by_agent_id),
  CONSTRAINT icb_approved_shape CHECK ((approved_by_agent_id IS NULL) = (approved_at IS NULL)),
  -- A row that needed a second agent cannot be past approval without one.
  CONSTRAINT icb_four_eyes CHECK (
    NOT requires_approval
    OR status IN ('pending_approval', 'rejected', 'expired')
    OR approved_by_agent_id IS NOT NULL),
  CONSTRAINT icb_rejected_shape CHECK ((status = 'rejected') = (rejected_reason IS NOT NULL)),
  CONSTRAINT icb_declined_shape CHECK ((status = 'network_declined') = (decline_reason IS NOT NULL)),
  CONSTRAINT icb_filed_shape CHECK (
    (status IN ('filed', 'represented')) = (
      network_case_id IS NOT NULL AND filed_at IS NOT NULL AND respond_by_at IS NOT NULL
      AND chargeback_card_txn_id IS NOT NULL)),
  CONSTRAINT icb_represented_shape CHECK ((status = 'represented') = (representment_card_txn_id IS NOT NULL))
);
-- Spec §3.2 (S4): a row is live while pending_approval, approved, filed or represented. Only
-- live rows are unique, so a rejected, expired or network-declined request is history that
-- blocks nothing; filed and represented stay live for good (one network round per purchase).
CREATE UNIQUE INDEX icb_one_live_per_dispute ON card_chargebacks (dispute_id)
  WHERE status IN ('pending_approval', 'approved', 'filed', 'represented');
CREATE UNIQUE INDEX icb_one_live_per_capture ON card_chargebacks (capture_txn_id)
  WHERE status IN ('pending_approval', 'approved', 'filed', 'represented');
CREATE INDEX card_chargebacks_redrive ON card_chargebacks (updated_at) WHERE status = 'approved';
CREATE INDEX card_chargebacks_expiry ON card_chargebacks (expires_at) WHERE status = 'pending_approval';
CREATE INDEX card_chargebacks_queue ON card_chargebacks (status, created_at DESC);

-- Spec §6.3's cap and 14's refund handler both read the movements of one authorization.
CREATE INDEX ict_by_authorization ON card_transactions (authorization_id)
  WHERE authorization_id IS NOT NULL;

-- 15 reads card movements, never chargebacks: no wallet_recon grant.
GRANT SELECT, INSERT, UPDATE ON card_chargebacks TO app_rw;
