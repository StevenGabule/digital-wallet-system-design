-- Split 02 §3.5–§3.7. Entries are the source of truth; `accounts` is a cache with a strong
-- guarantee. Append-only, always.
CREATE TYPE entry_direction AS ENUM ('debit', 'credit');
CREATE TYPE entry_state     AS ENUM ('pending_settlement', 'settled', 'released');

CREATE TABLE ledger_entries (
  id              text            NOT NULL,
  account_id      text            NOT NULL REFERENCES accounts (id),
  ref_id          text            NOT NULL,
  direction       entry_direction NOT NULL,
  amount_cents    bigint          NOT NULL,
  currency        char(3)         NOT NULL,
  state           entry_state     NOT NULL,
  account_shard   smallint        NOT NULL,
  reverses_ref_id text            NULL,   -- M9: what this correction reverses
  created_at      timestamptz     NOT NULL DEFAULT now(),

  -- One signed number, computed by the DATABASE, so no caller can disagree about sign. A
  -- signed amount_cents plus a direction column is two sources of truth for one fact, and
  -- they eventually disagree.
  signed_amount_cents bigint GENERATED ALWAYS AS
    (CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END) STORED,

  CONSTRAINT chk_entries_amount_positive CHECK (amount_cents > 0),
  CONSTRAINT chk_entries_id_prefix  CHECK (id LIKE 'led\_%'),
  CONSTRAINT chk_entries_ref_prefix CHECK (ref_id LIKE 'ref\_%'),
  PRIMARY KEY (id, created_at)   -- the partition key must be in the PK
) PARTITION BY RANGE (created_at);

CREATE INDEX idx_entries_account_created ON ledger_entries (account_id, created_at DESC);
CREATE INDEX idx_entries_ref             ON ledger_entries (ref_id);
CREATE INDEX idx_entries_shard           ON ledger_entries (account_shard, created_at);
-- 11's reconciliation input: open pending legs, cheaply.
CREATE INDEX idx_entries_pending ON ledger_entries (state, created_at)
  WHERE state = 'pending_settlement';

-- A TRIGGER THAT RAISES, not `CREATE RULE … DO INSTEAD NOTHING`. A rule makes a stray UPDATE
-- a silent no-op; the migration that "worked" then ships and an auditor finds the mismatch.
-- Loud beats quiet in a ledger.
CREATE FUNCTION ledger_entries_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION
      'ledger_entries is append-only: % rejected on %. Corrections are reversing entries (M9).',
      TG_OP, TG_TABLE_NAME
      USING ERRCODE = 'restrict_violation';
  END $$;

-- Declared on the PARTITIONED PARENT: Postgres clones a regular trigger to every partition,
-- including ones created years from now.
CREATE TRIGGER trg_ledger_entries_no_mutate
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entries_immutable();

-- Balanced legs, checked at COMMIT rather than per statement, so a multi-statement posting
-- (settleHold writes four legs) is legal while it is being assembled.
CREATE FUNCTION ledger_entries_balanced() RETURNS trigger
  LANGUAGE plpgsql AS $$
  DECLARE total bigint;
  BEGIN
    SELECT COALESCE(SUM(signed_amount_cents), 0) INTO total
      FROM ledger_entries WHERE ref_id = NEW.ref_id;
    IF total <> 0 THEN
      RAISE EXCEPTION 'unbalanced ref_id %: legs sum to % cents, expected 0', NEW.ref_id, total
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
  END $$;

-- A CONSTRAINT trigger is NOT cloned to partitions — unlike the immutability trigger above.
-- That asymmetry is the trap this function exists to close, and §9.1 walks pg_trigger for
-- every partition so CI fails if either trigger is ever missing.
CREATE FUNCTION create_ledger_partition(month_start date) RETURNS void
  LANGUAGE plpgsql AS $$
  DECLARE part text := format('ledger_entries_%s', to_char(month_start, 'YYYYMM'));
  BEGIN
    -- IF NOT EXISTS makes the whole function idempotent and re-runnable, which is what lets
    -- the monthly runway job be dumb.
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF ledger_entries
         FOR VALUES FROM (%L) TO (%L)',
      part, month_start, month_start + interval '1 month');

    -- The one line that must not be forgotten. Guarded so a second call does not raise.
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
       WHERE c.relname = part
         AND c.relnamespace = current_schema()::regnamespace
         AND t.tgname = 'trg_balanced'
    ) THEN
      EXECUTE format(
        'CREATE CONSTRAINT TRIGGER trg_balanced AFTER INSERT ON %I
           DEFERRABLE INITIALLY DEFERRED
           FOR EACH ROW EXECUTE FUNCTION ledger_entries_balanced()', part);
    END IF;
  END $$;

-- NO DEFAULT PARTITION, deliberately. A default turns "we forgot to create next month" from
-- a loud INSERT failure into rows landing in the wrong place, and then blocks creating the
-- correct partition later without moving them. The mitigation is the opposite: three months
-- of runway, a monthly job that extends it, and an alarm at 14 days remaining. Running out
-- must be a page before it is an outage, and an outage before it is silent misfiling.
SELECT create_ledger_partition((date_trunc('month', now())::date + (n || ' month')::interval)::date)
  FROM generate_series(0, 3) AS n;

-- Belt to the trigger's braces: the trigger stops a superuser too, the revoke stops the
-- application role from even trying.
GRANT SELECT, INSERT ON ledger_entries TO app_rw;
REVOKE UPDATE, DELETE, TRUNCATE ON ledger_entries FROM app_rw;
GRANT SELECT ON ledger_entries TO read_side_ro;
