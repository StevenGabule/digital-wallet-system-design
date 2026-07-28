-- Amendment 12.1 (R11). Roles are CLUSTER-GLOBAL, not schema-scoped: every parallel test
-- worker runs this file into its own schema against the same cluster, and the per-schema
-- advisory lock does NOT serialize them because the key differs per schema.
--
-- The guard must catch BOTH codes. duplicate_object (42710) is what a *sequential* re-run
-- raises. A *concurrent* CREATE ROLE loses the race on pg_authid's unique index and raises
-- unique_violation (23505) instead — verified against postgres:16. Catching only
-- duplicate_object, as the spec's snippet does, fails under migrate-concurrent.
-- ORDER IS LOAD-BEARING: a losing CREATE ROLE blocks on the winner's uncommitted pg_authid
-- tuple while holding its own migration transaction, so two concurrent runners creating
-- roles in different orders deadlock (40P01) — and the runner has no retry loop. Keep this
-- list in one fixed order.
DO $$ BEGIN CREATE ROLE app_rw NOLOGIN;              EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE read_side_ro NOLOGIN;        EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE notifier_rw NOLOGIN;         EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE wallet_audit_reader NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE wallet_ops NOLOGIN;          EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE wallet_recon NOLOGIN;        EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;

-- Baseline grants for 01's tables only. Unqualified table names resolve in the migration's
-- search_path, so these apply per-schema; GRANT ON SCHEMA needs a literal identifier, hence
-- the format(). Later splits grant their own tables; split 13 verifies the whole matrix.
DO $$ BEGIN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO app_rw, read_side_ro', current_schema);
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON outbox_events, users TO app_rw;
GRANT SELECT                         ON outbox_events, users TO read_side_ro;
