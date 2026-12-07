-- Split 16 §3 (plan D1) — the enum values issuer chargebacks need, in a migration of their
-- own: the runner wraps each file in one transaction, and Postgres refuses to USE an enum
-- value inside the transaction that added it ("unsafe use of new value"). 0033 uses all three.

-- A cardholder disputing a card purchase: 10's third dispute source, beside 'customer'
-- (a wallet transfer) and 'network' (an acquiring-side chargeback on a top-up).
ALTER TYPE dispute_source ADD VALUE IF NOT EXISTS 'cardholder';

-- The header types of the two new network movements: the chargeback credit and the
-- merchant's representment debit.
ALTER TYPE transaction_type ADD VALUE IF NOT EXISTS 'card_chargeback';
ALTER TYPE transaction_type ADD VALUE IF NOT EXISTS 'card_representment';
