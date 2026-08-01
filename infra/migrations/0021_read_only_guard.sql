-- Split 13 §6.4 — the database backstop of the degradation ladder, deliberately the same
-- shape as 10's ledger_freeze_guard, with the same principled bypass. The edge plugin is
-- the friendly path (503 service_read_only); this is the one that cannot be bypassed. A
-- path that forgets the edge is ugly and correct; a path with neither is impossible.
--
-- Schema-local (like the table it reads); the mode row is a single tuple — a buffer-cache
-- hit, not IO.

CREATE FUNCTION ops_read_only_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE m text;
BEGIN
  -- A correction always passes. A degraded system must never be prevented from fixing
  -- itself — exactly the bypass 10 established for freezes.
  IF NEW.reverses_ref_id IS NOT NULL THEN RETURN NEW; END IF;
  SELECT mode INTO m FROM ops_degradation_mode WHERE id = 1;
  IF m IS NOT NULL AND m <> 'full' THEN
    RAISE EXCEPTION 'system is in % mode; new money movement is blocked', m USING ERRCODE = '55006';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER ledger_entries_read_only_guard BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ops_read_only_guard();
