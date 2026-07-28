-- Split 02 §4.6. The `WalletDirectory` port is one function wide so 02 never selects from
-- 03's tables directly; this view is that one function's entire surface area.
--
-- 03 will extend `users` with KYC columns and state. Because this view names only the three
-- columns 01 owns (`id`, `handle`, `phone_e164`), that extension cannot break it — and 02
-- cannot accidentally start depending on a KYC column either.
CREATE VIEW wallet_directory AS
  SELECT u.id                AS user_id,
         u.handle,
         u.phone_e164,
         a.id                AS account_id,
         a.currency
    FROM users u
    JOIN accounts a
      ON a.owner_id = u.id
     AND a.kind     = 'user_wallet'
     AND a.status   = 'active';   -- a frozen wallet is not a valid transfer target

GRANT SELECT ON wallet_directory TO app_rw, read_side_ro;
