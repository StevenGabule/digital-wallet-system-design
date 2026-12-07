-- Split 14 §3.1 (plan D3) — prove the re-created chk_accounts_owner against existing rows.
--
-- Its own migration on purpose. 0026 adds the constraint NOT VALID, which is a brief lock and
-- no scan. VALIDATE scans the table but holds only SHARE UPDATE EXCLUSIVE, so writes keep
-- flowing — unless it runs inside the transaction that already took ACCESS EXCLUSIVE for the
-- ADD, which is what putting it in 0026 would have done (the runner wraps each file in one
-- transaction). Every existing row already satisfied the old, strictly narrower constraint.
ALTER TABLE accounts VALIDATE CONSTRAINT chk_accounts_owner;
