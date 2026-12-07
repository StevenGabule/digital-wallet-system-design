-- Split 16 §3 (plan D1) — prove 0033's re-created and added CHECKs against existing rows.
--
-- Its own migration on purpose, as 14's 0027 and 15's 0031 are: VALIDATE scans the table but
-- holds only SHARE UPDATE EXCLUSIVE, so writes keep flowing — unless it runs inside the
-- transaction that already took ACCESS EXCLUSIVE for the ADD, which putting it in 0033 would
-- have done. Every existing row already satisfied the old, strictly narrower constraints, and
-- no existing dispute has the new source.
ALTER TABLE card_transactions VALIDATE CONSTRAINT card_transactions_kind_check;
ALTER TABLE card_network_events VALIDATE CONSTRAINT card_network_events_event_type_check;
ALTER TABLE recon_records VALIDATE CONSTRAINT recon_records_record_type_check;
ALTER TABLE disputes VALIDATE CONSTRAINT disputes_cardholder_shape;
