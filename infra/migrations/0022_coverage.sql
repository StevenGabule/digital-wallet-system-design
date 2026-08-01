-- Split 13 §3.3 — the coverage map's landing tables. Global (audit schema, 10's shape):
-- a coverage run is a repository-level fact, keyed by run_id.

-- Global audit-schema DDL + ACLs: serialize across concurrent per-schema runners.
SELECT pg_advisory_xact_lock(hashtext('wallet_audit_global_ddl'));

DO $$ BEGIN
  CREATE TABLE audit.coverage_runs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, started_at timestamptz NOT NULL DEFAULT now(),
    git_sha text NOT NULL,
    map_sha256    char(64) NOT NULL,   -- of requirements.yaml, so a silent loosening is in the history
    report_sha256 char(64) NOT NULL,   -- of the Vitest JSON report consumed
    ok boolean, gap_count integer
  );

  CREATE TABLE audit.requirement_coverage (
    run_id         bigint NOT NULL REFERENCES audit.coverage_runs(id) ON DELETE CASCADE,
    requirement_id text   NOT NULL CHECK (requirement_id ~ '^[FNMX][0-9]{1,2}b?$'),
    kind           text   NOT NULL GENERATED ALWAYS AS (left(requirement_id, 1)) STORED,
    statement      text   NOT NULL CHECK (statement <> ''),
    disposition    text   NOT NULL CHECK (disposition IN ('owned','shared','excluded')),
    PRIMARY KEY (run_id, requirement_id)
  );

  CREATE TABLE audit.requirement_claims (
    run_id         bigint NOT NULL,
    requirement_id text   NOT NULL,
    split          text   NOT NULL CHECK (split ~ '^(0[1-9]|1[0-3])-[a-z-]+$'),
    -- 'sole' for a single owner; for a shared requirement, the half this split owns, in
    -- words. An empty or duplicated role on a shared requirement is what makes "shared"
    -- mean something.
    role           text   NOT NULL CHECK (length(role) BETWEEN 4 AND 120),
    PRIMARY KEY (run_id, requirement_id, split),
    FOREIGN KEY (run_id, requirement_id)
      REFERENCES audit.requirement_coverage(run_id, requirement_id) ON DELETE CASCADE,
    CONSTRAINT claims_role_uniq UNIQUE (run_id, requirement_id, role)
  );

  CREATE TABLE audit.coverage_discharge (
    run_id         bigint NOT NULL,
    requirement_id text   NOT NULL,
    split          text   NOT NULL,
    test_name      text   NOT NULL CHECK (test_name <> ''),   -- Vitest "suite > name", not a file path
    outcome        text   NOT NULL CHECK (outcome IN ('passed','failed','skipped','missing')),
    PRIMARY KEY (run_id, requirement_id, test_name),
    FOREIGN KEY (run_id, requirement_id)
      REFERENCES audit.requirement_coverage(run_id, requirement_id) ON DELETE CASCADE
  );
EXCEPTION WHEN duplicate_table OR unique_violation THEN NULL; END $$;

GRANT USAGE ON SCHEMA audit TO wallet_ops;
GRANT SELECT, INSERT ON audit.coverage_runs, audit.requirement_coverage,
                        audit.requirement_claims, audit.coverage_discharge TO wallet_ops;
GRANT SELECT ON audit.coverage_runs, audit.requirement_coverage,
                audit.requirement_claims, audit.coverage_discharge TO wallet_audit_reader;

-- Identity columns mint from sequences; an INSERT grant without them is a landmine.
GRANT USAGE, SELECT ON SEQUENCE audit.coverage_runs_id_seq TO wallet_ops;
