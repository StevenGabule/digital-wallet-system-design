# Split 03 — Identity & KYC

**Requirements owned:** F1 (onboard a user with identity verification before any funds can move), N9 (KYC/AML enforced — the PCI-DSS half of N9 belongs to 04/M6).
**Depends on:** 01 — schema + patterns (`withTransaction`, `enqueueEvent`, `Money`, `Principal`, config, logger, migration runner).
**Consumed by:** 02 (gate + counterparty screening on the P2P write path), 04 (linking gated on KYC status), 05 (gate before every saga step that moves money), 07 (merchant KYB, same machine), 10 (freeze/suspend interaction), 06 and 09 (events), 13 (audit).

---

## 1. Purpose

Decide whether a subject — a person or a business — is allowed to hold and move custodial funds, and make that decision unbypassable. Two artefacts carry the split:

- `requireKycApproved(subjectId)` — one function, called by every split that posts a ledger entry. If it does not return, no money moves.
- `screenMovement(input)` — OFAC/sanctions screening of **every counterparty of every money movement**, not just at signup (requirements §9), with an evidence row per counterparty so ongoing AML monitoring has something to monitor.

Everything else here — CIP capture, document upload, the provider integration, the review queue — exists to move a subject into `approved` and to take it back out when a list refresh says so.

---

## 2. Scope

### In scope

- Registration (`POST /v1/users`) and the `kyc_profiles` row that every subject gets at creation.
- CIP capture, KMS-envelope-encrypted at rest, with a deterministic fingerprint for duplicate detection.
- KYC document upload via presigned S3 POST; the service never handles document bytes.
- The KYC status state machine, its transitions, its actors, and its history table.
- The hard gate and its error taxonomy.
- `KycProvider` + `LogKycProvider` + `SimulatedKycProvider` (drivable: approve · reject · pend for manual review · time out).
- `SanctionsScreener` + `LogSanctionsScreener` + `SimulatedSanctionsScreener` (drivable: clear · hit · fuzzy hit requiring review).
- Onboarding screening, list-version-driven re-screening, and the movement-time screening call site.
- Merchant KYB as a subject-type variant of the same machine.
- The manual review queue, four-eyes on sanctions decisions, and the AML case record.
- `@app/clock` — `Clock` / `SystemClock` / `TestClock`, defined here because 03 needs it first and 04 depends on 03.

### Out of scope (and which split owns it instead)

| Excluded | Owner |
|---|---|
| Any ledger write, hold, or release — 03 emits events and sets status, it never posts entries | 02 |
| Authentication, token issue, `Principal` construction, the `users` table's identity columns | 01 |
| Funding-source linking, PAN handling, bank/card rails | 04 |
| Velocity rules, device/IP reputation, the async fraud scorer | 06 |
| Merchant account records, checkout, payouts — 03 owns only the merchant's KYB profile | 07 |
| Account freeze, reversal, dispute, agent audit tooling | 10 |
| User-facing notification of a KYC status change | 09 (consumes `kyc.*` events) |
| Ongoing AML **transaction monitoring rules** — 03 records the evidence, 06's async scorer consumes it | 06 |
| SAR **filing** (form generation, FinCEN submission) — 03 opens and refers the case, nothing more | deferred; see §11 |
| Document OCR, liveness, biometric match — behind the `KycProvider` boundary by design | vendor |
| Non-US CIP, non-USD subjects | deferred with X4 |
| Handling of funds already held by a subject who later becomes sanctioned (blocked-funds reporting) | 10 |

**Deliberate simplification:** no scheduled periodic re-verification (the "refresh KYC every N years" control). v1 re-screens only when the sanctions list version changes, plus at every movement. **Upgrade trigger:** the first regulator question about refresh cadence, or the first jurisdiction that mandates one.

---

## 3. Data model

Postgres, raw SQL migrations under `infra/migrations/`. All 03 tables are prefixed `kyc_`, `sanctions_`, or `aml_`.

`subject_id` is **polymorphic** (`usr_*` or `mer_*`) and therefore carries no foreign key; a `CHECK` enforces the prefix and 13 audits for orphans. ID prefixes `usr_*`, `kyd_*`, `kyr_*`, `scr_*`, `aml_*` are pinned here — requirements §5.1 lists only `wal_ txn_ acc_ fs_ mer_ dsp_`.

