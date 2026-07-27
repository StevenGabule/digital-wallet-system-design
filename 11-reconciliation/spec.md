# Split 11 — Reconciliation

**Requirements owned:** M7 (reconciliation with the outside world), N1 (zero lost or duplicated funds — jointly with 02)
**Depends on:** 02 (`postEntries`, `getBalance`, the `pending_settlement` entries, the chart of accounts) · 04 (`BankRail`/`CardRail` settlement-file generation and their record formats) · 05 (top-up and cash-out `pending_settlement` entries, ACH returns) · 07 (merchant payout `pending_settlement` entries) · 01 (`Money`, `withTransaction`, `enqueueEvent`, `Principal`, `idempotent()`)
**Consumed by:** 09 (break and drift events → notifications) · 13 (alarms, audit trail, degradation ladder)

---

## 1. Purpose

02 makes the ledger internally consistent. Nothing in 02 can tell you whether the money it
describes actually exists at the bank. This split closes that loop: it takes each rail's own
account of what moved, matches it against the ledger's `pending_settlement` entries, settles
what agrees, and refuses to guess about what does not.

The ledger and the rail drift constantly, for three ordinary reasons that are not bugs:

| Cause | Shape of the drift |
|---|---|
| Pending ACH not yet cleared | We debited `funding_clearing` on Monday; the bank moves cash on Wednesday. For two days the ledger asserts a movement the bank has not made. |
| Chargebacks landing days later | A card payment settled in June is clawed back in August, inside a 60-day window we do not control. |
| Network fees on their own schedule | Interchange posts as its own record, unlinked to any transaction we initiated, on the network's calendar. |

This is precisely why the user-visible balance is two numbers. `available` is money the rail has
already moved and cannot take back on its own initiative; `pending` is money we have committed
to but the outside world has not confirmed. Collapsing them into one number would mean either
lying about spendability or refusing to show a top-up for two days. Reconciliation is the
process that moves an amount from the second number to the first, and it is the only process
allowed to.

Second job, same theme, different direction: a nightly resum of `ledger_entries` per account
compared against `accounts.balance_cents`. 02's materialized cache is written in the same
transaction as the entries, so it should never drift. This job exists to find out when "should
never" was wrong. That alarm firing has always meant a bug, never a rounding quirk — there is
no rounding in integer cents.

---

## 2. Scope

### In scope

- Nightly ingest of each rail's settlement file from S3, parsed into normalized records.
- The matching algorithm: file records → `pending_settlement` ledger entries, staged passes,
  N:1 and 1:N cases, fee-adjusted amounts.
- Settlement postings for clean matches (`pending_settlement` → `settled`).
- Break classification, the `suspense` postings that some classes require, and the break record.
- The finance-ops review queue: list, detail, assign, resolve, aging, audit record per resolution.
- Idempotence: content-hashed file and record ledgers, deterministic posting refs, a re-run that
  produces zero additional postings.
- The nightly drift check and its alarm, incremental over a billions-of-rows table, off the
  write path.
- Cadence, business-date windowing, late files, missing files, amended files.
- `settlement_expectations` — the ledger↔rail cross-reference that makes exact matching possible.

### Out of scope (and which split owns it instead)

| Not mine | Owner | Why |
|---|---|---|
| Generating settlement files; the `BankRail`/`CardRail` interfaces; the controllable clock | 04 | The file format is 04's contract with me. I consume, never author. |
| The saga that creates a top-up/cash-out and its compensations; the ACH return webhook | 05 | A return that arrives by webhook is 05's; a return I find in a file is routed to 05, not re-implemented. |
| Merchant payout batching, three-leg fee entries | 07 | I match its payouts; I do not build them. |
| Posting primitives, immutability enforcement, balanced-legs constraint, `available`/`pending` derivation | 02 | I call `postEntries`. I never write `ledger_entries` directly and never issue an `UPDATE` against it. |
| Reversals, chargeback lifecycle, disputes, agent tooling | 10 | A recon correction uses M9's reversing-entry shape; the dispute machinery around a chargeback is 10's. |
| Notifications and history indexing off my events | 09 | I emit; 09 delivers. |
| Alarm routing, paging, dashboards, the audit store itself | 13 | I emit the event and write the audit record; 13 owns where it goes and who wakes up. |
| Cold-archiving reconciled months to Parquet | Not a split (deployment) | §4.3 of requirements names it; nothing in v1 depends on it. |

---

## 3. Data model

All tables live in the Postgres ledger database, migrations under `infra/migrations/`, raw SQL.
Nothing here is partitioned — the largest table (`recon_records`) grows at file-record rate, a
few million rows a year, not at ledger rate.

