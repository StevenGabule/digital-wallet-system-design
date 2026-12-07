-- Split 15 §3.1 (plan D1) — the account kind card settlement needs, in a migration of its own:
-- the runner wraps each file in one transaction, and Postgres refuses to USE an enum value
-- inside the transaction that added it ("unsafe use of new value"). 0030 uses it.

-- What the platform earns as card issuer: credited on every settled purchase, debited on every
-- settled refund. Kept apart from fee_revenue (merchant fees) so finance reads two lines, not one.
ALTER TYPE account_kind ADD VALUE IF NOT EXISTS 'interchange_revenue';