```sql
CREATE TYPE kyc_subject_type   AS ENUM ('user','merchant');
CREATE TYPE kyc_status         AS ENUM ('unverified','pending','manual_review','approved','rejected','suspended');
CREATE TYPE kyc_doc_type       AS ENUM ('government_id_front','government_id_back','passport','selfie',
                                        'proof_of_address','business_formation','ownership_chart');
CREATE TYPE kyc_doc_state      AS ENUM ('awaiting_upload','uploaded','abandoned');
CREATE TYPE kyc_actor_type     AS ENUM ('system','subject','provider','screener','agent');
CREATE TYPE kyc_review_kind    AS ENUM ('provider_pend','provider_timeout','sanctions_fuzzy','sanctions_hit');
CREATE TYPE kyc_review_state   AS ENUM ('open','decided','withdrawn');
CREATE TYPE kyc_decision       AS ENUM ('approve','reject');
CREATE TYPE screening_decision AS ENUM ('clear','fuzzy','hit');
CREATE TYPE screening_context  AS ENUM ('onboarding','list_refresh','movement');
CREATE TYPE aml_case_state     AS ENUM ('open','referred','closed_no_action');

-- One row per subject. This is the row the hard gate reads.
CREATE TABLE kyc_profiles (
  subject_id            TEXT        PRIMARY KEY,
  subject_type          kyc_subject_type NOT NULL,
  status                kyc_status  NOT NULL DEFAULT 'unverified',
  status_reason         TEXT,                       -- reason CODE only, never free text, never user-visible
  attempt               SMALLINT    NOT NULL DEFAULT 1,
  provider_name         TEXT,
  provider_ref          TEXT,
  provider_verdict_seq  INTEGER     NOT NULL DEFAULT 0,
  screened_list_version TEXT,                       -- sanctions list version this subject is clear against
  screened_at           TIMESTAMPTZ,
  submitted_at          TIMESTAMPTZ,
  decided_at            TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kyc_profiles_prefix CHECK (
    (subject_type = 'user'     AND subject_id LIKE 'usr\_%') OR
    (subject_type = 'merchant' AND subject_id LIKE 'mer\_%')),
  CONSTRAINT kyc_profiles_attempt   CHECK (attempt BETWEEN 1 AND 3),
  CONSTRAINT kyc_profiles_decided   CHECK (status IN ('unverified','pending','manual_review') OR decided_at IS NOT NULL),
  CONSTRAINT kyc_profiles_screened  CHECK (status <> 'approved' OR screened_list_version IS NOT NULL)
);
CREATE UNIQUE INDEX kyc_profiles_provider_ref_key ON kyc_profiles (provider_name, provider_ref)
  WHERE provider_ref IS NOT NULL;
CREATE INDEX kyc_profiles_queue_idx    ON kyc_profiles (status, updated_at) WHERE status IN ('pending','manual_review');
CREATE INDEX kyc_profiles_rescreen_idx ON kyc_profiles (screened_list_version) WHERE status = 'approved';

-- CIP payload. Nothing here is readable without KMS. One row per attempt; the current one has superseded_at IS NULL.
CREATE TABLE kyc_cip_records (
  subject_id         TEXT        NOT NULL REFERENCES kyc_profiles(subject_id) ON DELETE RESTRICT,
  attempt            SMALLINT    NOT NULL,
  enc_version        SMALLINT    NOT NULL DEFAULT 1,
  kms_key_id         TEXT        NOT NULL,
  dek_wrapped        BYTEA       NOT NULL,
  iv                 BYTEA       NOT NULL,
  auth_tag           BYTEA       NOT NULL,
  ciphertext         BYTEA       NOT NULL,
  gov_id_fingerprint BYTEA       NOT NULL,          -- HMAC-SHA256(normalized id value)
  name_fingerprint   BYTEA       NOT NULL,          -- HMAC-SHA256(normalized name|dob|country)
  superseded_at      TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (subject_id, attempt),
  CONSTRAINT kyc_cip_iv_len  CHECK (octet_length(iv) = 12),
  CONSTRAINT kyc_cip_tag_len CHECK (octet_length(auth_tag) = 16),
  CONSTRAINT kyc_cip_fp_len  CHECK (octet_length(gov_id_fingerprint) = 32 AND octet_length(name_fingerprint) = 32)
);
CREATE UNIQUE INDEX kyc_cip_gov_id_unique ON kyc_cip_records (gov_id_fingerprint) WHERE superseded_at IS NULL;
CREATE INDEX        kyc_cip_name_fp_idx   ON kyc_cip_records (name_fingerprint)   WHERE superseded_at IS NULL;

-- Beneficial owners of a merchant. Each is itself a CIP subject and is screened individually.
CREATE TABLE kyb_beneficial_owners (
  id                 TEXT        PRIMARY KEY,       -- kyo_*
  merchant_id        TEXT        NOT NULL REFERENCES kyc_profiles(subject_id) ON DELETE RESTRICT,
  role               TEXT        NOT NULL,          -- 'beneficial_owner' | 'control_person'
  ownership_bps      INTEGER     NOT NULL DEFAULT 0,
  -- envelope columns, same shape and same constraints as kyc_cip_records:
  enc_version SMALLINT NOT NULL DEFAULT 1, kms_key_id TEXT NOT NULL, dek_wrapped BYTEA NOT NULL,
  iv BYTEA NOT NULL, auth_tag BYTEA NOT NULL, ciphertext BYTEA NOT NULL, name_fingerprint BYTEA NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kyb_owner_role  CHECK (role IN ('beneficial_owner','control_person')),
  CONSTRAINT kyb_owner_bps   CHECK (ownership_bps BETWEEN 0 AND 10000),
  CONSTRAINT kyb_owner_share CHECK (role = 'control_person' OR ownership_bps >= 2500)
);
CREATE INDEX kyb_owners_merchant_idx ON kyb_beneficial_owners (merchant_id);

CREATE TABLE kyc_documents (
  id                TEXT        PRIMARY KEY,        -- kyd_*
  subject_id        TEXT        NOT NULL REFERENCES kyc_profiles(subject_id) ON DELETE RESTRICT,
  attempt           SMALLINT    NOT NULL,
  doc_type          kyc_doc_type NOT NULL,
  state             kyc_doc_state NOT NULL DEFAULT 'awaiting_upload',
  s3_bucket         TEXT        NOT NULL,
  s3_key            TEXT        NOT NULL,
  content_type      TEXT        NOT NULL,
  byte_size         INTEGER,
  sha256            BYTEA,
  upload_expires_at TIMESTAMPTZ NOT NULL,
  uploaded_at       TIMESTAMPTZ,
  retain_until      TIMESTAMPTZ,                    -- set on subject closure: closure + 5 years
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kyc_doc_ctype    CHECK (content_type IN ('image/jpeg','image/png','application/pdf')),
  CONSTRAINT kyc_doc_size     CHECK (byte_size IS NULL OR byte_size BETWEEN 1 AND 15728640),
  CONSTRAINT kyc_doc_uploaded CHECK ((state = 'uploaded') = (uploaded_at IS NOT NULL AND sha256 IS NOT NULL))
);
CREATE UNIQUE INDEX kyc_doc_s3_key_uniq ON kyc_documents (s3_bucket, s3_key);
CREATE UNIQUE INDEX kyc_doc_slot_uniq   ON kyc_documents (subject_id, attempt, doc_type) WHERE state <> 'abandoned';
CREATE INDEX        kyc_doc_sweep_idx   ON kyc_documents (upload_expires_at) WHERE state = 'awaiting_upload';

-- Append-only. One row per APPLIED transition; a refused transition writes nothing.
CREATE TABLE kyc_status_history (
  id             BIGSERIAL   PRIMARY KEY,
  subject_id     TEXT        NOT NULL,
  from_status    kyc_status,
  to_status      kyc_status  NOT NULL,
  event          TEXT        NOT NULL,              -- transition id from §6.2, e.g. 'provider.approved'
  actor_type     kyc_actor_type NOT NULL,
  actor_id       TEXT,                              -- agent principal, provider name, or NULL for system
  reason_code    TEXT,
  review_id      TEXT,
  screening_id   TEXT,
  correlation_id TEXT        NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX kyc_history_subject_idx ON kyc_status_history (subject_id, id);

CREATE FUNCTION kyc_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'kyc_status_history is append-only'; END $$;
CREATE TRIGGER kyc_history_no_mutate BEFORE UPDATE OR DELETE ON kyc_status_history
  FOR EACH ROW EXECUTE FUNCTION kyc_history_immutable();

CREATE TABLE kyc_reviews (
  id                 TEXT        PRIMARY KEY,       -- kyr_*
  subject_id         TEXT        NOT NULL REFERENCES kyc_profiles(subject_id) ON DELETE RESTRICT,
  kind               kyc_review_kind NOT NULL,
  state              kyc_review_state NOT NULL DEFAULT 'open',
  required_approvals SMALLINT    NOT NULL,
  screening_id       TEXT,
  decision           kyc_decision,
  decided_at         TIMESTAMPTZ,
  sla_due_at         TIMESTAMPTZ NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kyc_review_approvals CHECK (required_approvals BETWEEN 1 AND 2),
  CONSTRAINT kyc_review_decided   CHECK ((state = 'decided') = (decision IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT kyc_review_sanctions CHECK (kind NOT IN ('sanctions_fuzzy','sanctions_hit') OR required_approvals = 2)
);
CREATE UNIQUE INDEX kyc_review_one_open_idx ON kyc_reviews (subject_id) WHERE state = 'open';
CREATE INDEX        kyc_review_queue_idx    ON kyc_reviews (kind, sla_due_at) WHERE state = 'open';

-- The PK is the four-eyes rule: one agent cannot vote twice.
CREATE TABLE kyc_review_votes (
  review_id  TEXT        NOT NULL REFERENCES kyc_reviews(id) ON DELETE RESTRICT,
  agent_id   TEXT        NOT NULL,
  vote       kyc_decision NOT NULL,
  note       TEXT,                                  -- agent-authored; never logged, never in an event, never user-visible
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (review_id, agent_id),
  CONSTRAINT kyc_vote_note_len CHECK (note IS NULL OR length(note) <= 500)
);

-- The AML evidence trail. One row per (movement, counterparty), plus onboarding and list-refresh screens.
CREATE TABLE sanctions_screenings (
  id                 TEXT        NOT NULL,          -- scr_*
  context            screening_context NOT NULL,
  subject_id         TEXT,                          -- wallet-side party; NULL for a purely external counterparty
  counterparty_kind  TEXT        NOT NULL,          -- user|merchant|beneficial_owner|external_bank|card
  counterparty_ref   TEXT,                          -- usr_*/mer_*/kyo_*/fs_* when known
  query_fingerprint  BYTEA       NOT NULL,          -- HMAC of the normalized query. Never the name itself.
  list_version       TEXT        NOT NULL,
  decision           screening_decision NOT NULL,
  score              NUMERIC(4,3),
  matched_list       TEXT,                          -- 'OFAC_SDN', 'OFAC_CONSOLIDATED', …
  matched_entry_id   TEXT,                          -- the list's own uid, not a name
  ref_id             TEXT,                          -- ledger ref_id when context='movement'
  amount_cents       BIGINT,                        -- movement amount; feedstock for CTR/structuring detection in 06
  cached             BOOLEAN     NOT NULL DEFAULT false,
  latency_ms         INTEGER     NOT NULL,
  screener_name      TEXT        NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (id, created_at),
  CONSTRAINT sanctions_fp_len   CHECK (octet_length(query_fingerprint) = 32),
  CONSTRAINT sanctions_matched  CHECK (decision = 'clear' OR (matched_list IS NOT NULL AND matched_entry_id IS NOT NULL)),
  CONSTRAINT sanctions_movement CHECK (context <> 'movement' OR ref_id IS NOT NULL)
) PARTITION BY RANGE (created_at);

CREATE INDEX sanctions_subject_idx ON sanctions_screenings (subject_id, created_at DESC);
CREATE INDEX sanctions_ref_idx     ON sanctions_screenings (ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX sanctions_open_idx    ON sanctions_screenings (decision, created_at) WHERE decision <> 'clear';
```