```sql
-- ---------------------------------------------------------------------------
-- 3.1  Settlement files: the unit of idempotence.
-- ---------------------------------------------------------------------------
CREATE TABLE recon_files (
  id                TEXT PRIMARY KEY,              -- rcf_*
  rail              TEXT NOT NULL CHECK (rail IN ('bank_ach', 'card_network')),
  business_date     DATE NOT NULL,                 -- the date the FILE covers, not arrival
  s3_key            TEXT NOT NULL,
  content_sha256    CHAR(64) NOT NULL,
  byte_size         BIGINT  NOT NULL CHECK (byte_size > 0),
  record_count      INTEGER,                       -- NULL until parsed
  declared_count    INTEGER,                       -- from the file's own trailer, if present
  declared_total_cents BIGINT,                     -- from the file's own trailer, if present
  state             TEXT NOT NULL DEFAULT 'discovered'
                      CHECK (state IN ('discovered','parsing','matching','completed','rejected')),
  reject_reason     TEXT,
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at      TIMESTAMPTZ,
  CONSTRAINT recon_files_rejected_has_reason
    CHECK (state <> 'rejected' OR reject_reason IS NOT NULL),
  CONSTRAINT recon_files_completed_has_ts
    CHECK ((state = 'completed') = (completed_at IS NOT NULL))
);

-- THE idempotence anchor. Same bytes = same file, forever, regardless of S3 key or
-- how many times a rail redelivers it.
CREATE UNIQUE INDEX recon_files_content_uq ON recon_files (content_sha256);
CREATE INDEX recon_files_rail_date_idx     ON recon_files (rail, business_date DESC);
CREATE INDEX recon_files_open_idx          ON recon_files (state) WHERE state <> 'completed';

-- ---------------------------------------------------------------------------
-- 3.2  Run attempts. Many attempts, one effect. This table is the evidence.
-- ---------------------------------------------------------------------------
CREATE TABLE recon_file_runs (
  id                TEXT PRIMARY KEY,              -- rcr_*
  file_id           TEXT NOT NULL REFERENCES recon_files(id),
  attempt_no        INTEGER NOT NULL CHECK (attempt_no >= 1),
  trigger           TEXT NOT NULL CHECK (trigger IN ('schedule','manual','resume')),
  actor_id          TEXT,                          -- Principal id when trigger = 'manual'
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at       TIMESTAMPTZ,
  outcome           TEXT CHECK (outcome IN ('completed','no_op','failed')),
  records_parsed    INTEGER NOT NULL DEFAULT 0,
  records_matched   INTEGER NOT NULL DEFAULT 0,
  breaks_opened     INTEGER NOT NULL DEFAULT 0,
  postings_made     INTEGER NOT NULL DEFAULT 0,    -- MUST be 0 on every attempt after the first
  error_detail      TEXT
);
CREATE UNIQUE INDEX recon_file_runs_attempt_uq ON recon_file_runs (file_id, attempt_no);
-- One run at a time per file. A concurrent second trigger loses this insert and 409s.
CREATE UNIQUE INDEX recon_file_runs_active_uq  ON recon_file_runs (file_id)
  WHERE finished_at IS NULL;

-- ---------------------------------------------------------------------------
-- 3.3  Normalized records. Dedupe is GLOBAL per rail, not per file, so an
--      amended or redelivered file re-posts nothing.
-- ---------------------------------------------------------------------------
CREATE TABLE recon_records (
  id                TEXT PRIMARY KEY,              -- rrd_*
  rail              TEXT NOT NULL,
  first_file_id     TEXT NOT NULL REFERENCES recon_files(id),
  record_sha256     CHAR(64) NOT NULL,             -- hash of the normalized record, not the raw line
  seq_in_file       INTEGER NOT NULL,
  rail_reference    TEXT,                          -- ACH trace number / acquirer reference number
  batch_reference   TEXT,                          -- rail's batch id, for 1:N netted settlements
  direction         TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  gross_amount_cents BIGINT NOT NULL CHECK (gross_amount_cents > 0),
  fee_cents         BIGINT NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  net_amount_cents  BIGINT NOT NULL CHECK (net_amount_cents > 0),
  currency          CHAR(3) NOT NULL CHECK (currency = 'USD'),
  effective_date    DATE NOT NULL,
  record_type       TEXT NOT NULL
                      CHECK (record_type IN ('settlement','return','chargeback','fee','adjustment')),
  return_code       TEXT,                          -- NACHA R-code, when record_type = 'return'
  counterparty_ref  TEXT,                          -- funding-source token ref. NEVER a PAN.
  raw               JSONB NOT NULL,                -- normalized fields only; see §6.1
  match_state       TEXT NOT NULL DEFAULT 'unmatched'
                      CHECK (match_state IN ('unmatched','matched','broken','superseded')),
  matched_pass      TEXT,                          -- P1 | P2 | P4 | P5
  ingested_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recon_records_net_lte_gross CHECK (net_amount_cents + fee_cents = gross_amount_cents),
  CONSTRAINT recon_records_return_has_code
    CHECK (record_type <> 'return' OR return_code IS NOT NULL),
  CONSTRAINT recon_records_matched_has_pass
    CHECK ((match_state = 'matched') = (matched_pass IS NOT NULL))
);
CREATE UNIQUE INDEX recon_records_dedupe_uq ON recon_records (rail, record_sha256);
CREATE INDEX recon_records_ref_idx          ON recon_records (rail, rail_reference)
  WHERE rail_reference IS NOT NULL;
CREATE INDEX recon_records_batch_idx        ON recon_records (rail, batch_reference)
  WHERE batch_reference IS NOT NULL;
CREATE INDEX recon_records_open_idx         ON recon_records (rail, effective_date)
  WHERE match_state = 'unmatched';
-- Supports pass P5's composite candidate lookup.
CREATE INDEX recon_records_composite_idx    ON recon_records
  (rail, direction, gross_amount_cents, effective_date) WHERE match_state = 'unmatched';

-- ---------------------------------------------------------------------------
-- 3.4  Expectations: the ledger↔rail cross-reference. Written by 05 and 07 in
--      the SAME transaction that posts the pending_settlement entries, via
--      recordExpectation() (§4). Without it, every match degrades to pass P4.
-- ---------------------------------------------------------------------------
CREATE TABLE settlement_expectations (
  id                TEXT PRIMARY KEY,              -- exp_*
  ref_id            TEXT NOT NULL,                 -- the ledger ref_id whose legs are pending
  clearing_account_id TEXT NOT NULL,               -- funding_clearing or payout_clearing acc_*
  rail              TEXT NOT NULL CHECK (rail IN ('bank_ach','card_network')),
  rail_reference    TEXT,                          -- NULL only while the rail call is in flight
  batch_reference   TEXT,
  direction         TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  amount_cents      BIGINT NOT NULL CHECK (amount_cents > 0),
  currency          CHAR(3) NOT NULL CHECK (currency = 'USD'),
  counterparty_ref  TEXT,
  initiated_at      TIMESTAMPTZ NOT NULL,
  expected_by       TIMESTAMPTZ NOT NULL,          -- initiated_at + rail SLA; drives stale_pending
  state             TEXT NOT NULL DEFAULT 'open'
                      CHECK (state IN ('open','settled','returned','written_off')),
  closed_at         TIMESTAMPTZ,
  closed_by_record_id TEXT REFERENCES recon_records(id),
  CONSTRAINT settlement_expectations_closed_ts CHECK ((state = 'open') = (closed_at IS NULL))
);
-- One expectation per ledger ref_id. Re-running the saga step cannot create a second.
CREATE UNIQUE INDEX settlement_expectations_ref_uq ON settlement_expectations (ref_id);
CREATE UNIQUE INDEX settlement_expectations_rail_ref_uq
  ON settlement_expectations (rail, rail_reference) WHERE rail_reference IS NOT NULL;
CREATE INDEX settlement_expectations_open_idx
  ON settlement_expectations (rail, expected_by) WHERE state = 'open';
CREATE INDEX settlement_expectations_composite_idx
  ON settlement_expectations (rail, direction, amount_cents, initiated_at) WHERE state = 'open';
CREATE INDEX settlement_expectations_batch_idx
  ON settlement_expectations (rail, batch_reference) WHERE batch_reference IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3.5  Breaks: anything that did not match.
-- ---------------------------------------------------------------------------
CREATE TABLE recon_breaks (
  id                TEXT PRIMARY KEY,              -- brk_*
  classification    TEXT NOT NULL CHECK (classification IN (
                      'unmatched_in_file',
                      'unmatched_in_ledger',
                      'amount_mismatch',
                      'duplicate_in_file',
                      'stale_pending')),
  rail              TEXT NOT NULL,
  business_date     DATE NOT NULL,                 -- ages against this, never arrival date
  detected_by_run_id TEXT NOT NULL REFERENCES recon_file_runs(id),
  record_id         TEXT REFERENCES recon_records(id),
  expectation_id    TEXT REFERENCES settlement_expectations(id),
  amount_cents      BIGINT NOT NULL CHECK (amount_cents > 0),
  delta_cents       BIGINT,                        -- amount_mismatch only: record − expectation
  suspense_ref_id   TEXT,                          -- ledger ref_id of the suspense posting, if any
  severity          TEXT NOT NULL DEFAULT 'normal' CHECK (severity IN ('normal','high')),
  state             TEXT NOT NULL DEFAULT 'open'
                      CHECK (state IN ('open','assigned','pending_approval','resolved','auto_resolved')),
  assignee_id       TEXT,
  version           INTEGER NOT NULL DEFAULT 1,    -- optimistic lock for the two-operator race
  opened_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at       TIMESTAMPTZ,
  CONSTRAINT recon_breaks_has_a_side CHECK (record_id IS NOT NULL OR expectation_id IS NOT NULL),
  CONSTRAINT recon_breaks_mismatch_has_delta
    CHECK ((classification = 'amount_mismatch') = (delta_cents IS NOT NULL)),
  CONSTRAINT recon_breaks_resolved_ts
    CHECK ((state IN ('resolved','auto_resolved')) = (resolved_at IS NOT NULL))
);
-- One open break per (record, classification) and per (expectation, classification).
-- This is what makes re-running the same file open zero additional breaks.
CREATE UNIQUE INDEX recon_breaks_record_uq
  ON recon_breaks (record_id, classification) WHERE record_id IS NOT NULL;
CREATE UNIQUE INDEX recon_breaks_expectation_uq
  ON recon_breaks (expectation_id, classification) WHERE expectation_id IS NOT NULL;
CREATE INDEX recon_breaks_queue_idx ON recon_breaks (state, severity, business_date)
  WHERE state IN ('open','assigned','pending_approval');
CREATE INDEX recon_breaks_assignee_idx ON recon_breaks (assignee_id)
  WHERE state IN ('assigned','pending_approval');

-- ---------------------------------------------------------------------------
-- 3.6  Resolutions: the audit record. Append-only, same posture as the ledger.
-- ---------------------------------------------------------------------------
CREATE TABLE recon_resolutions (
  id                TEXT PRIMARY KEY,              -- rrs_*
  break_id          TEXT NOT NULL REFERENCES recon_breaks(id),
  action            TEXT NOT NULL CHECK (action IN (
                      'match_to_expectation',      -- operator names the ref this record belongs to
                      'reclassify_to_account',     -- move out of suspense to a named account
                      'write_off',                 -- accept the loss/gain; suspense → fee_revenue
                      'route_to_returns',          -- hand a return record to 05
                      'dismiss_duplicate',
                      'no_action_required')),
  actor_id          TEXT NOT NULL,                 -- Principal.id of the proposer
  approver_id       TEXT,                          -- second operator, when four-eyes applies
  target_account_id TEXT,                          -- for reclassify_to_account
  target_ref_id     TEXT,                          -- for match_to_expectation
  amount_cents      BIGINT CHECK (amount_cents IS NULL OR amount_cents > 0),
  posting_ref_id    TEXT,                          -- ledger ref_id this resolution posted, if any
  before_state      JSONB NOT NULL,                -- break row as it was
  after_state       JSONB NOT NULL,                -- break row as it became
  note              TEXT NOT NULL CHECK (length(note) BETWEEN 1 AND 2000),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recon_resolutions_distinct_eyes
    CHECK (approver_id IS NULL OR approver_id <> actor_id)
);
-- A break resolves exactly once. The second operator's INSERT loses here.
CREATE UNIQUE INDEX recon_resolutions_break_uq ON recon_resolutions (break_id);
CREATE INDEX recon_resolutions_actor_idx ON recon_resolutions (actor_id, created_at DESC);

CREATE RULE recon_resolutions_no_update AS ON UPDATE TO recon_resolutions DO INSTEAD NOTHING;
CREATE RULE recon_resolutions_no_delete AS ON DELETE TO recon_resolutions DO INSTEAD NOTHING;

-- ---------------------------------------------------------------------------
-- 3.7  Postings guard: every ledger posting this split makes, keyed on a
--      deterministic ref derived from content hashes. Inserted BEFORE the
--      postEntries call, in the same transaction. A replay hits the unique
--      violation and the whole transaction aborts having posted nothing.
-- ---------------------------------------------------------------------------
CREATE TABLE recon_postings (
  ref_id            TEXT PRIMARY KEY,              -- rcn_<24 hex>  (deterministic, see §6.4)
  kind              TEXT NOT NULL CHECK (kind IN ('settle','suspense','resolution')),
  file_id           TEXT REFERENCES recon_files(id),
  record_id         TEXT REFERENCES recon_records(id),
  expectation_id    TEXT REFERENCES settlement_expectations(id),
  break_id          TEXT REFERENCES recon_breaks(id),
  amount_cents      BIGINT NOT NULL CHECK (amount_cents > 0),
  posted_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX recon_postings_record_idx ON recon_postings (record_id);

-- ---------------------------------------------------------------------------
-- 3.8  Drift check: checkpoints make the resum incremental over ~14.6B rows.
-- ---------------------------------------------------------------------------
CREATE TABLE recon_drift_checkpoints (
  account_id            TEXT PRIMARY KEY,
  checked_through       TIMESTAMPTZ NOT NULL,      -- high-water mark on ledger_entries.created_at
  settled_sum_cents     BIGINT NOT NULL,
  pending_sum_cents     BIGINT NOT NULL,
  last_full_resum_at    TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE recon_drift_runs (
  id                TEXT PRIMARY KEY,              -- drf_*
  mode              TEXT NOT NULL CHECK (mode IN ('incremental','full')),
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at       TIMESTAMPTZ,
  accounts_checked  BIGINT NOT NULL DEFAULT 0,
  entries_scanned   BIGINT NOT NULL DEFAULT 0,
  drift_count       INTEGER NOT NULL DEFAULT 0,
  outcome           TEXT CHECK (outcome IN ('clean','drift_detected','failed')),
  error_detail      TEXT
);

CREATE TABLE recon_drift_findings (
  id                TEXT PRIMARY KEY,              -- dfn_*
  run_id            TEXT NOT NULL REFERENCES recon_drift_runs(id),
  account_id        TEXT NOT NULL,
  cached_balance_cents  BIGINT NOT NULL,
  resummed_balance_cents BIGINT NOT NULL,
  cached_pending_cents   BIGINT NOT NULL,
  resummed_pending_cents BIGINT NOT NULL,
  snapshot_through  TIMESTAMPTZ NOT NULL,
  found_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT recon_drift_findings_actually_drifted CHECK (
    cached_balance_cents <> resummed_balance_cents
    OR cached_pending_cents <> resummed_pending_cents)
);
CREATE UNIQUE INDEX recon_drift_findings_run_account_uq
  ON recon_drift_findings (run_id, account_id);
```

