-- Split 14 §3 (plan D1) — the two enum values card issuing needs, in a migration of their
-- own: the runner wraps each file in one transaction, and Postgres refuses to USE an enum
-- value inside the transaction that added it ("unsafe use of new value"). 0026 uses both.

-- The network settlement liability: what the platform owes the card network for clearings
-- not yet paid out. An internal singleton, allowed to go either way (02's SINGLETON_KINDS).
ALTER TYPE account_kind ADD VALUE IF NOT EXISTS 'card_settlement';

-- The header type of a posted card purchase. Card refunds reuse 'refund'.
ALTER TYPE transaction_type ADD VALUE IF NOT EXISTS 'card_purchase';