Monthly partitions, created by the same partition-maintenance job 02 uses for `ledger_entries`. Volume: 4M movements/day × ~2 counterparties ≈ **8M rows/day, ~2.9B over 5 years, ~150 B/row ≈ 440 GB raw** — cold-archived to S3 as Parquet on the same 12-month schedule as the ledger (§4.3). **Upgrade trigger:** if these inserts show up in the write-path p99, move the clear-decision rows to a Firehose-fed S3 evidence log and keep only non-clear decisions in Postgres.

```sql
CREATE TABLE aml_cases (
  id           TEXT        PRIMARY KEY,             -- aml_*
  subject_id   TEXT        NOT NULL REFERENCES kyc_profiles(subject_id) ON DELETE RESTRICT,
  trigger      TEXT        NOT NULL,                -- 'sanctions_hit' | 'sanctions_fuzzy_confirmed' | 'manual'
  screening_id TEXT,
  state        aml_case_state NOT NULL DEFAULT 'open',
  opened_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at    TIMESTAMPTZ,
  closed_by    TEXT,
  CONSTRAINT aml_case_closed CHECK ((state = 'open') = (closed_at IS NULL))
);
CREATE INDEX aml_cases_open_idx ON aml_cases (state, opened_at) WHERE state = 'open';

CREATE TABLE sanctions_list_versions (
  version     TEXT        PRIMARY KEY,
  source      TEXT        NOT NULL,
  entry_count INTEGER     NOT NULL,
  loaded_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

**Schema test (mirrors 04's no-PAN test):** every `TEXT`/`VARCHAR` column across 03's tables must appear in a declared non-PII allow-list. A name, DOB, address, or government ID number can only be reached through `ciphertext BYTEA`. There is no column in this system that can hold a plaintext CIP field.

---

## 4. Public interface

Package `@app/kyc`; routes exported as a Fastify plugin so they mount either in `services/kyc` or in a combined API service. `@app/clock` is a separate package because 04 imports it.

```ts
// @app/clock
export interface Clock {
  now(): Date;
  after(ms: number, fn: () => void): () => void;   // returns cancel
}
export class SystemClock implements Clock {}
export class TestClock implements Clock {
  constructor(start?: Date);
  advance(ms: number): Promise<void>;              // fires due timers, then drains the microtask queue
  set(at: Date): Promise<void>;
}

// @app/kyc — the gate
export type SubjectId      = string;
export type KycSubjectType = 'user' | 'merchant';
export type KycStatus = 'unverified' | 'pending' | 'manual_review' | 'approved' | 'rejected' | 'suspended';
export type KycDocType = 'government_id_front' | 'government_id_back' | 'passport' | 'selfie'
                       | 'proof_of_address' | 'business_formation' | 'ownership_chart';
export interface PresignedPost { url: string; fields: Readonly<Record<string, string>> }

export class KycNotApprovedError extends Error {
  readonly code: 'kyc_required' | 'kyc_rejected' | 'kyc_suspended';
  readonly httpStatus: 403;
  readonly subjectId: SubjectId;
  readonly status: KycStatus;                      // actual status, for the caller's log — not for the response body
}

/**
 * The hard gate. Returns void iff the profile row exists and status === 'approved'. Otherwise throws
 * KycNotApprovedError: 'kyc_rejected' for rejected, 'kyc_suspended' for suspended, 'kyc_required' for a
 * missing row, unverified, pending, or manual_review. A DB or connection error propagates unchanged —
 * the gate fails closed, never open. With `tx` the read joins that transaction's snapshot, so a concurrent
 * suspend is serialized against it. One indexed primary-key read. No cache, no network. p99 < 5 ms.
 */
export function requireKycApproved(subjectId: SubjectId, opts?: { tx?: Tx }): Promise<void>;

/** Same, for every id, in sorted order so the thrown error is deterministic. One query. */
export function requireAllKycApproved(subjectIds: readonly SubjectId[], opts?: { tx?: Tx }): Promise<void>;

export interface KycStatusView {
  subjectId: SubjectId; subjectType: KycSubjectType; status: KycStatus;
  canMoveFunds: boolean; attempt: number;
  requirements: readonly { code: string; state: 'missing' | 'satisfied' }[];
  updatedAt: Date;
}
export function getKycStatus(subjectId: SubjectId, opts?: { tx?: Tx }): Promise<KycStatusView>;

// @app/kyc — the movement screening call site used by 02, 05, 07
export class SanctionsBlockedError       extends Error { readonly code: 'sanctions_block';        readonly httpStatus: 403; readonly screeningId: string }
export class SanctionsReviewRequiredError extends Error { readonly code: 'sanctions_review';       readonly httpStatus: 403; readonly reviewId: string }
export class ScreeningUnavailableError   extends Error { readonly code: 'screening_unavailable';  readonly httpStatus: 503 }

export type MovementCounterparty =
  | { kind: 'user';          subjectId: SubjectId }
  | { kind: 'merchant';      subjectId: SubjectId }
  | { kind: 'external_bank'; fundingSourceId: string; accountHolderName: string; routingNumber: string }
  | { kind: 'card';          fundingSourceId: string; cardholderName: string };

export interface MovementScreeningInput {
  refId: string; initiatorId: SubjectId;
  counterparties: readonly MovementCounterparty[];  // every party to the movement, initiator included
  amount: Money;
}
export interface MovementScreening {
  readonly screeningIds: readonly string[];
  /** MUST be called inside the same withTransaction that posts the entries. */
  persist(tx: Tx): Promise<void>;
}

/**
 * Gate + screen in one call; internally runs requireAllKycApproved over the internal counterparties so
 * callers do not read the profile row twice. Throws KycNotApprovedError, SanctionsBlockedError,
 * SanctionsReviewRequiredError, or ScreeningUnavailableError. On any throw it persists the evidence row
 * itself, in its own transaction, because the caller will never open one. On success the rows stay in
 * memory until persist(tx).
 */
export function screenMovement(input: MovementScreeningInput): Promise<MovementScreening>;

// @app/kyc — provider boundary
export interface CipPerson {
  legalFirstName: string; legalMiddleName?: string; legalLastName: string;
  dateOfBirth: string;                               // ISO 8601 date
  address: { line1: string; line2?: string; city: string; region: string; postalCode: string; country: 'US' };
  governmentId: { type: 'ssn' | 'itin' | 'passport' | 'drivers_license'; value: string;
                  issuingCountry: string; issuingRegion?: string };
  phone: string; email: string;
}
export interface KybBusiness {
  legalName: string; dbaName?: string;
  entityType: 'llc' | 'corporation' | 'partnership' | 'sole_proprietorship';
  taxId: string; formationRegion: string; mcc: string; website?: string;
  address: CipPerson['address'];
  owners: readonly { role: 'beneficial_owner' | 'control_person'; ownershipBps: number; person: CipPerson }[];
}
export interface SubmittedDocument {
  documentId: string; docType: KycDocType; s3Bucket: string; s3Key: string; sha256: string;
}
export interface KycSubmission {
  subjectId: SubjectId; subjectType: KycSubjectType; attempt: number;
  person?: CipPerson; business?: KybBusiness;
  documents: readonly SubmittedDocument[];
}
export interface KycSubmissionAck { providerRef: string; acceptedAt: Date }