**Why `recon_drift_findings` carries a `CHECK` that the numbers actually differ:** a zero-delta
"finding" is a bug in the checker, and a checker whose own output can lie is not a checker. The
constraint makes that failure loud at insert time instead of silently inflating `drift_count`.

---

## 4. Public interface

Package `@app/reconciliation` (logic), service `services/reconciliation` (the Fastify edge plus
the two cron entry points). Money is `Money` from `@app/core`; nothing here defines a second
representation.

```ts
// ---------------------------------------------------------------------------
// 4.1  Written by 05 and 07. The only inbound call this split exposes.
// ---------------------------------------------------------------------------

/**
 * Records that a ledger ref_id has legs in pending_settlement awaiting a named rail.
 * MUST be called inside the same withTransaction() that calls postEntries() for
 * those legs. Unique on refId — a retried saga step cannot create a second row.
 */
export function recordExpectation(
  tx: Tx,
  e: {
    refId: string;
    clearingAccountId: string;      // funding_clearing | payout_clearing
    rail: Rail;                     // 'bank_ach' | 'card_network'
    direction: 'inbound' | 'outbound';
    amountCents: Money;
    counterpartyRef?: string;       // funding-source token reference. Never a PAN.
    batchReference?: string;        // set by 07 for netted payout batches
    expectedBy: Date;               // initiated_at + the rail's SLA
  },
): Promise<{ expectationId: string }>;

/**
 * Attaches the rail's own reference once the rail call returns it. Separate from
 * recordExpectation because the reference does not exist until after the external
 * call, which is outside the ledger transaction. Idempotent: same value is a no-op,
 * a different value throws RailReferenceConflict.
 */
export function attachRailReference(
  tx: Tx,
  args: { refId: string; railReference: string },
): Promise<void>;

// ---------------------------------------------------------------------------
// 4.2  Ingest — the nightly job and its manual re-run.
// ---------------------------------------------------------------------------

export interface IngestResult {
  fileId: string;
  runId: string;
  outcome: 'completed' | 'no_op' | 'failed';
  recordsParsed: number;
  recordsMatched: number;
  breaksOpened: number;
  postingsMade: number;             // 0 on every attempt after the first. This is the contract.
}

/** Discover, hash, register, parse, match, post, classify. Safe to call twice. */
export function ingestSettlementFile(
  args: {
    rail: Rail;
    s3Bucket: string;
    s3Key: string;
    trigger: 'schedule' | 'manual' | 'resume';
    actor?: Principal;
  },
): Promise<IngestResult>;

/** Nightly entry point: lists the day's expected files per rail and ingests each. */
export function runNightlyIngest(
  args: { businessDate: string; rails?: Rail[] },
): Promise<{ results: IngestResult[]; missing: Array<{ rail: Rail; expectedBy: Date }> }>;

/** Sweeps open expectations past expected_by and opens stale_pending breaks. */
export function sweepStalePending(
  args: { asOf: Date },
): Promise<{ breaksOpened: number }>;

// ---------------------------------------------------------------------------
// 4.3  Parsing — implemented against 04's formats. See §11 Q1.
// ---------------------------------------------------------------------------

export interface NormalizedRecord {
  seqInFile: number;
  railReference?: string;
  batchReference?: string;
  direction: 'inbound' | 'outbound';
  grossAmountCents: Money;
  feeCents: Money;
  netAmountCents: Money;            // invariant: net + fee === gross
  currency: 'USD';
  effectiveDate: string;            // YYYY-MM-DD
  recordType: 'settlement' | 'return' | 'chargeback' | 'fee' | 'adjustment';
  returnCode?: string;              // NACHA R-code
  counterpartyRef?: string;
  raw: Record<string, string | number>;
}

export interface SettlementFileParser {
  readonly rail: Rail;
  /** Throws FileUnparsable / FileTruncated. Never returns partial output. */
  parse(bytes: Buffer): Promise<{
    businessDate: string;
    declaredCount?: number;
    declaredTotalCents?: Money;
    records: NormalizedRecord[];
  }>;
}

// ---------------------------------------------------------------------------
// 4.4  Matching and breaks.
// ---------------------------------------------------------------------------

export type MatchPass = 'P1' | 'P2' | 'P4' | 'P5';

export type BreakClassification =
  | 'unmatched_in_file'
  | 'unmatched_in_ledger'
  | 'amount_mismatch'
  | 'duplicate_in_file'
  | 'stale_pending';

export interface MatchOutcome {
  matched: Array<{ recordIds: string[]; expectationIds: string[]; pass: MatchPass }>;
  breaks: Array<{
    classification: BreakClassification;
    recordId?: string;
    expectationId?: string;
    amountCents: Money;
    deltaCents?: Money;
  }>;
}

/** Pure. Given the parsed records and the open expectations, decide. No I/O, no clock. */
export function matchRecords(
  records: NormalizedRecord[],
  expectations: OpenExpectation[],
  opts: { compositeWindowDays: number },
): MatchOutcome;

// ---------------------------------------------------------------------------
// 4.5  Finance-ops queue.
// ---------------------------------------------------------------------------

export function listBreaks(q: {
  state?: BreakState[]; classification?: BreakClassification[]; rail?: Rail;
  businessDateFrom?: string; businessDateTo?: string; assigneeId?: string;
  minAgeDays?: number; limit?: number; cursor?: string;
}): Promise<{ items: BreakSummary[]; nextCursor?: string }>;

export function getBreak(id: string): Promise<BreakDetail>;   // includes candidate matches

export function assignBreak(
  args: { breakId: string; assigneeId: string; actor: Principal; expectedVersion: number },
): Promise<BreakSummary>;

export function resolveBreak(
  args: {
    breakId: string;
    action: ResolutionAction;
    actor: Principal;
    expectedVersion: number;
    targetAccountId?: string;
    targetRefId?: string;
    amountCents?: Money;
    note: string;
  },
): Promise<{ breakId: string; state: 'resolved' | 'pending_approval'; postingRefId?: string }>;

export function approveResolution(
  args: { breakId: string; approver: Principal; expectedVersion: number; note: string },
): Promise<{ breakId: string; state: 'resolved'; postingRefId?: string }>;

// ---------------------------------------------------------------------------
// 4.6  Drift check.
// ---------------------------------------------------------------------------

export function runDriftCheck(
  args: { mode: 'incremental' | 'full'; settlingLagMs?: number; chunkSize?: number },
): Promise<{
  runId: string;
  outcome: 'clean' | 'drift_detected' | 'failed';
  accountsChecked: number;
  driftCount: number;
  findings: DriftFinding[];
}>;
```

**Errors.** `FileUnparsable`, `FileTruncated`, `FileAlreadyIngested` (carries the prior
`IngestResult` — not an error at the HTTP edge, see §5), `RailReferenceConflict`,
`BreakVersionConflict`, `BreakAlreadyResolved`, `ResolutionActionInvalidForClass`,
`ApprovalRequired`, `ApproverMustDiffer`. All extend `@app/core`'s `AppError` with a stable
`code`.

---

## 5. HTTP surface

Mounted at `/v1/ops/reconciliation`. Every route requires a `Principal` carrying the
`finance_ops` role; `resolve` and `approve` additionally require `finance_ops.write`. This is a
back-office surface — no consumer client ever calls it, and it is not exposed on the public
API listener.

The two `POST` routes that can move money (`/runs`, `/breaks/:id/resolve`) go through 01's
`idempotent()` middleware and require an `Idempotency-Key` header, same protocol as every other
money-moving POST (M3). `assign` and `approve` do not move money and use optimistic versioning
instead.

| Method & path | Purpose |
|---|---|
| `GET /v1/ops/reconciliation/breaks` | The queue. Filter, age, paginate. |
| `GET /v1/ops/reconciliation/breaks/:id` | Break detail with candidate matches and the raw record. |
| `POST /v1/ops/reconciliation/breaks/:id/assign` | Take or hand off a break. |
| `POST /v1/ops/reconciliation/breaks/:id/resolve` | Apply a resolution action. May post to the ledger. |
| `POST /v1/ops/reconciliation/breaks/:id/approve` | Second pair of eyes on a high-value resolution. |
| `GET /v1/ops/reconciliation/runs` | Ingest history, newest first. |
| `GET /v1/ops/reconciliation/runs/:id` | One run's counters, including `postingsMade`. |
| `POST /v1/ops/reconciliation/runs` | Trigger an ingest for a named S3 object. The re-run path. |
| `GET /v1/ops/reconciliation/drift/latest` | Most recent drift run and its findings. |

### `GET /breaks`

