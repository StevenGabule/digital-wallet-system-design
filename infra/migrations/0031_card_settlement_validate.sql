-- Split 15 §3 (plan D1) — prove 0030's re-created CHECKs against existing rows.
--
-- Its own migration on purpose, as 14's 0027 is: VALIDATE scans the table but holds only
-- SHARE UPDATE EXCLUSIVE, so writes keep flowing — unless it runs inside the transaction that
-- already took ACCESS EXCLUSIVE for the ADD, which putting it in 0030 would have done.
ALTER TABLE accounts VALIDATE CONSTRAINT chk_accounts_owner;
ALTER TABLE recon_files VALIDATE CONSTRAINT recon_files_rail_check;
ALTER TABLE recon_records VALIDATE CONSTRAINT recon_records_rail_check;
ALTER TABLE recon_breaks VALIDATE CONSTRAINT recon_breaks_rail_check;
ALTER TABLE recon_breaks VALIDATE CONSTRAINT recon_breaks_has_a_side;