export type KycRejectReason = 'identity_not_verified' | 'document_unreadable' | 'document_expired'
                            | 'data_mismatch' | 'deceased' | 'duplicate_identity';
export type KycPendReason   = 'document_quality' | 'address_mismatch' | 'name_variant' | 'age_verification';

export type KycVerdict =
  | { outcome: 'pending';       providerRef: string; verdictSeq: number }
  | { outcome: 'approved';      providerRef: string; verdictSeq: number; decidedAt: Date }
  | { outcome: 'rejected';      providerRef: string; verdictSeq: number; decidedAt: Date; reasonCode: KycRejectReason }
  | { outcome: 'manual_review'; providerRef: string; verdictSeq: number; reasonCode: KycPendReason };

export class KycProviderUnavailableError extends Error { readonly code: 'kyc_provider_unavailable' }
export class KycProviderTimeoutError     extends Error { readonly code: 'kyc_provider_timeout' }

export interface KycProvider {
  readonly name: string;
  submit(submission: KycSubmission): Promise<KycSubmissionAck>;  // throws KycProviderUnavailableError | KycProviderTimeoutError
  poll(providerRef: string): Promise<KycVerdict>;                // same throws
}

// Log impl: logs the submission with every CIP field redacted, then approves on first poll. Dev default only.
export class LogKycProvider implements KycProvider { constructor(opts: { logger: Logger; clock: Clock }) }

// Simulated impl: the drivable one. Requirements §8 — approve · reject · pend for manual review · time out.
export type KycScript =
  | { outcome: 'approved';      afterMs?: number }
  | { outcome: 'rejected';      reasonCode: KycRejectReason; afterMs?: number }
  | { outcome: 'manual_review'; reasonCode: KycPendReason; afterMs?: number;
      resolveAfterMs?: number; resolveAs?: 'approved' | 'rejected' }
  | { outcome: 'timeout';       onSubmit?: boolean };

export interface SimulatedKycProviderControl {
  /** Program the outcome for submissions matching subjectId; '*' sets the default. */
  program(subjectId: SubjectId | '*', script: KycScript): void;
  /** Resolve a submission parked in manual review. The out-of-band path a real vendor's ops team would use. */
  resolve(providerRef: string, outcome: 'approved' | 'rejected', reasonCode?: string): void;
  /** Everything currently parked, for assertions. */
  parked(): readonly { providerRef: string; subjectId: SubjectId; parkedAt: Date; reasonCode: KycPendReason }[];
  reset(): void;
}
export class SimulatedKycProvider implements KycProvider {
  constructor(opts: { clock: Clock });
  readonly control: SimulatedKycProviderControl;
}

// @app/kyc — screener boundary
export type ScreeningSubject =
  | { kind: 'user';             subjectId: SubjectId; fullName: string; dateOfBirth: string; country: string }
  | { kind: 'merchant';         subjectId: SubjectId; legalName: string; taxIdFingerprint: string; country: string }
  | { kind: 'beneficial_owner'; ownerId: string; merchantId: SubjectId; fullName: string; dateOfBirth: string }
  | { kind: 'external_bank';    fundingSourceId: string; accountHolderName: string; routingNumber: string }
  | { kind: 'card';             fundingSourceId: string; cardholderName: string };

export type ScreeningOutcome =
  | { decision: 'clear'; listVersion: string }
  | { decision: 'fuzzy'; listVersion: string; score: number; matchedList: string; matchedEntryId: string }
  | { decision: 'hit';   listVersion: string; score: number; matchedList: string; matchedEntryId: string };

export interface SanctionsScreener {
  readonly name: string;
  listVersion(): Promise<string>;
  screen(subject: ScreeningSubject, opts: { timeoutMs: number }): Promise<ScreeningOutcome>; // throws ScreeningUnavailableError
}

/** Log impl: logs the FINGERPRINT of the query, never the name, then returns clear. */
export class LogSanctionsScreener implements SanctionsScreener { constructor(opts: { logger: Logger }) }

export interface SimulatedSanctionsScreenerControl {
  addEntry(e: { entryId: string; list: string; name: string; dateOfBirth?: string }): void;
  /** Force an outcome regardless of the fixture list. `match` is a subjectId/fundingSourceId, or '*'. */
  program(match: string | '*', outcome: 'clear' | 'fuzzy' | 'hit' | 'timeout',
          opts?: { score?: number; delayMs?: number }): void;
  /** Bump the list version — invalidates the screening cache and makes every approved subject due for re-screen. */
  setListVersion(version: string): void;
  reset(): void;
}
export class SimulatedSanctionsScreener implements SanctionsScreener {
  constructor(opts: { clock: Clock });
  readonly control: SimulatedSanctionsScreenerControl;
}

// @app/kyc — lifecycle, used by the routes and by 07 for KYB
export function openProfile(tx: Tx, p: { subjectId: SubjectId; subjectType: KycSubjectType }): Promise<void>;
export function submitCip(subjectId: SubjectId, person: CipPerson): Promise<void>;
export function submitKyb(subjectId: SubjectId, business: KybBusiness): Promise<void>;   // 07 calls this
export function requestDocumentUpload(subjectId: SubjectId, docType: KycDocType, contentType: string)
  : Promise<{ documentId: string; upload: PresignedPost; expiresAt: Date }>;
export function completeDocumentUpload(subjectId: SubjectId, documentId: string): Promise<void>;
export function submitApplication(subjectId: SubjectId): Promise<KycStatusView>;
export function applyProviderVerdict(verdict: KycVerdict): Promise<void>;                 // idempotent on (providerRef, verdictSeq)
export function decideReview(reviewId: string, agent: Principal, vote: 'approve' | 'reject', note?: string)
  : Promise<{ reviewState: 'open' | 'decided'; status: KycStatus }>;