Query: `state`, `classification`, `rail`, `businessDateFrom`, `businessDateTo`, `assigneeId`,
`minAgeDays`, `limit` (default 50, max 200), `cursor`.

```json
{ "items": [ {
    "breakId": "brk_7a2f19", "classification": "unmatched_in_file", "rail": "bank_ach",
    "businessDate": "2026-07-24", "amountCents": 250000, "deltaCents": null,
    "state": "open", "severity": "high", "assigneeId": null, "version": 1,
    "ageDays": 3, "suspenseRefId": "rcn_9f31c0a4b7e2d5601a8c34f7",
    "openedAt": "2026-07-25T02:19:44Z" } ],
  "nextCursor": "eyJvIjoiMjAyNi0wNy0yNSJ9" }
```

`ageDays` is computed from `business_date`, never from `opened_at`. A file that arrived two days
late produces breaks that are already two days old, because the money has been unexplained for
two days. Aging from discovery would hide exactly the situation the queue exists to surface.

### `GET /breaks/:id`

Adds `record` (the normalized record plus `raw`), `expectation` (if any), and `candidates` — the
expectations pass P5 considered and rejected, with the reason (`amount`, `date_window`,
`ambiguous`, `direction`). Candidates are what turn a five-minute investigation into a
thirty-second one; without them the operator re-derives the matcher by hand.

### `POST /breaks/:id/assign`

```json
{ "assigneeId": "prn_op_karim", "expectedVersion": 1 }
```
→ `200` with the updated summary and `version: 2`.

### `POST /breaks/:id/resolve`

Header: `Idempotency-Key: <uuid>`.

```json
{ "action": "reclassify_to_account", "expectedVersion": 2,
  "targetAccountId": "acc_wal_8f2k4x", "amountCents": 250000,
  "note": "Wire from ACME payroll, confirmed by treasury ticket FIN-4412." }
```

```json
{ "breakId": "brk_7a2f19", "state": "resolved",
  "postingRefId": "rcn_1c4d90ab77e3f2205b6e18d9",
  "resolutionId": "rrs_3b81f0", "version": 3 }
```

If the resolution would post more than `RECON_FOUR_EYES_THRESHOLD_CENTS` into a `user_wallet` or
`merchant_payout`, the response is `202` with `state: "pending_approval"` and no
`postingRefId`; nothing is posted until `/approve` succeeds.

Which actions are legal depends on the classification — see §6.3. An illegal pairing is `422`,
not a silent no-op.

### `POST /breaks/:id/approve`

```json
{ "expectedVersion": 3, "note": "Treasury ticket verified." }
```
→ `200`. The approver must differ from the proposer (DB-enforced, §3.6).

### `POST /runs`

Header: `Idempotency-Key: <uuid>`.

```json
{ "rail": "bank_ach", "s3Bucket": "wallet-settlement-files",
  "s3Key": "bank_ach/2026-07-24/NACHA_20260724.txt" }
```

```json
{ "fileId": "rcf_44a1e8", "runId": "rcr_9002", "outcome": "no_op",
  "recordsParsed": 1842, "recordsMatched": 0, "breaksOpened": 0, "postingsMade": 0,
  "priorRunId": "rcr_8871", "priorCompletedAt": "2026-07-25T02:19:51Z" }
```

Re-submitting bytes already ingested returns **`200` with `outcome: "no_op"` and
`postingsMade: 0`** — not `409`. A re-run is a supported operation, not an error; an operator
who is unsure whether last night's job finished should be able to press the button and find out
without risking a second guess at real money.

### Error codes

