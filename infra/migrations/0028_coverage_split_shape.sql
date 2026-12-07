-- Split 14 — let the coverage map record a claim by a split numbered past 13.
--
-- 0022 pinned audit.requirement_claims.split to '^(0[1-9]|1[0-3])-…', the thirteen v1 splits.
-- 14-card-issuing claims F13, so its first coverage run failed that CHECK. The database keeps
-- the SHAPE only. MEMBERSHIP is enforced where the manifest lives: KNOWN_SPLITS in
-- packages/observability/src/coverage.ts, proven by the coverage test "a claim naming a
-- split not in the manifest fails". Pinning a number range here would cost every later split
-- a migration and would still not check that the named split exists.
--
-- Global audit-schema DDL: serialize across concurrent per-schema runners (0022's lock), and
-- stay a no-op for every runner after the first.
SELECT pg_advisory_xact_lock(hashtext('wallet_audit_global_ddl'));

DO $$ BEGIN
  ALTER TABLE audit.requirement_claims DROP CONSTRAINT IF EXISTS requirement_claims_split_check;
  ALTER TABLE audit.requirement_claims ADD CONSTRAINT requirement_claims_split_shape
    CHECK (split ~ '^[0-9]{2}-[a-z][a-z-]*$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