export function suspendSubject(subjectId: SubjectId, reasonCode: string, actor: Principal): Promise<void>;  // 10 calls this
export function reinstateSubject(subjectId: SubjectId, actor: Principal): Promise<void>;
export function rescreenBatch(limit: number): Promise<{ screened: number; suspended: number }>;
```

---

## 5. HTTP surface

All routes require a `Principal`. Subject-scoped routes act on `principal.userId` unless the path names a subject and the principal holds `kyc:read` / `kyc:review` / `kyc:admin`. None of these move money, so none take an `Idempotency-Key` (M3 applies to money-moving POSTs); each is made safe to retry by its own state check.

| Method & path | Request | Success | Errors |
|---|---|---|---|
| `POST /v1/users` | `{ handle, phone, email }` | `201 { userId, handle, kycStatus:"unverified" }` | `400 validation_failed` · `409 handle_taken` · `409 phone_taken` |
| `POST /v1/kyc/cip` | `CipPerson` | `202 { status, requirements }` | `400 validation_failed` · `401 unauthenticated` · `409 invalid_state_transition` (not `unverified`) · `422 duplicate_government_id` · `503 encryption_unavailable` |
| `POST /v1/kyc/documents` | `{ docType, contentType }` | `201 { documentId, upload:{url,fields}, expiresAt }` | `400 validation_failed` · `409 document_slot_taken` · `422 unsupported_document_type` |
| `POST /v1/kyc/documents/:documentId/complete` | — | `200 { documentId, state:"uploaded", byteSize }` | `404 document_not_found` · `409 document_already_uploaded` · `409 upload_not_found_in_storage` · `409 upload_window_expired` |
| `POST /v1/kyc/submit` | — | `202 KycStatusView` | `409 invalid_state_transition` · `409 cip_incomplete` · `409 documents_incomplete` · `429 too_many_kyc_attempts` · `503 kyc_provider_unavailable` · `503 screening_unavailable` |
| `GET /v1/kyc/status` | — | `200 KycStatusView` | `401 unauthenticated` |
| `GET /v1/kyc/subjects/:subjectId` | scope `kyc:read` | `200 KycStatusView + { statusReason, history[] }` | `403 insufficient_scope` · `404 subject_not_found` |
| `GET /v1/kyc/reviews?kind=&limit=&cursor=` | scope `kyc:review` | `200 { reviews[], nextCursor }` | `403 insufficient_scope` |
| `POST /v1/kyc/reviews/:reviewId/decision` | `{ vote:"approve"\|"reject", note? }`, scope `kyc:review` | `200 { reviewState, approvalsRecorded, approvalsRequired, status }` | `403 insufficient_scope` · `404 review_not_found` · `409 review_already_decided` · `409 duplicate_agent_vote` |
| `POST /v1/kyc/subjects/:subjectId/suspend` | `{ reasonCode }`, scope `kyc:admin` | `200 { status:"suspended" }` | `403 insufficient_scope` · `404 subject_not_found` · `409 invalid_state_transition` |
| `POST /v1/kyc/subjects/:subjectId/reinstate` | scope `kyc:admin` | `200 { status }` | as above, plus `409 sanctions_review_required` when the suspension reason was a sanctions hit and no 2-approval review has cleared |
| `POST /v1/kyc/subjects/:subjectId/reopen` | scope `kyc:admin` | `200 { status:"unverified", attempt }` | `409 invalid_state_transition` · `429 too_many_kyc_attempts` |

Errors carry `{ code, message, correlationId }`. **The `message` for any sanctions-derived outcome is the generic "we were unable to verify your identity".** A user is never told they matched a list — see §6.7.

The gate's errors surface through *other splits'* endpoints, and their codes are fixed here so 02, 04, 05 and 07 do not each invent one: `403 kyc_required`, `403 kyc_rejected`, `403 kyc_suspended`, `403 recipient_kyc_required` (when the failing subject is the counterparty, not the caller), `403 sanctions_block`, `403 sanctions_review`, `503 screening_unavailable`.

---

## 6. Mechanisms

### 6.1 The hard gate

Both sides of a movement are gated. A credit into an unverified wallet is money moving, and a custodial balance held for an unidentified person is exactly what CIP exists to prevent — so `screenMovement` runs the gate over **every** internal counterparty, not just the initiator. 02's P2P path therefore fails with `403 recipient_kyc_required` when the recipient is not approved, and 07's checkout fails when the merchant is not approved.

The gate is one primary-key read of `kyc_profiles`. No Redis, no in-process memo. **Deliberate simplification** — the row is already in Postgres' buffer cache and the read is ~0.3 ms, which is noise inside N3's 800 ms p99. **Upgrade trigger:** the gate appearing in a write-path flame graph at 400 TPS.

Passing `tx` matters: at `SERIALIZABLE`, the gate's read enters the transaction's read set, so a concurrent `suspendSubject` either serializes before it (gate throws) or after it (one of the two aborts with `40001` and 01's retry wrapper replays). Callers that post entries **must** pass `tx`. A gate call outside the ledger transaction is a TOCTOU window, and 13 audits for it.

### 6.2 State machine

| # | From | Event | To | Who triggers | Side effects |
|---|---|---|---|---|---|
| T1 | — | `profile.created` | `unverified` | system, at registration | insert `kyc_profiles`, history row |
| T2 | `unverified` | `cip.submitted` | `unverified` | subject | encrypt + insert `kyc_cip_records`, supersede prior attempt row; no status change |
| T3 | `unverified` | `application.submitted` → screen `clear` | `pending` | subject | onboarding screen persisted; `KycProvider.submit`; store `provider_ref`; `kyc.submitted` |
| T4 | `unverified` | `application.submitted` → screen `hit` | `rejected` | screener | `aml_cases` opened, `sanctions.hit`, `kyc.rejected` (`status_reason='sanctions_hit'`, user sees `unable_to_verify`) |
| T5 | `unverified` | `application.submitted` → screen `fuzzy` | `manual_review` | screener | review `sanctions_fuzzy`, `required_approvals=2`, `kyc.review_required` |
| T6 | `pending` | `provider.approved` | `approved` | provider | `decided_at`, `screened_list_version`, `kyc.approved` |
| T7 | `pending` | `provider.rejected` | `rejected` | provider | `kyc.rejected` with the provider's reason code |
| T8 | `pending` | `provider.manual_review` | `manual_review` | provider | review `provider_pend`, `required_approvals=1`, `kyc.review_required` |
| T9 | `pending` | `provider.timeout` (3rd consecutive) | `manual_review` | system | review `provider_timeout`, `required_approvals=1`, `kyc.review_required` |
| T10 | `manual_review` | `review.approved` | `approved` | agent(s), enough votes | close review, `screened_list_version` set, `kyc.approved` |
| T11 | `manual_review` | `review.rejected` | `rejected` | agent(s), enough votes | close review, `kyc.rejected` |
| T12 | `approved` | `screening.hit` (movement or list refresh) | `suspended` | screener | `aml_cases` opened, review `sanctions_hit` (2 approvals), `sanctions.hit`, `kyc.suspended` |
| T13 | `approved` | `screening.fuzzy` (list refresh or movement) | `suspended` | screener | review `sanctions_fuzzy` (2 approvals), `kyc.suspended` |
| T14 | `approved` | `admin.suspend` | `suspended` | agent `kyc:admin`, or 10's freeze flow | `kyc.suspended` with the caller's reason code |
| T15 | `suspended` | `review.approved` / `admin.reinstate` | `approved` | 2 agents for a sanctions reason, 1 otherwise | close review, re-stamp `screened_list_version`, `kyc.reinstated` |
| T16 | `suspended` | `review.rejected` | `rejected` | 2 agents | `kyc.rejected` |
| T17 | `rejected` | `admin.reopen` | `unverified` | agent `kyc:admin` | `attempt += 1` (max 3), clear `provider_ref`, prior CIP row superseded, prior documents `abandoned` |
| — | any | anything not listed | — | — | `InvalidKycTransitionError` → `409 invalid_state_transition`; nothing written, no event |

`manual_review` means *never yet approved, a human is deciding*. `suspended` means *was approved, now blocked, a human is deciding*. Keeping them distinct is what lets the gate return a precise code, and what lets 10 tell a support agent whether funds were ever movable.

Every transition runs inside one `withTransaction`: `SELECT … FROM kyc_profiles WHERE subject_id = $1 FOR UPDATE`, legality check against the table above, `UPDATE`, `INSERT INTO kyc_status_history`, `enqueueEvent(tx, …)`. Never a status update without a history row, never an event outside the transaction.

**What each state blocks:**

| Status | Gate | Send / spend | Receive | Link funding source (04) | Merchant checkout (07) | Balance & history reads | CIP / document submission |
|---|---|---|---|---|---|---|---|
| `unverified` | throws `kyc_required` | blocked | blocked | blocked | n/a | allowed | allowed |
| `pending` | throws `kyc_required` | blocked | blocked | blocked | n/a | allowed | blocked `409` |
| `manual_review` | throws `kyc_required` | blocked | blocked | blocked | n/a | allowed | only the doc types the review requested |
| `approved` | returns | allowed | allowed | allowed | allowed | allowed | n/a |
| `rejected` | throws `kyc_rejected` | blocked | blocked | blocked | blocked | allowed | blocked |
| `suspended` | throws `kyc_suspended` | blocked | blocked | blocked | blocked | allowed | blocked |

A suspended subject with a positive balance keeps that balance and cannot withdraw it. That is the correct outcome for a sanctions match; unwinding it is a compliance decision handled by 10, not an automatic refund.

### 6.3 CIP capture and encryption

Fields captured: legal name, date of birth, physical residential address (no PO box), one government ID (`ssn`/`itin` for US persons, `passport`/`drivers_license` otherwise), phone, email. Country is fixed `US` in v1; the field exists so lifting X4 is a validation change, not a schema change.

Envelope encryption, per requirements §9:

1. `kms:GenerateDataKey` against `alias/wallet-pii` (LocalStack KMS, reached through `AWS_ENDPOINT_URL` — 03 adds `kms` to the LocalStack `SERVICES` list).
2. AES-256-GCM over `canonicalJson(cipPayload)`, 12-byte IV, 16-byte tag.
3. **AAD = `${subjectId}|${attempt}|cip|v${encVersion}`**, so a ciphertext copied into another subject's row fails to decrypt rather than silently impersonating.
4. Store ciphertext, wrapped DEK, IV, tag, key id, `enc_version`. The plaintext DEK is zeroed after use and never leaves the request.
5. Decryption happens only in `submitApplication` (to build the provider submission), in `screenMovement` on a cache miss, and in the agent review path. Every decrypt writes an access record via 13's audit store.

Deterministic fingerprints use HMAC-SHA256 with a key from Secrets Manager (never KMS-wrapped per row — a deterministic index needs a stable key): `gov_id_fingerprint` over the normalized ID value, unique among live rows so a second subject presenting the same SSN is rejected `422 duplicate_government_id`; `name_fingerprint` over `upper(NFKD(name))|dob|country`, used as the screening cache key.

**Never logged, at any level:** any CIP field, any document byte or checksum-of-bytes, presigned URLs and their form fields (they are bearer capabilities), plaintext or wrapped DEKs, screening query names, agent review notes. The logger's redaction denylist is registered by `@app/kyc` at load. **Allowed in logs:** `subjectId`, `subjectType`, `status`, `reasonCode`, `providerRef`, `documentId`, `reviewId`, `screeningId`, `listVersion`, `decision`, `latencyMs`, `correlationId`.

### 6.4 Document upload

Presigned **POST**, not PUT — only POST policies can enforce a size limit before the bytes land.

- `POST /v1/kyc/documents` creates the row in `awaiting_upload`, key `kyc/{subjectId}/{attempt}/{documentId}` (no PII in the key), and returns a policy with conditions: `content-length-range 1..15728640`, exact `Content-Type` from the allow-list, `x-amz-server-side-encryption: aws:kms`, `x-amz-server-side-encryption-aws-kms-key-id: alias/wallet-pii`, 15-minute expiry.
- The client POSTs directly to S3. **No document byte ever transits this service** — that is the same scope-collapsing move M6 makes for card numbers, applied to identity documents.
- `POST /v1/kyc/documents/:id/complete` does `HeadObject`, verifies size and content type, records `byte_size` and the checksum S3 computed, flips to `uploaded`. Without it the row stays `awaiting_upload` and a sweeper on the controllable clock marks it `abandoned` after 24 h, freeing the `(subject, attempt, docType)` slot.
- Bucket: versioning on, public access blocked, no ACLs, SSE-KMS enforced by bucket policy, Object Lock in governance mode. Retention 5 years past account closure (BSA); `retain_until` is stamped at closure and a deny-delete policy covers the window.

**The 180 TB figure (requirements §4.2) drives the storage class.** 60M subjects × 2 docs × 1.5 MB ≈ 120M objects. Access is intense for ~30 days (verification, then manual review) and near-zero afterwards except for audits and disputes, which still need an answer in minutes, not days. Lifecycle: **Standard → Glacier Instant Retrieval at day 30 → Glacier Flexible Retrieval at day 365**, retained 5 years. Deep Archive is excluded deliberately: its retrieval latency exceeds any review or dispute SLA, and X9 puts cost out of scope, so it cannot be justified on price here. S3 Inventory weekly drives the retention audit — `LIST` over 120M objects is not a job anyone should write. **Upgrade trigger:** if reopened reviews turn out to reach past day 30 often, swap the first hop for Intelligent-Tiering and let S3 decide.

### 6.5 Screening — call site, budget, and cache

Screening runs at three contexts, all through one `SanctionsScreener`:

| Context | When | On the request path? |
|---|---|---|
| `onboarding` | inside `submitApplication`, before the provider call | yes |
| `list_refresh` | `rescreenBatch` sweeps `kyc_profiles WHERE status='approved' AND screened_list_version <> current` | no |
| `movement` | `screenMovement`, before entries are posted | yes |

**How "every counterparty of every money movement" stays inside N3.** For an internal counterparty, `screenMovement` reads the profile row it already needs for the gate; if `screened_list_version` equals the current list version, the counterparty is clear by construction and the evidence row is written with `cached = true` — no decrypt, no vendor call. If the version is stale, the subject is screened inline against a hard **40 ms** budget. For an external counterparty (bank account holder name from 04, cardholder name), the decision is cached in Redis under `sanc:{listVersion}:{hmac(normalized name|routing)}` with a 24 h TTL; a miss costs one inline screen. Steady state is therefore one indexed read per internal party and one Redis `GET` per external party. **`screenMovement` budget: p99 < 50 ms**, disjoint from M5's 50 ms risk budget and from the ledger transaction.

A list-version bump invalidates the Redis namespace wholesale (the version is in the key) and makes every approved subject due for a sweep. At 60M subjects a full sweep is ~60k batches of 1000 and takes hours; the movement-time check is the safety net that bounds the exposure to *the next time that subject touches money*, which is the property that matters.

**Persistence contract.** `screenMovement` returns rows in memory; the caller calls `screening.persist(tx)` **inside the same `withTransaction` that posts the entries**, so evidence and entries commit or fail together. On a non-clear decision `screenMovement` persists the row itself in its own transaction and throws — the caller never opens a ledger transaction, and a block must leave a trace. Any split that posts entries for a movement with a counterparty must call `screenMovement` first; 13 audits it, and 03 ships the invariant test in §9.

**What a hit does to an in-flight transaction:**

| Timing | Effect |
|---|---|
| Before posting | `SanctionsBlockedError` → `403 sanctions_block`. Nothing posted. Subject suspended by T12 if the hit is on an internal party. The idempotency key must be finalized by 01's middleware so the client's retry is not stuck on `processing`. |
| Mid-saga (a hold exists, 05 awaiting a rail) | 03 suspends the subject and emits `kyc.suspended`. 05's next step calls `requireKycApproved` and therefore compensates — releases the hold, credits the wallet back, and the wallet is then unspendable. **03 never releases a hold and never posts a reversing entry.** |
| After settlement | Nothing to unwind. `aml_cases` opened, subject suspended. Reversal or blocked-funds handling is 10's call, not an automatic one. |

**On screener failure the movement is refused, not allowed.** `ScreeningUnavailableError` → `503 screening_unavailable`, retryable with the same idempotency key. Availability of the money path is traded for never moving funds past an unscreened counterparty; §9's degradation ladder already accepts read-only as the step above outage.

### 6.6 Provider integration and the controllable clock

`submitApplication` calls `KycProvider.submit` and stores `provider_ref`. Verdicts arrive by **polling**: a worker sweeps `kyc_profiles WHERE status='pending'` and calls `poll(providerRef)`, backing off 1s/5s/30s on the controllable clock. Production adds a vendor webhook that reuses 05's signature-verified handler shape; the state machine does not change, because `applyProviderVerdict` is the single entry point and it is idempotent on `(providerRef, verdictSeq)` — a duplicate or out-of-order verdict where `verdictSeq <= provider_verdict_seq` is a no-op.

Three consecutive timeouts move the subject to `manual_review`, never to `approved` and never to `rejected`. A provider that stops answering is not evidence about the customer.

**Manual-review pending is the interesting state.** How it resolves: a `kyc_reviews` row opens with an SLA (`sla_due_at = now + 24 h` for `provider_pend`/`provider_timeout`, `now + 4 h` for `sanctions_*`), and it resolves by agent vote through `decideReview` — one approval for a document-quality pend, **two distinct agents for anything sanctions-derived**, enforced by the `(review_id, agent_id)` primary key on `kyc_review_votes` exactly as M9 enforces four-eyes on high-value reversals. The simulated provider can also resolve it from the vendor side via `control.resolve(providerRef, …)`, which is what a real vendor's ops team does. Meanwhile the subject can: read their (zero) balance and history, upload replacement documents for the specific `docType`s the review requested, and poll `GET /v1/kyc/status`. They cannot send, receive, link a funding source, or resubmit the application. Nothing expires on its own — an unresolved review stays open and stays visible in the queue, because auto-approving on an SLA breach is how a control becomes decorative.

**Controllable clock.** Every simulator and every sweeper takes a `Clock` by constructor injection. Tests inject `TestClock`; `advance(72 * 3600_000)` turns a three-day manual review into a millisecond assertion, and drains the microtask queue so effects have settled when it resolves. No `setTimeout` or `Date.now()` appears in `@app/kyc` outside `SystemClock` — lint-enforced, the same way `AWS_ENDPOINT_URL` is.

**Implementation selection** is a config value (`kyc.provider`, `kyc.screener` ∈ `log | simulated | vendor`) resolved by 01's config module and bound at the composition root, which also takes the `Clock`. This is not an `isLocal` branch and does not touch non-negotiable §9: production sets the value to `vendor`, and there is no test-only HTTP route — integration tests build the app with `buildApp({ clock, kycProvider, sanctionsScreener })` and hold the control handles directly.

### 6.7 Tipping-off, AML records, and merchant KYB

**Tipping-off.** A subject is never told they matched a sanctions list. Every sanctions-derived user-facing response carries the generic `unable_to_verify` message; the true `status_reason`, `matched_list`, and `matched_entry_id` are visible only with `kyc:review` scope and never appear in an event payload consumed by 09's notification fan-out.

**What 03 records so ongoing monitoring is possible** — and nothing more, because the monitoring itself is 06's async scorer:

- one `sanctions_screenings` row per counterparty per movement, carrying `ref_id`, `amount_cents`, `list_version`, `decision`, `score`, and latency;
- a complete, immutable `kyc_status_history` chain per subject;
- `aml_cases` opened on any confirmed hit, moved to `referred` when compliance takes it out of band, or `closed_no_action` by two agents;
- `sanctions.hit`, `sanctions.review_required`, and `aml.case_opened` events on the outbox.

03 does not evaluate thresholds, does not detect structuring, and does not file. The `amount_cents` column exists precisely so that whoever does never has to reconstruct it.

**Merchant KYB** is the same machine with `subject_type = 'merchant'`. 07 creates the merchant record and calls `submitKyb`, which writes the business CIP ciphertext plus one `kyb_beneficial_owners` row per owner ≥ 25% and per control person; a business with no control person is rejected at validation. Screening covers the legal entity **and every owner individually**: a hit on any owner rejects the merchant (T4), a fuzzy on any owner sends the merchant to `manual_review` with two required approvals (T5). The gate is identical — `requireKycApproved('mer_…')` — and 07 calls it before creating a payment intent and before every payout batch.

---

## 7. Events

All via `enqueueEvent(tx, { type, aggregateId, payload })` inside the transition's transaction. `aggregateId` is always the `subjectId`. Delivery is at-least-once; consumers dedupe on `event_id`. **No payload contains a name, DOB, address, ID number, document reference, or matched list entry.**

| Type | Payload | Emitted on | Consumers |
|---|---|---|---|
| `kyc.submitted` | `{ subjectType, attempt, providerName }` | T3 | 13 |
| `kyc.approved` | `{ subjectType, attempt, decidedBy: 'provider'\|'agent' }` | T6, T10 | 04 (unblock linking), 09 (notify), 07, 13 |
| `kyc.rejected` | `{ subjectType, attempt, reasonCode }` | T4, T7, T11, T16 | 09, 10, 13 |
| `kyc.review_required` | `{ subjectType, reviewKind, reviewId, slaDueAt }` | T5, T8, T9 | 10 (queue), 13 |
| `kyc.suspended` | `{ subjectType, reasonCode }` | T12, T13, T14 | 05 (compensate in-flight sagas), 10 (freeze decision), 02, 09, 13 |
| `kyc.reinstated` | `{ subjectType }` | T15 | 05, 10, 09, 13 |
| `sanctions.hit` | `{ context, screeningId, counterpartyKind, refId? }` | T4, T12 | 06, 10, 13 |
| `sanctions.review_required` | `{ context, screeningId, reviewId }` | T5, T13 | 10, 13 |
| `aml.case_opened` | `{ caseId, trigger, screeningId? }` | any `aml_cases` insert | 10, 13 |

A `clear` screening decision emits **no** event — at 400 TPS that is 800 events/s of nothing happening. The row is the record.

---

## 8. Failure modes

| Failure | Behaviour |
|---|---|
| Provider times out on `submit` | Application stays `unverified`, `503 kyc_provider_unavailable`, client retries. No `provider_ref` stored. |
| Provider times out on `poll` | Backoff on the 1st and 2nd, stay `pending`; the 3rd consecutive fires T9 → `manual_review`. Never auto-approve, never auto-reject. |
| Provider returns a verdict for an unknown `provider_ref` | Logged at `warn`, dropped, alarm. A verdict is not authority to create a subject. |
| Duplicate or out-of-order verdict | No-op via `verdictSeq <= provider_verdict_seq`; the unique index on `(provider_name, provider_ref)` prevents a second subject binding the same ref. |
| Screener times out, errors, or exceeds the 40 ms cap | `ScreeningUnavailableError` → `503 screening_unavailable`. Fail closed. Money does not move. |
| KMS unavailable | On write: `503 encryption_unavailable`, nothing stored — there is no plaintext fallback path in the code. On read: review and inline screening fail loudly, never degrading to "screen with an empty name". |
| AAD mismatch on decrypt | Hard error, alarm. This means a row was tampered with or copied. |
| Upload never started, or bytes landed but `complete` never called | Row swept to `abandoned` after 24 h; `submitApplication` refuses with `409 documents_incomplete`; any orphaned object is reaped by a lifecycle rule. |
| Object present but wrong size/type at `complete` | `409 upload_not_found_in_storage`; row abandoned; the S3 policy should have prevented it, and this catches a policy regression. |
| Concurrent verdict and agent decision | Both take `FOR UPDATE` on the profile row; the second re-checks legality and either applies or throws `InvalidKycTransitionError`. History stays a single chain — `from_status` of each row equals `to_status` of the previous. |
| Concurrent `approve` and `suspend` | Exactly one ordering commits; no interleaving reaches a state unreachable by some serial order. Tested with `Promise.all`. |
| Gate reads `approved` while a suspend commits | If the gate ran with `tx` under `SERIALIZABLE`, SSI aborts one and 01's retry replays. Without `tx` this is a real TOCTOU window — which is why passing `tx` is mandatory and audited. |
| Two agents vote simultaneously on a 2-approval review | Both votes insert (distinct PKs); the review row is locked `FOR UPDATE` so exactly one transition fires. |
| Same agent votes twice | `409 duplicate_agent_vote` from the PK. Four-eyes cannot be defeated by retrying. |
| List refresh mid-sweep, second refresh arrives | The sweep is keyed on the current version each batch; it converges on the newest version and re-runs are harmless. |
| `TestClock` bound in a non-test process | Composition root asserts `SystemClock` unless a clock is explicitly injected; lint bans `TestClock` imports outside `*.test.ts`. |
| Log leakage of a CIP field | Caught by the canary test in §9, which is the only mechanism that actually verifies this class of bug. |

---

## 9. Test plan

Vitest, TDD, integration tests against the live Compose stack (Postgres `55433`, LocalStack `54567` with `s3` + `kms`, Redis `56380`). Simulators are wired through `buildApp`, never mocked.

**State machine and the gate**
- `every legal transition applies and writes exactly one history row` (table-driven over T1–T17) · `every illegal transition throws InvalidKycTransitionError and writes nothing` (full cartesian product minus the legal set).
- `history forms an unbroken chain` — `from_status[n] === to_status[n-1]` over 6 transitions · `kyc_status_history rejects UPDATE and DELETE`.
- `requireKycApproved returns only for approved` (one case per status, plus missing row) · `throws kyc_rejected / kyc_suspended / kyc_required with the right code and status`.
- `propagates a DB error rather than allowing the movement` — kill the connection mid-call, assert throw · `requireAllKycApproved throws deterministically on the lowest sorted failing id`.
- `both counterparties are gated` — approved sender, unverified recipient → `recipient_kyc_required`.

**Concurrency (`Promise.all`, genuinely concurrent)**
- `concurrent approve and suspend leave a consistent chain` — `Promise.all([decideReview(approve), suspendSubject()])`; assert one 2xx path, a single-chain history, no duplicate `kyc.approved`.
- `concurrent provider verdicts apply once` — `Promise.all` of two identical `applyProviderVerdict`; exactly one history row, one event.
- `gate inside a SERIALIZABLE transaction serializes against suspend` — `Promise.all([txThatGatesThenInsertsMarker(), suspendSubject()])`; either the marker exists and the suspend follows, or the transaction aborted with `40001`. Uses a local marker table so the test does not wait on 02.
- `two agents voting simultaneously produce one transition` — `Promise.all` of two `decideReview` calls on a 2-approval review.
- `same agent voting twice concurrently yields one vote and one 409`.
- `concurrent document-slot requests` — `Promise.all` of two `POST /v1/kyc/documents` for the same `docType`; one `201`, one `409 document_slot_taken`.

**KycProvider simulator — all four drivable outcomes**
- `program approve → approved, kyc.approved enqueued once` · `program reject → rejected with the provider's reason code, user-facing message generic`.
- `program manual_review → manual_review, review opened with required_approvals=1, subject may re-upload only the requested docType`.
- `program timeout → three polls then manual_review, never approved or rejected` · `program timeout onSubmit → 503, no provider_ref stored, still unverified`.
- `a 72-hour manual review resolves in milliseconds` — `TestClock.advance(72h)` with `resolveAfterMs`; assert the test's own wall-clock duration is under a second.
- `out-of-order verdict with a lower verdictSeq is a no-op`.