| Code | HTTP | When |
|---|---|---|
| `idempotency_key_required` | 400 | Missing header on `/runs` or `/resolve` (01's middleware). |
| `idempotency_key_reused_with_different_body` | 422 | M3. |
| `request_still_processing` | 409 | M3 — a concurrent retry of the same key. |
| `validation_failed` | 400 | Malformed query or body; details per field. |
| `unauthenticated` | 401 | No or invalid `Principal`. |
| `forbidden_role` | 403 | Principal lacks `finance_ops` (or `finance_ops.write`). |
| `break_not_found` | 404 | Unknown `brk_*`. |
| `run_not_found` | 404 | Unknown `rcr_*`. |
| `settlement_file_not_found` | 404 | S3 object missing at bucket/key. |
| `settlement_file_unparsable` | 422 | Parser rejected the bytes; file marked `rejected`. |
| `settlement_file_truncated` | 422 | Trailer count/total disagrees with the parsed body. |
| `break_version_conflict` | 409 | `expectedVersion` stale — another operator moved first. |
| `break_already_resolved` | 409 | Terminal state; the losing side of the two-operator race. |
| `resolution_action_invalid_for_class` | 422 | e.g. `route_to_returns` on a `duplicate_in_file`. |
| `resolution_target_required` | 422 | `reclassify_to_account` without `targetAccountId`. |
| `approval_required` | 202 | Not an error — high-value resolution parked for four eyes. |
| `approver_must_differ` | 422 | Proposer tried to approve their own resolution. |
| `run_in_progress` | 409 | A run for this file has not finished; `recon_file_runs_active_uq`. |
| `rail_reference_conflict` | 409 | `attachRailReference` with a different value (internal path). |

---

## 6. Mechanisms

### 6.1 Cadence, windowing, and late files

| Rail | Cutoff | File expected by | Normal settlement window | `expected_by` for an expectation |
|---|---|---|---|---|
| `bank_ach` | 21:00 ET | 02:00 ET next day | T+1, up to T+2 | `initiated_at + 2 business days` |
| `card_network` | 23:00 ET | 03:00 ET next day | T+1 net settlement | `initiated_at + 3 calendar days` |

The nightly job runs at **02:15 ET**, after the earlier of the two windows, and again at
**04:15 ET** to pick up the card file and any bank file that slipped. Both invocations call
`runNightlyIngest`; the second is a no-op for anything the first already completed, which is the
whole point of §6.4.

A file's identity is its **content hash**, and its position in time is its **business date**,
taken from the file's own header — never from the arrival timestamp and never from the S3 key.
Everything downstream keys on business date:

- **Late file.** Wednesday's job finds Monday's file. It ingests normally against Monday's
  business date. Expectations from Monday that had already gone stale are matched and their
  `stale_pending` breaks auto-close (§6.3). Breaks the file opens are aged from Monday, so they
  appear in the queue already two days old.
- **Amended file.** Same business date, different bytes. New `recon_files` row, ingests fully.
  Records the amendment did not change hash-match existing `recon_records` rows and are skipped
  by the global unique index; only genuinely new or changed records do any work. This is the
  case that makes record dedupe global rather than per-file — per-file dedupe would re-post the
  entire amended file.
- **Missing file.** No object for a rail past its `expected_by`. Not a break — there is nothing
  to classify. Emits `recon.file.missing` and leaves the day's expectations open. A rail that
  goes dark for a week produces one alarm a day, not thousands of breaks.
- **Out-of-order arrival.** Files are processed in business-date order within a run. A record in
  Tuesday's file can settle an expectation Monday's file left open; the reverse cannot happen,
  because a settled expectation is closed and no longer a candidate.

`sweepStalePending` runs at **06:00 ET**, after both ingest windows, so it never opens a
`stale_pending` break for something a file that morning was about to settle.

### 6.2 The matching algorithm

**The unit on both sides.** On the ledger side, the unit is a `settlement_expectations` row —
one per `ref_id` that has legs in `pending_settlement` against a clearing account. Matching leg
by leg would be wrong: a top-up's two legs are one movement across the boundary, and the rail
reports one movement. On the file side, the unit is a `recon_records` row, except where the rail
splits or nets — handled by passes P1 (N:1) and P4 (1:N).

**Staged, not greedy.** Each pass runs to completion across the whole file before the next pass
begins. A per-record loop that tried P1 then P5 for record 1 before looking at record 2 would let
record 1's fuzzy composite match consume an expectation that record 400's exact reference match
needed, and the algorithm's output would depend on file ordering. It does not.

**Pass order — most specific first:**

| Pass | Key | Cardinality | Amount rule | Result |
|---|---|---|---|---|
| **P0** | `record_sha256` | — | — | Filter: drop already-ingested records; flag within-file repeats as `duplicate_in_file`. Not a match pass. |
| **P1** | `rail_reference` | N records : 1 expectation | `Σ gross = expectation.amount` | Match. Auto-settle. |
| **P2** | `rail_reference` | N : 1 | `Σ gross = expectation.amount` but `Σ net ≠ Σ gross` | Match on gross; the fee is posted separately (§6.3). |
| **P3** | `rail_reference` | 1 : 1 | amounts irreconcilable | **Break** `amount_mismatch`. Not a match; this stage only classifies. |
| **P4** | `batch_reference` | 1 record : N expectations | `record.gross = Σ expectation.amount` | Match. Auto-settle every expectation in the batch. |
| **P5** | composite | 1 : 1 | exact `gross` | Match **only if the candidate set has exactly one member**. |
| **P6** | — | — | — | Sweep: everything still unmatched becomes a break (§6.3). Not a match pass. |

**P1 — exact reference, N:1.** Records are grouped by `rail_reference` before comparison, because
a single movement can arrive as several records: a card capture plus its interchange line, an ACH
entry plus a same-reference adjustment. The group's signed gross sum is compared to the
expectation. This is the pass that should match 95%+ of volume; anything lower means 05 or 07 is
not calling `attachRailReference` and the matcher is limping along on P5.

**P2 — fee-adjusted.** Card rails settle net: we expect a $100.00 top-up, the network moves
$97.10 and keeps $2.90. Matching on **gross** is correct — the movement we initiated was $100.00
and that is what settles into the user's wallet. The $2.90 is a real outflow with no expectation
of its own, and it is posted as unexplained cash (§6.3), not folded silently into the match.
Tolerance is **zero on gross**. There is no fuzz factor anywhere in this algorithm; a match is
exact or it is a break. Integer cents leaves no room for "close enough", and a tolerance band is
how a systematic one-cent leak hides for a year.

**P4 — batch, 1:N.** 07's payout batches settle as one ACH credit covering hundreds of merchant
payouts. The record carries the rail's batch id; the expectations carry the same value via
`recordExpectation({ batchReference })`. The record matches the whole open set for that batch,
and only if the sum is exact. A batch that is short by one payout does not partially match — the
entire batch becomes a single `amount_mismatch` break carrying the delta, because a partial
allocation would be the algorithm guessing which merchant did not get paid.

**P5 — composite, last resort.** Key: `(rail, direction, gross_amount_cents, counterparty_ref,
effective_date within ± compositeWindowDays)`, default window 3 days. Matches only when exactly
one open expectation qualifies. Two candidates at the same amount is the classic double-payment
ambiguity, and the algorithm refuses it — both go to P6 and a human decides. This is the pass
that exists because the outside world sometimes drops our reference.

```
function matchRecords(records, expectations, { compositeWindowDays }):
  # P0 — dedupe
  seen = {}
  for r in records:
    if seen.has(r.record_sha256): emit break duplicate_in_file(r); continue
    seen.add(r.record_sha256)
  live = records where not already present in recon_records (rail, record_sha256)

  openExp = expectations where state = 'open'

  # P1 / P2 / P3 — grouped by rail reference
  for (ref, group) in groupBy(live where rail_reference != null, 'rail_reference'):
    exp = openExp.find(rail_reference == ref)
    if exp == null: continue                       # falls through to P4/P5/P6
    gross = sum(group.gross_amount_cents)
    if gross == exp.amount_cents:
      pass = (sum(group.net_amount_cents) == gross) ? 'P1' : 'P2'
      emit match(group, [exp], pass); claim(group); claim(exp)
    else:
      emit break amount_mismatch(group, exp, delta = gross - exp.amount_cents)
      claim(group); claim(exp)                     # claimed so later passes cannot re-use them

  # P4 — batch
  for r in unclaimed(live) where batch_reference != null:
    set = openExp.unclaimed(batch_reference == r.batch_reference)
    if set.isEmpty(): continue
    if sum(set.amount_cents) == r.gross_amount_cents:
      emit match([r], set, 'P4'); claim(r); claim(set)
    else:
      emit break amount_mismatch([r], set, delta = r.gross - sum(set.amount_cents))
      claim(r); claim(set)

  # P5 — composite, unambiguous only
  for r in unclaimed(live):
    cands = openExp.unclaimed(
      direction == r.direction
      and amount_cents == r.gross_amount_cents
      and counterparty_ref == r.counterparty_ref
      and abs(days(initiated_at, r.effective_date)) <= compositeWindowDays)
    if cands.length == 1: emit match([r], cands, 'P5'); claim(r); claim(cands[0])
    # 0 or >1 candidates: leave unclaimed for P6

  # P6 — sweep
  for r in unclaimed(live):    emit break unmatched_in_file(r)
  for e in unclaimed(openExp) where e.expected_by <= runAsOf:
                               emit break unmatched_in_ledger(e)
  # expectations still inside their window stay open. They are not late yet.
```

`matchRecords` is **pure** — no I/O, no clock, no database. It takes the parsed records and the
open expectations and returns a decision. Every matching test is therefore a fast unit test with
hand-built fixtures, and the integration tests only have to prove that the decision is applied
correctly.

### 6.3 Break classification and remediation

A break is any record or expectation the matcher did not pair. Five classes, five different
things to do about them:

| Class | Means | Posts to `suspense`? | Auto-resolvable? | Remediation |
|---|---|---|---|---|
| `unmatched_in_file` | Money moved that we have no entry for. | **Yes** | No | Human identifies the movement and reclassifies out of suspense. |
| `unmatched_in_ledger` | We expected a settlement past the rail's window and it never came. | No | Yes — auto-closes if a later file matches it. | Chase the rail; if truly lost, 05 compensates the saga. |
| `amount_mismatch` | Same reference, different amount. | **Yes, the delta only** | Partially | Settle the agreed part, park the delta, human explains the delta. |
| `duplicate_in_file` | Same normalized record twice in one file. | No | **Yes** | Drop the repeat; record it. Only surfaces to a human if the rate is anomalous. |
| `stale_pending` | An expectation older than the rail's window with no record at all. | No | Yes — auto-closes on a late file. | Same as `unmatched_in_ledger`; the difference is that no file has been seen at all. |

**The `suspense` rule, stated once: a break posts to `suspense` if and only if real money moved
that the ledger has not accounted for.** Two classes qualify. `unmatched_in_file` means cash
changed hands at the rail with no entry on our side. `amount_mismatch` means cash changed hands
for an amount the ledger did not predict, and the unpredicted part is the delta. The other three
classes describe the *absence* of a movement or an artifact of the file format — there is no
unaccounted cash, so there is nothing to post, and the break sits in the queue only.

Posting the absent ones to suspense would be actively wrong: it would assert a cash position the
bank does not agree with, and the drift check would then be reconciling against a lie.

**Suspense posting shapes.** All legs `state: 'settled'` — suspense is not awaiting anything from
a rail, it is awaiting a human.

```
unmatched_in_file, inbound  (unexplained money arrived):
  debit  funding_clearing  X      credit suspense         X
unmatched_in_file, outbound (unexplained money left):
  credit payout_clearing   X      debit  suspense         X
amount_mismatch, delta > 0  (rail moved more than expected):
  settle the expectation for its own amount (§6.5), then post delta as unmatched_in_file
amount_mismatch, delta < 0  (rail moved less than expected):
  settle the expectation for its own amount, then post |delta| as an outbound unexplained
P2 fee leg (network kept a fee we did not book):
  credit funding_clearing  F      debit  suspense         F
```

`amount_mismatch` is deliberately not a special case at posting time: **settle the known part,
suspense the delta.** One rule, composed from two primitives already needed.

**Network fees land in `suspense`, on purpose.** The chart of accounts is fixed at six kinds and
none of them is an expense account — `fee_revenue` is where fees *we charge merchants* land, not
where fees *we pay networks* go. Rather than invent a seventh kind, interchange arrives as an
unexplained outflow, parks in suspense, and finance-ops sweeps it with a `write_off` resolution
against `fee_revenue`. **This is a deliberate simplification.** Upgrade trigger: when the daily
count of fee-class suspense postings exceeds what one operator can sweep in a sitting, or when
finance needs network cost broken out for reporting, add a `network_expense` account kind in a
02 migration and route `record_type = 'fee'` straight to it. That is a one-line change to the
posting table above, which is why deferring it is safe.

**Which resolution actions are legal for which class:**

| Class | Legal actions |
|---|---|
| `unmatched_in_file` | `match_to_expectation`, `reclassify_to_account`, `write_off`, `route_to_returns` |
| `unmatched_in_ledger` | `no_action_required`, `write_off` |
| `amount_mismatch` | `reclassify_to_account`, `write_off`, `no_action_required` |
| `duplicate_in_file` | `dismiss_duplicate` |
| `stale_pending` | `no_action_required`, `write_off` |

Anything else is `resolution_action_invalid_for_class` (422). `match_to_expectation` is the
operator doing by hand what P5 refused to do by guess: naming the `ref_id` this record belongs
to. It settles the expectation and reverses the suspense posting in one transaction.

**Auto-resolutions, and their limit.** Three things resolve without a human: a
`duplicate_in_file` (dropped, counted); an `unmatched_in_ledger` or `stale_pending` that a later
file matches (closed, with the matching record recorded on the break); and a return record whose
`ref_id` 05 has already reversed via its webhook (closed, no posting, no break — the webhook beat
the file, which is the normal case and must not generate noise). **Nothing that would move money
into or out of a `user_wallet` is ever auto-resolved.** A return the file reports and 05 has
*not* processed becomes an `unmatched_in_file` break with `route_to_returns` as its resolution —
recon hands it to 05's return handler rather than re-implementing clawback semantics, negative
balance handling, and the dispute path that a spent-and-returned top-up requires.

### 6.4 Idempotence

The requirement is not "the job usually does not double-post." It is that re-running the same
day's file twice is a **no-op with no additional postings**, structurally, so that a retry after
an ambiguous failure is never a judgement call. Four layers, each a database constraint rather
than a check-then-act:

1. **File identity is content.** `recon_files.content_sha256` is `UNIQUE`. Ingest hashes the S3
   bytes *before* anything else. If the row exists in state `completed`, ingest opens a new
   `recon_file_runs` attempt, records `outcome = 'no_op'`, `postings_made = 0`, and returns the
   prior result. The S3 key, the file name, and the arrival time are all irrelevant — a rail that
   redelivers the same bytes under a new key does not get a second bite.

2. **Record identity is content, globally per rail.** `recon_records (rail, record_sha256)` is
   `UNIQUE`. The hash is over the *normalized* record, not the raw line, so cosmetic reformatting
   between an original and an amended file does not defeat it. Insert is
   `ON CONFLICT DO NOTHING RETURNING id`; a record that returns no row is one already ingested,
   and it does no work. This is the layer that makes an amended file cheap and safe.

3. **Postings are deterministic and guarded.** Every ledger `ref_id` this split creates is
   derived, never generated:

   ```
   refId = 'rcn_' + sha256(kind || ':' || subjectHash).slice(0, 24)
     kind = 'settle'     → subjectHash = expectation.ref_id
     kind = 'suspense'   → subjectHash = record.record_sha256 || ':' || purpose  // 'unmatched' | 'fee' | 'delta'
     kind = 'resolution' → subjectHash = break.id || ':' || resolution.action
   ```

   Inside `withTransaction`, the `INSERT INTO recon_postings (ref_id, …)` happens **before**
   `postEntries`. A replay hits the primary-key violation, the transaction aborts, and nothing is
   posted. This is the same insert-first discipline as M3's idempotency protocol, and for the
   same reason: writing the guard after the work is the bug the guard exists to prevent.

4. **One run at a time per file.** `recon_file_runs_active_uq` is a partial unique index on
   `file_id WHERE finished_at IS NULL`. A concurrent second trigger loses that insert and gets
   `409 run_in_progress` rather than racing the first through the matcher.

**Crash mid-file.** The file sits in state `parsing` or `matching` with an unfinished run. The
next invocation finds it, marks the abandoned run `failed`, and starts a `resume` attempt.
Resume re-drives every record; layers 2 and 3 make each one a no-op if it already landed. There
is no partial-progress bookmark to keep correct, because there is nothing that needs one — the
convergence is in the constraints, not in a cursor. A resumed run's `postings_made` counts only
what the resume itself posted, so the sum across attempts equals the number of distinct postings.

**What "no additional postings" means precisely.** Attempt 1 posts P; attempt 2 posts 0; the
ledger contains exactly P postings; `getBalance` for every touched account returns the same
values after attempt 2 as after attempt 1. That is the assertion, and §9 makes it the headline
test.

### 6.5 The settlement posting

Settling a match moves an amount from `pending_settlement` to `settled`. `ledger_entries` are
immutable — no `UPDATE`, no `DELETE`, DB-enforced (manifest §6.2) — so this is **not** a state
column being flipped. It is a new balanced posting through 02's `postEntries` that reverses the
pending pair and re-posts it settled, using the `state` field on each leg:

```ts
await withTransaction(async (tx) => {
  await insertReconPosting(tx, { refId, kind: 'settle', expectationId, amountCents });
  await postEntries(tx, { refId, legs: [
    { accountId: clearingAccountId, direction: 'credit', amountCents, state: 'pending_settlement' },
    { accountId: counterpartyAccountId, direction: 'debit',  amountCents, state: 'pending_settlement' },
    { accountId: clearingAccountId, direction: 'debit',  amountCents, state: 'settled' },
    { accountId: counterpartyAccountId, direction: 'credit', amountCents, state: 'settled' },
  ]});
  await closeExpectation(tx, { expectationId, recordId });
  await enqueueEvent(tx, { type: 'recon.settlement.posted', ... });
});
```

Four legs, debits and credits each summing to `2 × amount`, so the `ref_id` sums to zero and 02's
constraint holds. Net effect: the account's `pending_cents` returns to where it was and its
`balance_cents` rises by the amount — which is exactly "the top-up became spendable."

Account rows are locked in sorted ID order by `postEntries`; this split does not lock accounts
itself and must never open a transaction that touches accounts outside that path. Batch matches
(P4) settle each expectation in its **own** transaction rather than one transaction for 400
payouts — a 400-account `FOR UPDATE` under `SERIALIZABLE` at 02:15 is a lock-duration problem
with no upside, and per-expectation transactions are individually idempotent anyway.

### 6.6 The nightly drift check

Resum `ledger_entries` per account and compare against `accounts.balance_cents` and
`accounts.pending_cents`. Alarm on **any** nonzero difference. There is no threshold and no
tolerance — the amounts are integer cents and the cache is written in the same transaction as
the entries, so a difference of one cent is the same class of event as a difference of a million
dollars: a bug in the write path.

**Running it against ~14.6B rows without touching the write path:**

1. **Replica only.** Every query runs against the Postgres read replica (locally, a streaming
   standby in Compose). The job holds `AWS_ENDPOINT_URL`-independent read credentials with no
   write grant on the ledger schema — it cannot lock the write path because it cannot write.
2. **Incremental by high-water mark.** `recon_drift_checkpoints` stores, per account, the
   `checked_through` timestamp and the sums as of that point. A nightly run only scans
   `ledger_entries WHERE account_id = $1 AND created_at > checkpoint.checked_through AND
   created_at <= $snapshotThrough`, adds the delta to the checkpointed sums, and compares. The
   overwhelming majority of the 60M accounts have zero entries on any given night and are skipped
   entirely by a cheap partition-pruned existence check.
3. **A settling lag.** `snapshotThrough = now() − 1 hour` (`settlingLagMs`, configurable). An
   entry committed by a transaction that started before the snapshot but committed after it would
   otherwise be invisible to this run *and* excluded from the next by the high-water mark — a
   permanently unchecked entry, which is the one failure mode a checker must not have. One hour
   is far beyond any ledger transaction's lifetime, and lag costs nothing but freshness.
4. **Chunked, snapshot-consistent per chunk.** Accounts are processed in ranges of
   `chunkSize` (default 5,000) by `account_id`. Each chunk runs in a single
   `REPEATABLE READ` transaction that reads **both** the entries and the `accounts` row from one
   MVCC snapshot. Without that, a concurrent write between the two reads produces a phantom
   mismatch, and a checker that cries wolf gets ignored — which is worse than not having it.
   Drift is per-account, so per-chunk consistency is all the atomicity the comparison needs, and
   short snapshots keep the replica from hitting `max_standby_streaming_delay`.
5. **Partition pruning.** The scan predicate is on `created_at`, which is the partition key
   dimension, so an incremental run touches only the current month's partition and the previous
   one at a month boundary.
6. **Full resum on a schedule.** `mode: 'full'` ignores checkpoints and resums everything,
   monthly, off-peak, over several hours. This is what catches corruption *in the checkpoints
   themselves* — an incremental checker that trusts its own prior output can drift silently, and
   a checker that can be silently wrong is not one.

```
runDriftCheck({ mode, settlingLagMs = 3_600_000, chunkSize = 5_000 }):
  snapshotThrough = now() - settlingLagMs
  run = insert recon_drift_runs(mode, started_at)
  for chunk in accountIdRanges(chunkSize):
    BEGIN ISOLATION LEVEL REPEATABLE READ   -- on the REPLICA
      accts = SELECT id, balance_cents, pending_cents FROM accounts WHERE id = ANY(chunk)
      sums  = SELECT account_id,
                     SUM(signed) FILTER (WHERE state = 'settled')            AS settled,
                     SUM(signed) FILTER (WHERE state = 'pending_settlement') AS pending
              FROM ledger_entries
              WHERE account_id = ANY(chunk)
                AND created_at > $checkpoint AND created_at <= snapshotThrough
              GROUP BY account_id
    COMMIT
    for a in accts:
      settled = checkpoint[a.id].settled + (sums[a.id].settled ?? 0)
      pending = checkpoint[a.id].pending + (sums[a.id].pending ?? 0)
      if settled != a.balance_cents or pending != a.pending_cents:
        insert recon_drift_findings(...)          -- CHECK enforces they really differ
      else:
        upsert recon_drift_checkpoints(a.id, snapshotThrough, settled, pending)
  # a drifted account's checkpoint is NOT advanced — it stays broken until a human clears it,
  # so tomorrow's run re-detects it instead of quietly adopting the wrong number as the baseline.
  finish run; if drift_count > 0: enqueueEvent('recon.drift.detected', { findings })
```

**When the alarm fires, the operator:**

1. **Does not repair the cache.** The instinct is to make the number right; the number is a
   symptom. Repairing first destroys the evidence of which side was wrong.
2. **Determines which side is wrong.** `ledger_entries` is immutable and append-only, so the
   entry history is exact and replayable: list the account's entries in `created_at` order and
   find the point where the running sum diverges from what the cache would have had to be. That
   timestamp names the transaction, and the `ref_id` names the code path.
3. **Then repairs, by which side was wrong.**
   - **Cache wrong, entries right** — the common case, a bug in 02's in-transaction cache write.
     Fix is an `UPDATE accounts SET balance_cents = <resum>`. This is legal: `accounts` is a
     materialized cache, not the ledger. It is audited, it names the drift finding, and it
     happens only after the code bug is identified.
   - **Entries wrong** — far worse; the books themselves are incorrect. Fix is reversing entries
     through 10 (M9), never an edit. The cache follows from the corrected entries.
4. **Checks blast radius.** One account drifting is a bug in a path that account used. Many
   accounts drifting is a bug in `postEntries` itself, and the correct move is the degradation
   ladder (§9 of requirements) — read-only, block new money movement — until it is understood.

Drift is never resolved by adjusting the checker's tolerance, because it has none.

### 6.7 The finance-ops queue

**The surface.** `GET /breaks` sorted by `severity DESC, business_date ASC` — oldest high-severity
first. Severity is `high` when `amount_cents ≥ RECON_HIGH_SEVERITY_CENTS` (default $1,000) or the
class is `unmatched_in_file` with `record_type = 'return'`; everything else is `normal`.

**Aging.** From `business_date`, always. Three aging buckets are emitted as metrics for 13:
`< 1 day`, `1–3 days`, `> 3 days`. A break older than `RECON_BREAK_SLA_DAYS` (default 5) raises
`recon.break.aged`. The point of aging on business date is that a late file cannot launder an old
break into a fresh one.

**Assignment.** `assignBreak` sets `assignee_id` and moves `open → assigned`, bumping `version`.
Assignment is advisory — it prevents two operators duplicating investigation work — while the
*correctness* guarantee against a double resolution is the unique index on
`recon_resolutions.break_id`, not the assignment.

**Resolution.** One transaction: check `expectedVersion`, insert `recon_resolutions` (unique on
`break_id` — this is the lock), make the ledger posting if the action has one, update the break
to `resolved`, `enqueueEvent`. The insert precedes the posting, same discipline as §6.4.

**Four eyes.** A resolution that would post `≥ RECON_FOUR_EYES_THRESHOLD_CENTS` into a
`user_wallet` or `merchant_payout` moves the break to `pending_approval` and posts nothing. The
approver calls `/approve`; `recon_resolutions_distinct_eyes` makes self-approval impossible at the
database. **Deliberate simplification:** this is a local two-person rule, not 10's general
four-eyes primitive, because 10 and 11 are built in parallel and neither may block the other.
Upgrade trigger: once 10's approval primitive exists and is generic, delete this and call it —
the `approver_id` column and the check constraint are exactly the state it would need anyway.

**The audit record.** Every resolution writes one `recon_resolutions` row with actor, action,
before-state, after-state, note, timestamp, and the `posting_ref_id` if it moved money. The table
carries `DO INSTEAD NOTHING` rules on `UPDATE` and `DELETE`, matching the ledger's posture, so an
audit trail cannot be edited by the same access that writes it. 13 mirrors these rows into the
immutable audit store that lives independently of this database; that mirroring is 13's, the
row is mine.

---

## 7. Events

All published via `enqueueEvent(tx, e)` inside `withTransaction`, never directly to SNS/SQS.
Delivery is at-least-once; consumers dedupe on `event_id` (manifest §6.6). Every payload carries
`correlationId` for 13.

| Event | Emitted when | Payload | Consumers |
|---|---|---|---|
| `recon.run.completed` | An ingest attempt finishes. | `fileId`, `runId`, `rail`, `businessDate`, `attemptNo`, `outcome`, `recordsParsed`, `recordsMatched`, `breaksOpened`, `postingsMade` | 13 |
| `recon.file.missing` | A rail's file is absent past `expected_by`. | `rail`, `businessDate`, `expectedBy` | 13 |
| `recon.file.rejected` | Parse failed or the trailer disagrees. | `fileId`, `rail`, `s3Key`, `reason` | 13 |
| `recon.break.opened` | A break row is inserted. | `breakId`, `classification`, `rail`, `businessDate`, `amountCents`, `deltaCents`, `severity`, `suspenseRefId` | 09, 13 |
| `recon.break.resolved` | A break reaches `resolved` or `auto_resolved`. | `breakId`, `classification`, `action`, `actorId`, `approverId`, `postingRefId`, `amountCents` | 09, 13 |
| `recon.break.aged` | A break passes `RECON_BREAK_SLA_DAYS`. | `breakId`, `classification`, `ageDays`, `amountCents`, `assigneeId` | 09, 13 |
| `recon.settlement.posted` | A match settles. | `refId`, `expectationId`, `recordIds`, `pass`, `amountCents`, `clearingAccountId` | 09, 13 |
| `recon.drift.detected` | A drift run finds ≥ 1 finding. | `runId`, `mode`, `driftCount`, `findings[{ accountId, cachedBalanceCents, resummedBalanceCents, cachedPendingCents, resummedPendingCents }]` | 13 (page) |
| `recon.drift.clean` | A drift run finds none. | `runId`, `mode`, `accountsChecked`, `entriesScanned`, `durationMs` | 13 (staleness watchdog) |

`recon.drift.clean` exists so 13 can alarm on the check **not having run**. A silent checker and
a clean checker look identical from the outside, and the silent one is the dangerous one.

`recon.break.opened` is what 09 turns into a finance-ops notification. No user-facing
notification is emitted from this split — a user whose top-up is in a break has not lost money,
and telling them their transaction is "under reconciliation review" converts an internal
bookkeeping event into a support ticket.

---

## 8. Failure modes

| # | Failure | Behaviour |
|---|---|---|
| 1 | **Same file ingested twice** | Second call hashes identical bytes, finds the `completed` `recon_files` row, opens attempt 2, returns `outcome: 'no_op'`, `postingsMade: 0`, `priorRunId` set. Zero ledger writes, zero new breaks. Guarded at four layers (§6.4); no layer alone is trusted. |
| 2 | **Two ingests of the same file concurrently** | Both hash the same bytes. One wins `recon_files_content_uq`; the loser catches the unique violation and re-reads the winner's row. If the winner is still running, the loser's `recon_file_runs` insert loses `recon_file_runs_active_uq` and it returns `409 run_in_progress`. |
| 3 | **File arrives late** (yesterday's file two days on) | Ingests against the *file's* business date. Matches close `stale_pending` and `unmatched_in_ledger` breaks opened in the interim, recording the closing record on the break. New breaks are aged from the business date, so they enter the queue already aged. Nothing needs a manual date override. |
| 4 | **File arrives corrupt or truncated** | Parser is all-or-nothing: `parse()` returns a full record set or throws. Trailer count/total is compared against the parsed body; disagreement throws `FileTruncated`. The file goes to state `rejected` with a reason, emits `recon.file.rejected`, and **no records and no postings are written** — a half-ingested settlement file is worse than none, because the missing half becomes phantom `unmatched_in_ledger` breaks. A corrected redelivery has a different hash and ingests cleanly. |
| 5 | **Break resolved twice by two operators** | Both pass the `expectedVersion` check if they read at the same time. Both attempt `INSERT INTO recon_resolutions`; `recon_resolutions_break_uq` lets exactly one commit. The loser's transaction aborts before `postEntries`, so no second posting exists, and it returns `409 break_already_resolved`. Optimistic versioning is the friendly path; the unique index is the guarantee. Proven with `Promise.all`, not sequential calls (§9). |
| 6 | **Operator approves their own high-value resolution** | `recon_resolutions_distinct_eyes` rejects it at the database; the API returns `422 approver_must_differ`. Not enforced in application code alone. |
| 7 | **Crash mid-run** | File left in `parsing`/`matching` with an unfinished run. Next invocation marks it `failed`, starts a `resume` attempt, re-drives every record. Layers 2 and 3 of §6.4 make already-landed work a no-op. Convergence lives in constraints, not a cursor. |
| 8 | **05/07 never called `attachRailReference`** | P1/P2 find nothing; matching falls through to P5, which only matches unambiguous singletons. Break volume rises sharply and visibly. The `recordsMatched`-by-pass breakdown on each run is the diagnostic; 13 alarms when the P1 share drops below 80%. Nothing is mis-posted — the algorithm degrades toward *more* human review, never toward guessing. |
| 9 | **Ambiguous composite match** (two open expectations, same amount, same day) | P5 refuses. Both become breaks. `GET /breaks/:id` shows the rejected candidates and the reason `ambiguous`, so the operator resolves in seconds with `match_to_expectation`. |
| 10 | **Rail settles an amount we never initiated** | `unmatched_in_file` → suspense posting → queue. The ledger stays balanced and now reflects the true cash position; the *attribution* is what is unknown, and suspense is the account whose entire purpose is holding unattributed amounts. |
| 11 | **Drift check reads a replica that is far behind** | Replication lag beyond `settlingLagMs` means the run scans a window that has not fully arrived. The run compares `snapshotThrough` against `pg_last_wal_replay_lsn()`'s timestamp and **aborts with `outcome: 'failed'`** rather than advancing checkpoints — advancing a checkpoint past entries the replica has not received would permanently skip them. |
| 12 | **Drift run crashes mid-chunk** | Checkpoints are per-account upserts, so completed chunks keep their progress and incomplete ones are simply re-scanned next run. No global cursor to corrupt. |
| 13 | **Drift found; alarm acknowledged but not fixed** | The drifted account's checkpoint is deliberately *not* advanced, so every subsequent run re-detects and re-alarms. Drift cannot be silenced by waiting. |
| 14 | **Suspense grows without bound** | 13 alarms on `suspense` account balance and on open-break count crossing thresholds. A growing suspense balance is the single best leading indicator that something upstream broke, which is why it is a balance and not a log line. |
| 15 | **S3 object missing at the named key** | `404 settlement_file_not_found` for a manual run; for a scheduled run it is treated as a missing file (#3 of §6.1) and emits `recon.file.missing`. |

---

## 9. Test plan

TDD throughout: failing test first. Unit tests for `matchRecords` (pure, fixture-driven);
integration tests against the live Compose stack — real Postgres on `55433`, real LocalStack S3
on `54567` — never mocks. Settlement files come from 04's `Simulated` rails driven on their
controllable clock, so a T+2 settlement and a 60-day chargeback are millisecond tests.

**Headline test — this one justifies the split.**

| Test | Assertion |
|---|---|
| `re-running the same file produces no additional postings` | Ingest a file with a mixed population (clean matches, one of every break class). Snapshot `ledger_entries` count, every touched account's `getBalance`, `recon_postings` count, and `recon_breaks` count. Ingest **the same bytes** again. Assert: attempt 2 `outcome = 'no_op'`, `postingsMade = 0`, entry count unchanged, every balance byte-identical, zero new breaks, zero new `recon_postings` rows, and exactly two `recon_file_runs` rows. |
| `re-running the same file concurrently posts once` | `Promise.all([ingest(f), ingest(f)])` on a never-before-seen file. Exactly one attempt completes with postings; the other is `no_op` or `409 run_in_progress`. Ledger state identical to a single run. |
| `resuming after a mid-run crash posts each match exactly once` | Ingest with a fault injected after N postings; kill; re-invoke. Assert final postings equal the single-run baseline, and `Σ postings_made` across attempts equals the number of `recon_postings` rows. |

**Matching.**

| Test | Assertion |
|---|---|
| `P1 matches on exact rail reference and settles` | Expectation settles, `pending_cents` returns to prior, `balance_cents` rises by the amount, four legs on one `ref_id`, `matched_pass = 'P1'`. |
| `P1 matches N records to one expectation` | Capture + same-reference adjustment summing to the expectation match as a group; a group summing to anything else does not. |
| `P2 matches gross while the rail settled net` | Expectation settles for gross; the fee posts separately to `suspense`; `suspense` balance equals the fee. |
| `P4 matches one batch record to N expectations` | All N settle; one short expectation makes the whole batch a single `amount_mismatch` and settles none of them. |
| `P5 matches an unambiguous composite candidate` | Reference-less record with exactly one candidate matches; `matched_pass = 'P5'`. |
| `P5 refuses two candidates at the same amount` | Both become breaks; neither settles; `candidates` on the break detail carries reason `ambiguous`. |
| `pass order is independent of record order` | Shuffle the file's records; the `MatchOutcome` is identical. This is the staged-vs-greedy guarantee. |
| `zero tolerance on amount` | A record one cent off the expectation is `amount_mismatch`, never a match. |

**One test per break classification.**

| Test | Assertion |
|---|---|
| `unmatched_in_file opens a break and posts to suspense` | Break row exists; `suspense` balance rises by the amount; `suspense_ref_id` set; the posting's legs sum to zero. |
| `unmatched_in_ledger opens a break and posts nothing` | Expectation past `expected_by` with no record → break; `suspense` balance unchanged; total entry count unchanged. |
| `amount_mismatch settles the known part and suspenses the delta` | Expectation settles for its own amount; `suspense` holds exactly `delta_cents`; break carries the signed delta. Tested for both delta signs. |
| `duplicate_in_file drops the repeat` | A file containing the same normalized record twice ingests one `recon_records` row, opens one `duplicate_in_file` break, and posts once. |
| `stale_pending opens after the rail window and not before` | At `expected_by − 1s` no break; after the sweep past `expected_by`, one break. Drives 04's simulated clock. |
| `a late file auto-closes the stale_pending break it explains` | Open a stale break, then ingest the late file; break reaches `auto_resolved` with the closing record recorded, and the expectation settles. |
| `a return already handled by 05 closes silently` | No break, no posting, no event beyond `recon.run.completed`. |
| `a return 05 has not handled becomes a routable break` | `unmatched_in_file` with only `route_to_returns` legal; every other action is `422`. |

**Suspense discipline.**

| Test | Assertion |
|---|---|
| `only unmatched_in_file and amount_mismatch touch suspense` | Run a file producing all five classes; assert `suspense` delta equals exactly the sum of those two classes' amounts. |
| `resolving a suspense break clears the suspense balance` | `reclassify_to_account` moves the amount to the named wallet; `suspense` returns to its pre-break balance; a `recon_resolutions` row records before/after. |
| `suspense never nets against a user wallet without a resolution` | No code path posts from `suspense` to a `user_wallet` outside `resolveBreak`/`approveResolution`. Asserted by grepping `recon_postings.kind` populations plus a negative integration test. |

**Drift detection.**

| Test | Assertion |
|---|---|
| `drift detection catches a deliberately corrupted materialized balance` | Post real activity, then `UPDATE accounts SET balance_cents = balance_cents + 1` out of band for one account. Run `runDriftCheck`. Assert `outcome = 'drift_detected'`, exactly one finding, `resummedBalanceCents` equals the true sum, `cachedBalanceCents` is the corrupted value, and `recon.drift.detected` was enqueued. One cent is the test amount on purpose. |
| `a clean ledger produces zero findings and a clean event` | Full run over a populated ledger; `outcome = 'clean'`, `recon.drift.clean` enqueued. |
| `a drifted account is re-detected on the next run` | Re-run without repairing; the finding reappears — its checkpoint was not advanced. |
| `incremental and full runs agree` | Run `incremental` then `full` over the same ledger; identical findings. Catches checkpoint arithmetic bugs. |
| `concurrent writes during a drift run produce no false positives` | `Promise.all` of a drift run against a stream of live transfers; assert `outcome = 'clean'`. This is the per-chunk snapshot guarantee, and it fails loudly if `accounts` and `ledger_entries` are read in separate snapshots. |
| `the checker refuses to advance checkpoints past a lagging replica` | Stall replication beyond `settlingLagMs`; run; assert `outcome = 'failed'` and no checkpoint row moved. |
| `a zero-delta finding cannot be written` | Direct insert of a finding whose numbers agree is rejected by the CHECK. |

**Finance-ops queue.**

| Test | Assertion |
|---|---|
| `two operators resolving the same break concurrently` | `Promise.all` of two `resolveBreak` calls with the same `expectedVersion`. Exactly one `recon_resolutions` row, exactly one posting, the loser gets `409`, ledger identical to a single resolution. Genuinely concurrent — not sequential calls in a suggestive order. |
| `a stale expectedVersion is rejected` | Assign, then resolve with the pre-assignment version → `409 break_version_conflict`. |
| `high-value resolution requires a second operator` | Over-threshold resolve returns `202 pending_approval` with no posting; `/approve` by the same principal is `422`; by a different one, `200` and exactly one posting. |
| `illegal action for a classification is rejected` | Every cell outside the §6.3 legality table returns `422`, table-driven. |
| `break aging uses business date` | A file three days late produces breaks with `ageDays = 3` at open time. |
| `resolutions are immutable` | `UPDATE` and `DELETE` against `recon_resolutions` affect zero rows. |
| `queue routes require the finance_ops role` | Every route without it → `403 forbidden_role`; no route is reachable from a consumer `Principal`. |

**File handling.**

| Test | Assertion |
|---|---|
| `a truncated file writes nothing` | Trailer count disagrees with the body → `rejected`, zero `recon_records`, zero postings, `recon.file.rejected` enqueued. |
| `an unparsable file writes nothing` | Garbage bytes → same, with reason `settlement_file_unparsable`. |
| `an amended file re-posts nothing for unchanged records` | Ingest, then ingest an amended file differing in one record. Exactly one new `recon_records` row and postings only for that record. |
| `a missing file alarms and opens no breaks` | Past `expected_by` with no object → `recon.file.missing`, zero breaks. |
| `no PAN reaches any recon table` | Schema test in the shape of 04's: no column in `recon_*` is wide enough or named to hold a PAN, and a parser fed a record containing a PAN-like field drops it before normalization. |

---

## 10. Definition of done

1. Every requirement owned is met: **M7** (nightly ingest, matching, break queue, idempotent
   re-run) and this split's half of **N1** (the drift alarm, plus every break class posting or
   not posting to `suspense` correctly).
2. `re-running the same file produces no additional postings` passes, along with its concurrent
   and crash-resume siblings. If only one test in this split survives, it is that one.
3. All five break classifications have a passing test, and the suspense-discipline test proves
   exactly two of them post.
4. The drift check detects a one-cent deliberate corruption, produces no false positives under
   concurrent writes, and emits both `detected` and `clean` events.
5. Every concurrency claim in this spec has a `Promise.all` test: double ingest, double resolve,
   drift-during-writes.
6. No `UPDATE` or `DELETE` against `ledger_entries` anywhere in the split. All ledger writes go
   through `postEntries`; all events through `enqueueEvent`; all money is `Money`.
7. `recordExpectation` and `attachRailReference` are called by 05 and 07 at the right points, and
   the P1 match share on a full simulated day exceeds 95%.
8. The finance-ops surface is complete: list, detail with candidates, assign, resolve, approve,
   runs, drift — with every error code in §5 exercised.
9. Migrations apply cleanly forward on an empty database and on one with 02's schema present.
10. Integration tests run against the Compose stack with no network egress and no sandbox
    credentials, switching on `AWS_ENDPOINT_URL` alone.

---

## 11. Open questions for the plan

**Q1 — 04's exact record formats.** §4.3 defines the `NormalizedRecord` shape this split needs;
it does not define the raw formats, which are 04's contract. The plan needs 04's field-level
spec for both files, and specifically these fields, which the matcher cannot work without:
`rail_reference` (ACH trace number / acquirer reference number), `batch_reference` for netted
settlements, `gross` **and** `fee` **and** `net` as three separate values rather than a single
amount, `effective_date`, `record_type`, and the NACHA `return_code`. If 04 emits a single net
amount with no gross, pass P2 is unimplementable and every card top-up becomes an
`amount_mismatch` break — that is the one field whose absence breaks the design rather than
degrading it. Raised here rather than invented.

**Q2 — how 02 transitions `pending_settlement` → `settled`.** §6.5 expresses settlement as a
four-leg `postEntries` call that reverses the pending pair and re-posts it settled, because that
is the only shape consistent with both the `state` column in requirements §6.1 and the
DB-enforced immutability in manifest §6.2. If 02 instead exposes a dedicated
`settleRef(tx, refId)` helper — which it plausibly should, since 05 needs the identical operation
on its webhook path — this split uses it and deletes the four-leg construction. Same effect, one
implementation instead of two. **This should be settled in 02's plan, not mine.**

**Q3 — who owns four-eyes.** §6.7 implements a local two-person rule because 10 and 11 are built
in parallel (manifest §5.7) and neither may block the other. If 10's approval primitive lands
first and is generic over "an operator action above a threshold", collapse this into it.

**Q4 — the drift check's replica.** The manifest locks a single Postgres container (D4).
`runDriftCheck` is specified against a read replica, which locally means adding a streaming
standby to Compose. Acceptable alternative for v1: run it against the primary with a
read-only role and the same `REPEATABLE READ` per-chunk snapshots — correctness is unchanged,
only the isolation from the write path is weaker, and at 4M entries/day the incremental scan is
small. The plan should pick one; the spec's requirement is "does not lock the write path", which
both satisfy, not "must be a replica".