**SanctionsScreener simulator — all three drivable outcomes**
- `clear at onboarding → pending then approved` · `hit at onboarding → rejected, aml_case opened, sanctions.hit emitted, response body names no list`.
- `fuzzy at onboarding → manual_review with required_approvals=2; one vote does not decide it`.
- `hit on an approved subject at list refresh → suspended, review opened, kyc.suspended emitted`.
- `screener timeout → ScreeningUnavailableError → 503, and no clear-decision evidence is written`.

**Screening on every movement**
- `screenMovement writes one row per counterparty and persist(tx) commits them with the caller's transaction`; `a rolled-back caller transaction leaves no clear-decision evidence` — evidence and entries share a fate.
- `a blocked movement persists its evidence even though the caller never opened a transaction`.
- `evidence completeness invariant` — drive 50 movements through a stand-in poster; every `ref_id` with entries has a screening row per counterparty. 13 later generalizes this.
- `cached path does no decrypt and no screener call` (assert `screener.callCount === 0`) · `list-version bump forces an inline screen on the next movement`.
- `screenMovement p99 under 50 ms over 200 sequential calls on the cached path`.

**CIP, encryption, and documents**
- `ciphertext does not contain the plaintext` · `AAD tamper (row copied to another subject_id) fails to decrypt` · `KMS unavailable → 503, nothing written`.
- `duplicate government id across subjects → 422 duplicate_government_id`; the same subject re-submitting on attempt 2 supersedes and succeeds.
- **`log canary`** — seed CIP with sentinels (`ZZCANARYNAMEZZ`, a sentinel SSN and DOB), run the whole onboarding suite with log capture, assert no sentinel reaches any log line, event payload, or response body.
- `schema allow-list test` — every text column in 03's tables is on the declared non-PII list.
- `presigned POST rejects an oversized upload at S3` (real LocalStack, 16 MB, `EntityTooLarge`) · `rejects a disallowed content type` · `rejects an upload without SSE-KMS headers`.
- `complete verifies HeadObject and records size and checksum` · `abandoned sweep after 24h on TestClock frees the slot` · `bucket has versioning, object lock, and the three-stage lifecycle`.

**KYB and events**
- `merchant with a clear entity and clear owners reaches approved and 07's gate passes` · `hit on one beneficial owner rejects the merchant`.
- `fuzzy on one owner opens a 2-approval review` · `business with no control person fails validation`.
- `each transition enqueues exactly the events in §7, inside the transaction` · `a clear screening emits nothing`.
- `no event payload contains a name, DOB, or matched list entry` — schema assertion over captured payloads.

---

## 10. Definition of done

- `requireKycApproved` exists, is exported from `@app/kyc`, throws the three documented codes, and 02/04/05/07 have no other way to check identity.
- Both counterparties of every movement are gated; the recipient-side code `recipient_kyc_required` is reachable in a test.
- The state machine matches §6.2 transition for transition, with a passing illegal-transition test for every non-listed pair.
- `KycProvider` ships with `Log` and `Simulated`; the simulator is drivable into approve, reject, pend-for-review, and timeout, and a 72-hour review resolves in a millisecond test on `TestClock`.
- `SanctionsScreener` ships with `Log` and `Simulated`; drivable into clear, hit, and fuzzy-hit-requiring-review; the Log impl logs fingerprints, never names.
- `screenMovement` is the single call site for movement screening, its `persist(tx)` contract is documented in this spec and exercised by the evidence-completeness test, and its cached path does no vendor call.
- CIP is KMS-envelope-encrypted with per-row AAD; the schema allow-list test passes; the log canary test passes.
- Documents upload by presigned POST with size, type, and SSE-KMS enforced by policy; no document byte transits the service; lifecycle and Object Lock are asserted against LocalStack.
- KYB runs the same machine; 07 can gate a payment intent on `requireKycApproved('mer_…')`.
- `aml_cases`, `kyc_status_history`, and `sanctions_screenings` give a complete evidence trail with no plaintext PII in any of them.
- `@app/clock` is published and importable by 04.
- Every concurrency claim in §8 has a `Promise.all` test.
- F1 and N9's KYC/AML half are demonstrably enforced: a test proves a transfer cannot complete for a non-approved subject, and a test proves a sanctioned counterparty blocks a movement.

---

## 11. Open questions for the plan

1. **Does 01 own the `users` table?** This spec assumes 01 creates `users(id usr_*, handle, phone, email, created_at)` for auth and `Principal`, and that 03 owns only `kyc_profiles` keyed by that id — so `POST /v1/users` (03's route) writes 01's table. If 01's spec does not define `users`, 03's first migration creates it and 01 imports. Settle before either split's plan; it is one migration either way.
2. **Sanctions list ingestion.** v1's `SimulatedSanctionsScreener` matches against an in-memory fixture list and a `sanctions_list_versions` row. Should the plan also build a real OFAC SDN XML parser behind the same interface, or is that a `vendor` implementation left unwritten until there is a vendor?
3. **Where the SAR filing workflow lands.** Requirements §9 names "ongoing AML transaction monitoring with a SAR filing workflow", but manifest §3 gives it to no split — 06 is fraud rules, 10 is disputes. This spec takes the evidence half (records, cases, events) and leaves monitoring rules to 06's async scorer and filing out of scope. If a filing workflow is actually wanted in v1, it needs an owner named before planning, and it is not 03.
