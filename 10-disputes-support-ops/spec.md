# Split 10 — Disputes & Support Ops

**Requirements owned:** F12 (dispute a transaction, freeze an account, reverse/refund a payment), M9 (corrections, reversals, disputes).
**Depends on:** 02 (`postEntries`, `getBalance`, `accounts`, `ledger_entries`), 05 (chargebacks arrive through `POST /webhooks/card-network`; saga state a freeze must read), 07 (the merchant payments and payouts being reversed), 01 (`Money`, `withTransaction`, `enqueueEvent`, `Principal`, `idempotent()`).
**Consumed by:** 06 (the async scorer calls this split's freeze primitive — there is no second one), 09 (dispute and reversal events fan out as notifications and reindex history), 11 (suspense positions and reversal entries appear in reconciliation), 13 (audits the audit store).

---

## 1. Purpose

This split is where the ledger is allowed to be wrong and then made right without ever being edited. Every correction — a refund, an agent reversal, a network chargeback, a write-off — is the same construction: a new balanced group of entries mirroring an existing group and carrying `reverses_ref_id` back to it. Nothing is updated. Nothing is deleted.

That construction is only trustworthy if the surrounding controls are real: two humans on a large reversal, one freeze mechanism rather than two, and an audit trail that survives the compromise of the thing it audits. Those controls are the rest of this split.

---

## 2. Scope

### In scope

- **Reversing-entry construction** — `full_reversal`, `partial_reversal`, `representment_restore`, `suspense_write_off`. Four shapes, all derived from an existing `ref_id`. No fifth.
- **`reverses_ref_id`** on `ledger_entries` (additive migration this split contributes) and the as-of query it makes answerable.
- **Dispute lifecycle** for both sources: customer-initiated (`POST /v1/disputes`) and network-initiated (chargeback via 05's webhook). One table, one transition table, one deadline sweeper.
- **Representment** — exactly one round. Evidence assembly, submission before `respond_by_at`, and the restore posting when it succeeds.
- **`suspense` positions** — the account that absorbs a clawback the counterparty balance cannot cover, and the write-off that closes it.
- **The account freeze primitive** — `account_freezes`, `accounts.status`, the DB-level guard, `assertNotFrozen`. 06's async scorer calls this and only this.
- **Four-eyes approval** on high-value and loss-bearing reversals, enforced by table constraints, not by a service check.
- **The immutable audit store** — `audit.support_actions`, hash-chained, INSERT-only for the application role, exported to Object-Locked S3.
- **Agent authorization** — the `support:*` scopes and the proof that no scope permits an arbitrary ledger entry.

### Out of scope (and which split owns it instead)

| Excluded | Owner |
|---|---|
| The `POST /webhooks/card-network` route, signature verification, provider-event-ID idempotency, and provider-ref → `ref_id` resolution. This split registers `ingestChargeback` as a handler behind it. | 05 |
| `postEntries`, `placeHold`, `settleHold`, `releaseHold`, `getBalance`, the `SERIALIZABLE` + sorted-`FOR UPDATE` write path, the balanced-legs and no-mutation constraints on `ledger_entries`. | 02 |
| Merchant payout batching and the ordinary (non-disputed) refund of a merchant payment. This split reverses what 07 posted; it does not own 07's happy path. | 07 |
| The fraud rules and the scoring that *decides* to freeze. This split owns the freeze's mechanism, not its trigger. | 06 |
| The finance-ops break queue UI and the nightly settlement match. This split emits `suspense.position_opened`; 11 surfaces it. | 11 |
| Notification delivery and history reindexing off dispute events. | 09 |
| Correlation-ID propagation, end-to-end tracing, the degradation ladder, and the cross-split audit of claimed requirements. This split writes audit records; 13 verifies the store's properties hold system-wide. | 13 |
| **Reg E provisional credit** (crediting a disputing customer within 10 business days pending investigation). Not built. **Upgrade trigger:** legal confirms Reg E liability, or the first regulator inquiry. The construction already exists — `full_reversal` at `open`, `representment_restore` on denial — so this is a policy addition, not a redesign. | — |
| **Second-round chargeback arbitration / pre-arbitration.** One representment round only. **Upgrade trigger:** the representment win rate justifies the arbitration fee. A second round adds two states and no new mechanism. | — |

---

## 3. Data model

All tables live in the `public` schema except `audit.*`. IDs follow §5.1's convention: `dsp_*` dispute, `rvr_*` reversal request, `frz_*` freeze, `spn_*` suspense position, `evd_*` evidence, `agt_*` agent principal.

### 3.1 Additive migration to 02's ledger

```sql
-- infra/migrations/0100_ledger_reverses_ref.sql
ALTER TABLE ledger_entries ADD COLUMN reverses_ref_id text;

-- Denormalised onto every leg so the linkage survives partition pruning: a reversal
-- posted in September sits in a different monthly partition from its July original.
CREATE INDEX ledger_entries_reverses_ref
  ON ledger_entries (reverses_ref_id) WHERE reverses_ref_id IS NOT NULL;
CREATE INDEX ledger_entries_account_time
  ON ledger_entries (account_id, created_at);   -- the as-of query, §6.9
```

Every leg of a reversing group carries the same `reverses_ref_id`; mixed values are a bug. Enforced in `planReversal`, not in the database — a cross-row check on a 14.6-billion-row partitioned table costs more than it is worth, and exactly one code path constructs the legs (§6.10). **Upgrade trigger:** a second posting path is introduced.

### 3.2 The freeze guard

```sql
-- infra/migrations/0101_freeze_guard.sql
CREATE OR REPLACE FUNCTION ledger_freeze_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.direction = 'debit'
     AND NEW.reverses_ref_id IS NULL
     AND EXISTS (SELECT 1 FROM accounts a
                  WHERE a.id = NEW.account_id AND a.status = 'frozen')
  THEN
    RAISE EXCEPTION 'account % is frozen', NEW.account_id USING ERRCODE = '55006';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER ledger_entries_freeze_guard
  BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_freeze_guard();
```

A `BEFORE INSERT … FOR EACH ROW` trigger on a partitioned parent propagates to existing and future partitions. The `accounts` lookup hits a row the caller already holds under `FOR UPDATE` — a buffer-cache hit, not IO.

The bypass is principled rather than a flag: **a leg carrying `reverses_ref_id` is by definition a platform correction, and a freeze must never block the platform from correcting itself.** A user-initiated debit never carries one. This is why `postEntries` needs no new parameter; its signature is fixed and stays fixed.

### 3.3 Disputes

```sql
CREATE TYPE dispute_source AS ENUM ('customer', 'network');
CREATE TYPE dispute_status AS ENUM
  ('open', 'under_review', 'evidence_submitted', 'won', 'lost', 'closed');
CREATE TYPE dispute_resolution AS ENUM
  ('reversed_full', 'reversed_partial', 'denied', 'withdrawn',
   'response_window_expired', 'network_upheld', 'network_reversed');

CREATE TABLE disputes (
  id                  text PRIMARY KEY CHECK (id ~ '^dsp_[0-9a-z]{12}$'),
  source              dispute_source NOT NULL,
  status              dispute_status NOT NULL DEFAULT 'open',
  resolution          dispute_resolution,
  claimant_user_id    text,
  subject_ref_id      text NOT NULL,
  subject_txn_id      text NOT NULL,
  subject_account_id  text NOT NULL,
  amount_cents        bigint NOT NULL CHECK (amount_cents > 0),
  currency            char(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  reason_code         text NOT NULL,
  reason_text         text,
  network_case_id     text,
  network_reason_code text,
  respond_by_at       timestamptz,
  assigned_agent_id   text,
  opened_at           timestamptz NOT NULL DEFAULT now(),
  resolved_at         timestamptz,
  closed_at           timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT disputes_network_shape CHECK (
    source <> 'network'
    OR (network_case_id IS NOT NULL AND network_reason_code IS NOT NULL
        AND respond_by_at IS NOT NULL)),
  CONSTRAINT disputes_customer_shape CHECK (
    source <> 'customer' OR claimant_user_id IS NOT NULL),
  CONSTRAINT disputes_resolution_shape CHECK (
    (status IN ('won', 'lost', 'closed')) = (resolution IS NOT NULL)),
  CONSTRAINT disputes_closed_shape CHECK (
    (status = 'closed') = (closed_at IS NOT NULL))
);

-- One live customer dispute per (transaction, claimant). Makes POST /v1/disputes
-- naturally idempotent without an Idempotency-Key header.
CREATE UNIQUE INDEX disputes_one_live_customer_claim
  ON disputes (subject_ref_id, claimant_user_id)
  WHERE source = 'customer' AND status <> 'closed';

-- The network never sends the same case twice; if it does, we treat it as a resend.
CREATE UNIQUE INDEX disputes_network_case_uniq
  ON disputes (network_case_id) WHERE network_case_id IS NOT NULL;
CREATE INDEX disputes_deadline_sweep ON disputes (respond_by_at)
  WHERE source = 'network' AND status IN ('open', 'under_review');
CREATE INDEX disputes_agent_queue   ON disputes (status, assigned_agent_id, opened_at DESC);
CREATE INDEX disputes_by_subject    ON disputes (subject_ref_id);
CREATE INDEX disputes_by_claimant   ON disputes (claimant_user_id, opened_at DESC);
```

```sql
CREATE TABLE dispute_transitions (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  dispute_id   text NOT NULL REFERENCES disputes(id),
  from_status  dispute_status,
  to_status    dispute_status NOT NULL,
  actor_kind   text NOT NULL CHECK (actor_kind IN ('user', 'agent', 'system')),
  actor_id     text NOT NULL,
  reason_code  text NOT NULL,
  reason_text  text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispute_transitions_by_dispute ON dispute_transitions (dispute_id, id);
```

`dispute_transitions` exists alongside the audit store because the application role can read it; it cannot read `audit.support_actions` at all (§3.7). That is the point of the audit store, and why the product needs its own readable history.

```sql
CREATE TABLE dispute_evidence (
  id                text PRIMARY KEY CHECK (id ~ '^evd_'),
  dispute_id        text NOT NULL REFERENCES disputes(id),
  submitted_by_kind text NOT NULL CHECK (submitted_by_kind IN ('user', 'agent')),
  submitted_by_id   text NOT NULL,
  s3_key            text NOT NULL,
  content_type      text NOT NULL,
  byte_size         bigint NOT NULL CHECK (byte_size > 0 AND byte_size <= 10485760),
  sha256            char(64) NOT NULL,
  note              text,
  submitted_to_network_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispute_evidence_by_dispute ON dispute_evidence (dispute_id, created_at);
```

### 3.4 Reversal requests — where four-eyes lives

```sql
CREATE TYPE reversal_shape AS ENUM
  ('full_reversal', 'partial_reversal', 'representment_restore', 'suspense_write_off');
CREATE TYPE reversal_status AS ENUM
  ('pending_approval', 'approved', 'executed', 'rejected', 'expired');

CREATE TABLE reversal_requests (
  id                    text PRIMARY KEY CHECK (id ~ '^rvr_'),
  shape                 reversal_shape NOT NULL,
  status                reversal_status NOT NULL DEFAULT 'pending_approval',
  original_ref_id       text,
  suspense_position_id  text,
  dispute_id            text REFERENCES disputes(id),
  amount_cents          bigint NOT NULL CHECK (amount_cents > 0),
  requires_approval     boolean NOT NULL,
  requested_by_agent_id text NOT NULL,
  requested_by_scopes   text[] NOT NULL,
  requested_at          timestamptz NOT NULL DEFAULT now(),
  approved_by_agent_id  text,
  approved_at           timestamptz,
  rejected_reason       text,
  executed_ref_id       text,
  executed_at           timestamptz,
  expires_at            timestamptz NOT NULL,
  reason_code           text NOT NULL,
  reason_text           text,
  -- (1) An agent can never approve their own request. Storage-layer, not service-layer.
  CONSTRAINT rvr_no_self_approval CHECK (
    approved_by_agent_id IS NULL OR approved_by_agent_id <> requested_by_agent_id),
  -- (2) A request that required approval cannot reach 'executed' without an approver.
  --     requires_approval is frozen at request time, so the threshold cannot be
  --     lowered after the fact to slip a request through.
  CONSTRAINT rvr_four_eyes CHECK (
    status <> 'executed' OR requires_approval = false
    OR approved_by_agent_id IS NOT NULL),
  CONSTRAINT rvr_executed_shape CHECK ((status = 'executed') = (executed_ref_id IS NOT NULL)),
  CONSTRAINT rvr_approved_shape CHECK ((approved_by_agent_id IS NULL) = (approved_at IS NULL)),
  CONSTRAINT rvr_rejected_shape CHECK ((status = 'rejected') = (rejected_reason IS NOT NULL)),
  CONSTRAINT rvr_target_shape CHECK (
    CASE shape
      WHEN 'suspense_write_off'
        THEN suspense_position_id IS NOT NULL AND original_ref_id IS NULL
      ELSE original_ref_id IS NOT NULL AND suspense_position_id IS NULL
    END)
);

-- A request executes at most once. This is the "reversal attempted twice" backstop
-- that survives even a bug in executeReversal's state check.
CREATE UNIQUE INDEX rvr_executed_ref_uniq
  ON reversal_requests (executed_ref_id) WHERE executed_ref_id IS NOT NULL;
CREATE INDEX rvr_pending_sweep ON reversal_requests (expires_at)
  WHERE status IN ('pending_approval', 'approved');
CREATE INDEX rvr_by_original ON reversal_requests (original_ref_id)
  WHERE original_ref_id IS NOT NULL;
CREATE INDEX rvr_by_dispute  ON reversal_requests (dispute_id);
CREATE INDEX rvr_approval_queue ON reversal_requests (status, requested_at DESC);
```

### 3.5 Account freezes

```sql
CREATE TABLE account_freezes (
  id                text PRIMARY KEY CHECK (id ~ '^frz_'),
  account_id        text NOT NULL,
  user_id           text NOT NULL,
  origin            text NOT NULL CHECK (origin IN ('risk', 'agent', 'legal', 'dispute')),
  actor_kind        text NOT NULL CHECK (actor_kind IN ('agent', 'system')),
  actor_id          text NOT NULL,
  reason_code       text NOT NULL,
  reason_text       text,
  inflight_saga_ids text[] NOT NULL DEFAULT '{}',
  applied_at        timestamptz NOT NULL DEFAULT now(),
  released_at       timestamptz,
  released_by_agent_id          text,
  released_approved_by_agent_id text,
  release_reason_code           text,
  CONSTRAINT frz_release_shape CHECK (
    (released_at IS NULL) = (released_by_agent_id IS NULL)),
  -- A risk-origin freeze cannot be lifted by one agent. A single compromised support
  -- account otherwise unwinds the entire async fraud control (M5) in one call.
  CONSTRAINT frz_risk_release_four_eyes CHECK (
    released_at IS NULL OR origin <> 'risk'
    OR (released_approved_by_agent_id IS NOT NULL
        AND released_approved_by_agent_id <> released_by_agent_id))
);
CREATE INDEX account_freezes_active  ON account_freezes (account_id) WHERE released_at IS NULL;
CREATE INDEX account_freezes_by_user ON account_freezes (user_id, applied_at DESC);
```

**Freezes stack.** `accounts.status = 'frozen'` iff at least one row with `released_at IS NULL` exists for that account. A risk freeze and a legal freeze are independent facts; releasing one must not release the other. `releaseFreeze` clears exactly one row and recomputes `accounts.status` in the same transaction.

### 3.6 Suspense positions

```sql
CREATE TABLE suspense_positions (
  id                   text PRIMARY KEY CHECK (id ~ '^spn_'),
  opened_by_ref_id     text NOT NULL,
  original_ref_id      text NOT NULL,
  dispute_id           text REFERENCES disputes(id),
  shortfall_account_id text NOT NULL,
  suspense_account_id  text NOT NULL,
  amount_cents         bigint NOT NULL CHECK (amount_cents > 0),
  status               text NOT NULL DEFAULT 'open'
                         CHECK (status IN ('open', 'written_off')),
  opened_at            timestamptz NOT NULL DEFAULT now(),
  resolved_ref_id      text,
  resolved_at          timestamptz,
  CONSTRAINT spn_resolved_shape CHECK ((status = 'written_off') = (resolved_ref_id IS NOT NULL))
);
CREATE UNIQUE INDEX suspense_positions_by_opening_ref ON suspense_positions (opened_by_ref_id);
CREATE INDEX suspense_positions_open ON suspense_positions (opened_at) WHERE status = 'open';
CREATE INDEX suspense_positions_by_shortfall ON suspense_positions (shortfall_account_id);
```

### 3.7 The immutable audit store

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA audit;

CREATE TABLE audit.support_actions (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_key      text NOT NULL,
  chain_seq      bigint NOT NULL,
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  correlation_id text NOT NULL,
  actor_kind     text NOT NULL CHECK (actor_kind IN ('agent', 'system', 'user')),
  actor_id       text NOT NULL,
  actor_scopes   text[] NOT NULL,
  actor_ip       inet,
  action         text NOT NULL,
  subject_kind   text NOT NULL,
  subject_id     text NOT NULL,
  before_json    jsonb,
  after_json     jsonb,
  reason_code    text,
  reason_text    text,
  prev_hash      char(64) NOT NULL,
  record_hash    char(64) NOT NULL,
  CONSTRAINT support_actions_chain_uniq UNIQUE (chain_key, chain_seq)
);
CREATE INDEX support_actions_by_subject ON audit.support_actions (subject_kind, subject_id, occurred_at DESC);
CREATE INDEX support_actions_by_actor   ON audit.support_actions (actor_id, occurred_at DESC);
CREATE INDEX support_actions_by_time    ON audit.support_actions (occurred_at DESC);
```

**No foreign keys.** `subject_id`, `actor_id`, and every id inside `before_json`/`after_json` are opaque text. An audit record must survive the cold-archive and detach of the ledger partition it describes (requirements §4.3: months archived to S3 as Parquet). A `REFERENCES ledger_entries` makes the audit store a hostage of the retention policy.

```sql
-- audit.canonical(r) is an IMMUTABLE SQL function returning jsonb_build_object over every
-- column except id/prev_hash/record_hash, with occurred_at rendered as UTC ISO-8601 — a
-- byte-stable serialisation the verifier can reproduce years later.

-- SECURITY DEFINER: runs as the table owner, so it reads the previous record even though
-- the calling role holds INSERT and nothing else. The application therefore cannot
-- influence chain_seq, prev_hash, or record_hash — it supplies only the payload.
CREATE FUNCTION audit.chain_link() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = audit, pg_catalog AS $$
DECLARE prev RECORD;
BEGIN
  SELECT a.chain_seq, a.record_hash INTO prev FROM audit.support_actions a
   WHERE a.chain_key = NEW.chain_key ORDER BY a.chain_seq DESC LIMIT 1;
  NEW.chain_seq   := COALESCE(prev.chain_seq, 0) + 1;
  NEW.prev_hash   := COALESCE(prev.record_hash, repeat('0', 64));
  NEW.record_hash := encode(digest(NEW.prev_hash || audit.canonical(NEW), 'sha256'), 'hex');
  RETURN NEW;
END $$;
CREATE TRIGGER support_actions_chain BEFORE INSERT ON audit.support_actions
  FOR EACH ROW EXECUTE FUNCTION audit.chain_link();

CREATE FUNCTION audit.reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit.support_actions is append-only (attempted %)', TG_OP
    USING ERRCODE = '55006';
END $$;

-- Triggers, not RULEs. `DO INSTEAD NOTHING` swallows the write and reports success; an
-- audit store that lies about accepting a DELETE is worse than no store at all.
CREATE TRIGGER support_actions_no_update BEFORE UPDATE ON audit.support_actions
  FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();
CREATE TRIGGER support_actions_no_delete BEFORE DELETE ON audit.support_actions
  FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();
CREATE TRIGGER support_actions_no_truncate BEFORE TRUNCATE ON audit.support_actions
  FOR EACH STATEMENT EXECUTE FUNCTION audit.reject_mutation();

REVOKE ALL ON audit.support_actions FROM PUBLIC;
GRANT USAGE  ON SCHEMA audit TO wallet_app, wallet_audit_reader;
GRANT INSERT ON audit.support_actions TO wallet_app;           -- INSERT only
GRANT SELECT ON audit.support_actions TO wallet_audit_reader;  -- SELECT only
```

`chain_key` is the `actor_id`, so contention is one agent's own action rate. A unique violation on `(chain_key, chain_seq)` happens only when one agent's two requests commit simultaneously; the handler retries once. A globally-keyed chain would serialise every support action in the system through one row.

**"Independent" means five concrete things:** a separate schema; an application role holding `INSERT` and nothing else; hashes the application cannot compute or supply; no foreign key into `public`; and an hourly NDJSON export to an Object-Locked S3 prefix (`SUPPORT_AUDIT_EXPORT_BUCKET`, compliance-mode retention as deployment config), read through `wallet_audit_reader`. **Deliberate simplification:** the record is written in the *same* Postgres transaction as the action, so it is the same database — atomicity is worth more than physical separation while the S3 copy exists. **Upgrade trigger:** a compliance requirement for a separately-credentialed audit database, which costs atomicity and buys an audit outbox.

---

## 4. Public interface

Package `@app/support-ops`. Service `services/support`. `Money` is 01's branded integer-cents type; `Tx` is the handle `withTransaction` yields.

### 4.1 Reversals

```ts
export type ReversalShape =
  | 'full_reversal' | 'partial_reversal' | 'representment_restore' | 'suspense_write_off';

export interface ReversalLeg {
  readonly accountId: string;
  readonly direction: 'debit' | 'credit';
  readonly amountCents: Money;
}

export interface ReversalPlan {
  readonly shape: ReversalShape;
  readonly originalRefId: string | null;
  readonly reversalRefId: string;
  readonly legs: readonly ReversalLeg[];
  readonly shortfall:
    { readonly shortfallAccountId: string; readonly suspenseAccountId: string;
      readonly amountCents: Money } | null;
  readonly requiresApproval: boolean;
}

/** Derives the legs. Pure with respect to the ledger — reads, never writes. */
export function planReversal(tx: Tx, input: {
  shape: Exclude<ReversalShape, 'suspense_write_off'>;
  originalRefId: string;
  amountCents?: Money;                 // partial_reversal only; defaults to the full amount
}): Promise<ReversalPlan>;

export function requestReversal(tx: Tx, principal: Principal, input: {
  shape: ReversalShape; originalRefId?: string; suspensePositionId?: string;
  amountCents?: Money; disputeId?: string;
  reasonCode: ReversalReasonCode; reasonText?: string;
}): Promise<ReversalRequest>;

export function approveReversal(tx: Tx, p: Principal, requestId: string): Promise<ReversalRequest>;
export function rejectReversal(tx: Tx, p: Principal, requestId: string, reason: string):
  Promise<ReversalRequest>;

/**
 * The ONLY function in the codebase that posts a reversing group. Reads the request
 * FOR UPDATE, asserts status ∈ {'approved'} ∪ ({'pending_approval'} if !requiresApproval),
 * re-plans against current balances, posts, and marks the request executed.
 */
export function executeReversal(tx: Tx, requestId: string):
  Promise<{ reversalRefId: string; suspensePositionId: string | null }>;

/** Sweeps pending_approval / approved requests past expires_at to 'expired'. Idempotent. */
export function sweepReversalApprovals(now: Date): Promise<{ expired: number }>;
```

### 4.2 Disputes

```ts
export function openCustomerDispute(tx: Tx, p: Principal, input: {
  refId: string; reasonCode: DisputeReasonCode; reasonText?: string;
}): Promise<Dispute>;

export interface CardNetworkChargebackEvent {
  readonly providerEventId: string;
  readonly networkCaseId: string;
  readonly originalRefId: string;      // resolved by 05 from the provider's own reference
  readonly amountCents: Money;
  readonly networkReasonCode: string;
  readonly respondByAt: string | null; // ISO; null ⇒ receivedAt + CHARGEBACK_DEFAULT_RESPONSE_DAYS
  readonly receivedAt: string;
}

/** Registered by services/support; invoked by 05's webhook handler after signature
 *  verification and provider-event-ID dedupe, inside 05's withTransaction. */
export function ingestChargeback(tx: Tx, event: CardNetworkChargebackEvent): Promise<Dispute>;

/** The network's verdict on a submitted representment. Also delivered via 05's webhook. */
export function ingestChargebackOutcome(tx: Tx, event: {
  providerEventId: string; networkCaseId: string; outcome: 'reversed' | 'upheld';
}): Promise<Dispute>;

export function transitionDispute(tx: Tx, actor: SupportActor, disputeId: string,
  to: DisputeStatus, input: { reasonCode: string; reasonText?: string }): Promise<Dispute>;
export function assignDispute(tx: Tx, p: Principal, disputeId: string, agentId: string):
  Promise<Dispute>;
export function attachEvidence(tx: Tx, actor: SupportActor, disputeId: string, artifact: {
  s3Key: string; contentType: string; byteSize: number; sha256: string; note?: string;
}): Promise<DisputeEvidence>;
export function submitRepresentment(tx: Tx, p: Principal, disputeId: string): Promise<Dispute>;

/** Runs every 60 s. Transitions network disputes past respond_by_at to 'lost'. Idempotent. */
export function sweepDisputeDeadlines(now: Date): Promise<{ expired: number; warned: number }>;
```

### 4.3 Freeze — the one primitive

```ts
export type FreezeOrigin = 'risk' | 'agent' | 'legal' | 'dispute';
export type FreezeActor =
  | { kind: 'agent'; principal: Principal }
  | { kind: 'system'; serviceId: string };   // 06's async scorer arrives here

export function freezeAccount(tx: Tx, actor: FreezeActor, input: {
  accountId: string; origin: FreezeOrigin; reasonCode: string; reasonText?: string;
}): Promise<Freeze>;

export function releaseFreeze(tx: Tx, p: Principal, freezeId: string, input: {
  reasonCode: string;
  approvedByAgentId?: string;          // required when the freeze's origin is 'risk'
}): Promise<Freeze>;

/** Throws AccountFrozenError. Called by every user-initiated money-moving path. */
export function assertNotFrozen(tx: Tx, accountId: string): Promise<void>;
export function assertNoneFrozen(tx: Tx, accountIds: readonly string[]): Promise<void>;
export function listFreezes(accountId: string, opts?: { activeOnly?: boolean }): Promise<Freeze[]>;
```

### 4.4 Audit and the auditor's query

```ts
export interface AuditRecordInput {
  correlationId: string;
  actorKind: 'agent' | 'system' | 'user';
  actorId: string;
  actorScopes: readonly string[];
  actorIp?: string;
  action: SupportAction;
  subjectKind: 'dispute' | 'reversal_request' | 'freeze' | 'suspense_position' | 'account';
  subjectId: string;
  before: unknown | null;
  after: unknown | null;
  reasonCode?: string;
  reasonText?: string;
}

/** Same transaction as the action it records. Never called conditionally. */
export function writeAudit(tx: Tx, rec: AuditRecordInput): Promise<void>;

/** Uses the wallet_audit_reader pool. Recomputes the chain; reports the first break. */
export function verifyAuditChain(chainKey: string, opts?: { from?: Date; to?: Date }):
  Promise<{ ok: boolean; checked: number; brokenAtSeq: bigint | null }>;

/** M9's auditor answer: "what did you think was true on the 14th". */
export function getBalanceAsOf(accountId: string, asOf: Date):
  Promise<{ balanceCents: Money; entryCount: number; asOf: Date }>;

/** "…and when did you learn otherwise". */
export function getCorrectionHistory(refId: string): Promise<Array<{
  reversalRefId: string; shape: ReversalShape; amountCents: Money;
  postedAt: Date; reasonCode: string; disputeId: string | null;
}>>;
```

### 4.5 Consumed from other splits

| Symbol | Owner | Use |
|---|---|---|
| `postEntries(tx, { refId, legs })` | 02 | posts every reversing group |
| `getBalance(accountId)` | 02 | coverage check before a clawback |
| `withTransaction`, `enqueueEvent`, `Money`, `Principal`, `idempotent()` | 01 | everywhere |
| `listActiveSagasForAccount(tx, accountId): Promise<Array<{ sagaId, state, amountCents }>>` | 05 | snapshotted onto the freeze record. **Pinned here; 05's spec must export it.** |
| `resolveMerchantPayoutAccount(merchantId)` | 07 | the clawback target for a merchant-payment reversal |

---

## 5. HTTP surface

Both routers are served by `services/support`. All responses use 01's error envelope `{ error: { code, message, details? } }`.

Codes shared by every endpoint below: `401 unauthenticated`, `403 forbidden_scope`, `404 not_found`, `422 validation_failed`, `429 rate_limited`, `500 internal_error`.

### 5.1 Customer surface — `/v1/disputes`

Authenticated as the wallet user. No `Idempotency-Key`: dispute creation moves no money, and `disputes_one_live_customer_claim` makes a repeat call return the existing dispute.

| Method & path | Request | Response | Errors |
|---|---|---|---|
| `POST /v1/disputes` | `{ refId, reasonCode, reasonText? }` | `201 { disputeId, status, subjectRefId, amountCents, openedAt }` — `200` with the existing dispute on repeat | `403 not_your_transaction`, `404 transaction_not_found`, `409 dispute_window_expired`, `409 already_reversed`, `422 invalid_reason_code` |
| `GET /v1/disputes` | `?status=&cursor=&limit=` | `200 { disputes: [...], nextCursor }` | — |
| `GET /v1/disputes/:id` | — | `200 { disputeId, status, resolution, amountCents, reasonCode, evidence: [...], transitions: [...] }` | `403 not_your_dispute` |
| `POST /v1/disputes/:id/evidence` | `{ contentType, byteSize, sha256, note? }` | `201 { evidenceId, uploadUrl, expiresAt }` — presigned S3 PUT | `409 dispute_not_accepting_evidence`, `413 evidence_too_large`, `422 unsupported_content_type` |
| `POST /v1/disputes/:id/withdraw` | `{ reasonText? }` | `200 { disputeId, status: 'closed', resolution: 'withdrawn' }` | `409 dispute_not_withdrawable` (source is `network`, or already resolved) |

A frozen user reaches all five. Freezing an account must never remove the user's ability to contest the freeze's cause.

### 5.2 Agent surface — `/support`

Requires a `Principal` whose `userId` matches `^agt_` and which carries the named scope. `403 forbidden_scope` otherwise. Every mutating call writes an audit record in the same transaction.

| Method & path | Scope | Request | Response | Errors |
|---|---|---|---|---|
| `GET /support/disputes` | `support:dispute:read` | `?status=&source=&assignedTo=&dueBefore=&cursor=` | `200 { disputes, nextCursor }` | — |
| `GET /support/disputes/:id` | `support:dispute:read` | — | `200 { dispute, evidence, transitions, subjectLegs }` | — |
| `POST /support/disputes/:id/assign` | `support:dispute:write` | `{ agentId }` | `200 { dispute }` | `409 dispute_closed` |
| `POST /support/disputes/:id/transition` | `support:dispute:write` | `{ toStatus, reasonCode, reasonText? }` | `200 { dispute }` | `409 illegal_transition`, `409 evidence_required`, `409 response_window_expired`, `409 pending_reversal_blocks_close` |
| `POST /support/disputes/:id/evidence` | `support:dispute:write` | as customer | `201 { evidenceId, uploadUrl }` | as customer |
| `POST /support/disputes/:id/representment` | `support:dispute:write` | `{ reasonText }` | `202 { dispute, submittedAt }` | `409 not_a_network_dispute`, `409 no_evidence_attached`, `409 response_window_expired` |
| `POST /support/reversals` | `support:reversal:request` | `{ shape, originalRefId? , suspensePositionId?, amountCents?, disputeId?, reasonCode, reasonText? }` | `201 { requestId, status, requiresApproval, plan: { legs, shortfall } }` — status `executed` immediately when `requiresApproval` is false | `404 ref_not_found`, `409 reversal_exceeds_original`, `409 already_fully_reversed`, `409 original_not_reversible`, `422 amount_required_for_partial` |
| `POST /support/reversals/:id/approve` | `support:reversal:approve` | `{ reasonText? }` | `200 { requestId, status: 'executed', reversalRefId, suspensePositionId }` | `403 self_approval_forbidden`, `409 request_not_pending`, `409 request_expired`, `409 reversal_exceeds_original` |
| `POST /support/reversals/:id/reject` | `support:reversal:approve` | `{ reason }` | `200 { requestId, status: 'rejected' }` | `409 request_not_pending` |
| `GET /support/reversals` | `support:reversal:request` | `?status=&cursor=` | `200 { requests, nextCursor }` | — |
| `POST /support/accounts/:userId/freeze` | `support:freeze:write` | `{ reasonCode, reasonText? }` | `201 { freezeId, accountId, appliedAt, inflightSagaIds }` | `404 account_not_found` |
| `POST /support/freezes/:id/release` | `support:freeze:write` | `{ reasonCode, approvedByAgentId? }` | `200 { freezeId, releasedAt, accountStatus }` | `403 self_approval_forbidden`, `409 freeze_already_released`, `409 risk_freeze_requires_second_agent` |
| `GET /support/accounts/:userId/freezes` | `support:freeze:write` | `?activeOnly=` | `200 { freezes }` | — |
| `GET /support/accounts/:userId/ledger` | `support:dispute:read` | `?asOf=<ISO>` | `200 { accountId, asOf, balanceCents, entryCount }` | `422 as_of_in_future` |
| `GET /support/suspense` | `support:reversal:request` | `?status=open&cursor=` | `200 { positions, nextCursor }` | — |
| `GET /support/audit` | `support:audit:read` | `?subjectKind=&subjectId=&actorId=&from=&to=&cursor=` | `200 { records, nextCursor, chainVerified }` | — |

**There is no `POST /support/ledger-entries`, no `POST /support/accounts/:id/adjust`, and no endpoint on this router that accepts an `accountId` together with a `direction` and an `amountCents`.** Every posting an agent can cause derives its accounts and its per-leg amounts from an existing `ref_id` or `suspensePositionId`. This is asserted by a test that walks the router's registered routes (§9).

`GET /support/audit` is served by a second `pg.Pool` authenticated as `wallet_audit_reader`. The pool the rest of the service uses has `INSERT` on that table and nothing else, so a SQL-injection reachable from any other route cannot read the audit trail, and no route at all can write over it.

---

## 6. Mechanisms

### 6.1 Sign convention

`debit` decreases `accounts.balance_cents`; `credit` increases it. Uniform across all six account kinds — no per-kind normal-balance table. A P2P transfer debits the sender and credits the recipient (requirements §7 M2), and the sum of every entry in the ledger is exactly zero, which is only coherent under one convention.

Consequence used throughout: **an account "cannot cover" a reversal when the reversal's debit leg against it exceeds its `availableCents`.**

### 6.2 The reversing-entry construction

Given an original group `ref_A` with legs `L₁…Lₙ`:

1. Allocate a fresh `reversalRefId`.
2. For each `Lᵢ`, emit a mirror leg: same `accountId`, **flipped `direction`**, amount per §6.3.
3. Every emitted leg carries `reverses_ref_id = ref_A` and `state: 'settled'`.
4. Legs whose computed amount is `0` are omitted — `postEntries` never receives a zero leg.
5. Apply the coverage substitution (§6.4) to debit legs only.
6. `postEntries(tx, { refId: reversalRefId, legs })`.

Worked example. A merchant payment on 14 July, `ref_A`:

| Account | Direction | Cents |
|---|---|---|
| `acc_payer_wallet` | debit | 10000 |
| `acc_mer_payout` | credit | 9700 |
| `acc_fee_revenue` | credit | 300 |

`full_reversal` → `ref_C`, `reverses_ref_id = ref_A`:

| Account | Direction | Cents |
|---|---|---|
| `acc_payer_wallet` | credit | 10000 |
| `acc_mer_payout` | debit | 9700 |
| `acc_fee_revenue` | debit | 300 |

Sums to zero. `ref_A`'s three rows are untouched — no `UPDATE`, no `DELETE`, and the DB rule on `ledger_entries` would reject either.

The fee is reversed with the payment. **Deliberate simplification:** v1 does not retain the platform fee on a reversed transaction and does not model a network dispute fee as a separate charge. **Upgrade trigger:** finance needs dispute-related revenue reported separately from ordinary fee revenue, or the card network starts billing per-case fees that must be passed through.

### 6.3 Partial reversal — pro-rata allocation

`partial_reversal` takes `amountCents = A` against an original of `T`. The leg that faces the claimant (the one whose account is `dispute.subject_account_id`, or for a chargeback the funding side) is reversed for exactly `A`. Every other leg `Lᵢ` gets `floor(Lᵢ.amountCents × A / T)`. The residual `A − Σ floor(…)` is added to the largest such leg. Ties break on `accountId` ascending, so the allocation is deterministic and reproducible from the stored inputs.

Worked example: `A = 3333` against the `ref_A` above (`T = 10000`).

| Leg | Calculation | Cents |
|---|---|---|
| `acc_payer_wallet` credit | exact `A` | 3333 |
| `acc_mer_payout` debit | `floor(9700 × 3333 / 10000) = 3232`, `+2` residual | 3234 |
| `acc_fee_revenue` debit | `floor(300 × 3333 / 10000) = 99` | 99 |

`3234 + 99 = 3333`. Sums to zero.

**Cumulative cap.** Inside `executeReversal`, before planning:

```sql
SELECT amount_cents FROM transactions WHERE ref_id = $1 FOR UPDATE;
SELECT COALESCE(SUM(amount_cents), 0) FROM reversal_requests
  WHERE original_ref_id = $1 AND status = 'executed';
```

The `FOR UPDATE` on the header row is what serialises two concurrent partial reversals of the same transaction. `existing + new > original` ⇒ `409 reversal_exceeds_original`.

**Representing a partially-reversed transaction.** The entries never change. The header row does: `transactions.status` becomes `partially_reversed` when `0 < Σ reversals < T` and `reversed` when `Σ reversals = T`, written in the same transaction as the posting. Two new values 02's `transactions.status` domain must accept — the only change this split asks of 02 beyond the additive column. The header is a projection for the read side; the entries are the record. An auditor who distrusts the projection reconstructs it from `reverses_ref_id` (§6.9) and gets the same answer.

### 6.4 Coverage constraint and `suspense`

Two account kinds are **coverage-constrained**: `user_wallet` and `merchant_payout`. They represent a real party's claim on custodied funds and must never carry a negative balance — a negative merchant balance silently nets against that merchant's next unrelated sale, which is a loan the platform did not agree to make. The four internal kinds (`funding_clearing`, `payout_clearing`, `fee_revenue`, `suspense`) are unconstrained.

The substitution, applied to debit legs only:

```
for each debit leg L against a coverage-constrained account:
  available := getBalance(L.accountId).availableCents      -- row already locked
  covered   := min(available, L.amountCents)
  uncovered := L.amountCents - covered
  emit  debit L.accountId covered        (omit if 0)
  emit  debit suspenseAccountId uncovered (omit if 0)
```

Credit legs are never split. The claimant is always made whole for the full amount; only the *recovery* is partial, and `suspense` records exactly how partial.

**The hard case.** 14 July: a payment of 10000 to `mer_1`. 20 July: 07 sweeps `merchant_payout` to `payout_clearing` and out to the bank; the merchant's balance is now 2000 from later sales. 3 September: the customer's dispute is upheld. `ref_C`:

| Account | Direction | Cents | Note |
|---|---|---|---|
| `acc_payer_wallet` | credit | 10000 | claimant made whole, in full |
| `acc_mer_payout` | debit | 2000 | everything the merchant has |
| `acc_suspense` | debit | 7700 | the unrecovered clawback |
| `acc_fee_revenue` | debit | 300 | fee unwound |

Sums to zero. A `suspense_positions` row opens for 7700 against `acc_mer_payout` and `suspense.position_opened` goes to 11's break queue. The platform's exposure is now a single number a human can see, which is the whole reason `suspense` is in the chart of accounts.

**Resolution: one shape.** `suspense_write_off` posts `credit suspense / debit fee_revenue` for the position's full amount, always requires four-eyes, and marks it `written_off`. If the merchant later pays up, that receipt arrives as an ordinary bank credit and 11 records it against `fee_revenue`; the two net correctly. **Deliberate simplification:** the loss lands in `fee_revenue` as contra-revenue because there is no expense kind and this split does not get to invent a seventh. **Upgrade trigger:** finance needs dispute losses separated from fee netting — then 02 adds a `loss_expense` kind and the write-off's debit leg moves.

### 6.5 Chargeback ingestion

A chargeback in this system is always against a **card top-up** (F4). Merchant payments are wallet-funded, so a card network has no path to dispute one directly; a customer disputing a merchant payment opens a `customer`-source dispute instead. Both converge on §6.2.

05's handler verifies the signature, dedupes on `providerEventId`, resolves the provider reference to `originalRefId`, and calls `ingestChargeback` inside the same `withTransaction`. Then, in order:

1. Insert the `disputes` row: `source = 'network'`, `status = 'open'`, `respond_by_at = event.respondByAt ?? receivedAt + CHARGEBACK_DEFAULT_RESPONSE_DAYS`. The unique index on `network_case_id` makes a network resend a no-op returning the existing dispute.
2. **Post the reversal immediately**, as `system`, bypassing four-eyes. `requires_approval = false` with `reason_code = 'network_chargeback'`. The network has already taken the money; the ledger is wrong until this posts, and no human approval makes it less true.
3. `freezeAccount(tx, {kind:'system'}, { origin: 'dispute', reasonCode: 'chargeback_received' })` — **only if** the reversal opened a suspense position, i.e. the wallet could not cover the clawback. A chargeback the user's balance absorbs is a dispute, not a fraud signal.
4. `enqueueEvent(tx, { type: 'chargeback.received', … })`.

The mirror of a top-up `debit funding_clearing / credit user_wallet` is `debit user_wallet / credit funding_clearing`. `funding_clearing` returns to its pre-top-up position — exactly what money leaving down the card rail looks like — and 11 matches it against the settlement file's chargeback debit.

**The compound case, months later.** Top-up of 10000 on 14 July, spent at `mer_1` on 15 July, `mer_1` swept on 20 July. The chargeback lands 3 September and the wallet is empty. The clawback takes what the wallet has and parks the rest in `suspense`; the merchant is **not** touched — they took a good-faith wallet payment and the fraud was at the funding step. The account freezes. The loss is one `suspense_positions` row.

### 6.6 Dispute lifecycle

**`won` and `lost` are from the platform's perspective — the party holding the money.** `won` means the funds stay where they are; `lost` means a reversal stands. Stated because the alternative reading inverts the meaning of every network transition.

`closed` is not decorative: it means every posting the outcome implies has committed. A dispute resolved `lost` while its reversal is still `pending_approval` sits in `lost` until `executeReversal` commits, then closes in that same transaction.

| From | To | Trigger | Actor | Guard | Ledger effect |
|---|---|---|---|---|---|
| — | `open` | `POST /v1/disputes` | user | txn belongs to caller; no live dispute on this `ref_id`; `opened_at − txn.created_at ≤ DISPUTE_FILING_WINDOW_DAYS`; not already fully reversed | none |
| — | `open` | `chargeback.received` | system | `originalRefId` resolves; `network_case_id` unseen | **`full_reversal`, posted immediately** (§6.5) |
| `open` | `under_review` | assign / first agent touch | agent | `support:dispute:write` | none |
| `open` | `closed` | customer withdraws | user | `source = 'customer'` | none → `resolution = 'withdrawn'` |
| `under_review` | `evidence_submitted` | representment | agent | `source = 'network'`; `now() < respond_by_at`; ≥ 1 evidence row | none |
| `under_review` | `won` | agent denies the claim | agent | `source = 'customer'` | none → `resolution = 'denied'` |
| `under_review` | `lost` | agent upholds the claim | agent | `source = 'customer'`; a reversal request exists | `full_reversal` or `partial_reversal`, four-eyes per §6.8 |
| `evidence_submitted` | `won` | `chargeback.outcome` = `reversed` | system | `source = 'network'` | **`representment_restore`** — reverses the ingestion reversal, restoring the wallet |
| `evidence_submitted` | `lost` | `chargeback.outcome` = `upheld` | system | `source = 'network'` | none — the ingestion reversal already stands |
| `open`, `under_review`, `evidence_submitted` | `lost` | deadline sweeper | system | `now() ≥ respond_by_at`; `source = 'network'` | none → `resolution = 'response_window_expired'` |
| `won`, `lost` | `closed` | all implied postings committed | system | no `reversal_requests` row for this dispute in `pending_approval`/`approved` | none |

Every other pair is `409 illegal_transition`. Terminal states have no outgoing edges; reopening a closed dispute means opening a new one.

**Timers.** `respond_by_at` comes from the network event; absent, `receivedAt + 20 days` (`SUPPORT_CHARGEBACK_DEFAULT_RESPONSE_DAYS`). `sweepDisputeDeadlines` runs every 60 s against `disputes_deadline_sweep`, warns at `respond_by_at − 72 h` with `dispute.deadline_approaching`, and expires at the deadline. Idempotent: each transition takes the dispute row `FOR UPDATE` and re-asserts its precondition, so a re-run on the same tick transitions nothing. **A missed window is a loss by default** — the network's rule. Encoding it as a scheduled transition rather than a warning is the difference between finding out from the sweeper and finding out from the settlement file.

`representment_restore` reverses the *reversal group*, not the original: `originalRefId` is the ingestion reversal's `ref_id`, and the restore's `reverses_ref_id` points at it. The chain `ref_A ← ref_C ← ref_D` is intact and walkable in both directions.

### 6.7 The freeze primitive

**One mechanism.** `accounts.status = 'frozen'` is written by `freezeAccount` and `releaseFreeze` in `@app/support-ops` and by nothing else. 06's async scorer calls `freezeAccount(tx, { kind: 'system', serviceId: 'risk-scorer' }, { origin: 'risk', … })`. A support agent calls it with `{ kind: 'agent', principal }` and `origin: 'agent'`. Two callers, one function, one table, one enforcement point, one audit shape.

**Sequencing.** The manifest builds 06 before 10. The freeze primitive — `account_freezes`, `freezeAccount`, `releaseFreeze`, `assertNotFrozen`, migration `0101` — depends on nothing else in this split, so it is extracted as **stage 10a** and merged alongside 06. The alternative is 06 writing `accounts.status` itself, which is exactly the second mechanism this requirement exists to prevent.

**What a freeze blocks:**

| Action | Frozen | Why |
|---|---|---|
| Balance read, history, statements | allowed | Blocking reads punishes the innocent case and buys one support ticket per frozen user. |
| Outbound transfer, merchant payment, withdrawal, accepting a money request | **blocked** `403 account_frozen` | |
| Placing a hold | **blocked** | `placeHold` calls `assertNotFrozen`; a saga can never start. |
| Top-up | **blocked** | User-initiated, and an ACH pull onto a frozen account is itself reversible. New external exposure is what a freeze exists to stop. |
| Inbound P2P credit | allowed | The sender is not frozen and their funds are not in question. |
| Refunds, reversals, clawbacks, saga compensations | allowed | Carry `reverses_ref_id`; the guard lets them through. A freeze never blocks the platform from correcting itself. |
| The whole `/v1/disputes` surface | allowed | A frozen user must be able to contest the freeze's cause. |

Generalised: **a freeze blocks user-initiated actions that reduce available balance or create new external-rail exposure. It blocks nothing else.**

**Enforcement, two layers.** `assertNotFrozen` at each money-moving path's edge produces the friendly `403`. The `ledger_entries_freeze_guard` trigger (§3.2) is the one that cannot be bypassed — it fires on the leg insert, inside the transaction, after every application check has run. A path that forgets the edge guard gets a `55006` and a `500`: ugly and correct. A path with neither is impossible.

**In-flight sagas (05).** A freeze is a barrier on new reservations, not a kill switch on committed ones. You cannot un-send an ACH.

| Saga position at freeze time | Behaviour |
|---|---|
| Not yet reserved | `placeHold` → `assertNotFrozen` throws. Saga never starts. |
| Reserved, rail not yet called | Runs to completion. The hold's wallet debit already committed; the freeze changes nothing about it. |
| Rail called, awaiting confirmation | Runs to completion. `settleHold` posts against clearing accounts, not a fresh user-wallet debit. |
| Failed, compensating | Compensation runs. The credit-back carries `reverses_ref_id` and passes the guard. |

`freezeAccount` snapshots `listActiveSagasForAccount(tx, accountId)` into `inflight_saga_ids` in the same transaction, so the agent's first screen shows exactly what escaped and for how much. Without it, that question is a forensic query against 05's saga table after the fact.

**Lifting.** `releaseFreeze` clears one row and recomputes `accounts.status` — frozen while any active freeze remains. A `risk`-origin freeze requires `approvedByAgentId ≠ releasedByAgentId`, enforced by `frz_risk_release_four_eyes`. `agent`, `legal`, and `dispute` origins need one agent with `support:freeze:write`.

### 6.8 Four-eyes

**Threshold.** A reversal requires two distinct agents when **any** of:

- `amountCents ≥ SUPPORT_FOUR_EYES_THRESHOLD_CENTS` (default `50000` = $500);
- the plan opens a `suspense` position of any size — the platform is taking a loss;
- `shape = 'suspense_write_off'` — the platform is recognising one.

`requires_approval` is computed at **request** time and stored. Lowering the threshold afterwards cannot retroactively make a pending high-value request single-signature, because the CHECK reads the stored column, not the config.

**Flow.** Two calls, never one.

1. `POST /support/reversals` — agent A. Inserts `reversal_requests` with `status = 'pending_approval'`, `expires_at = now() + 24 h`. **Posts nothing.** The response includes the computed plan so agent B reviews the actual legs, not a summary.
2. `POST /support/reversals/:id/approve` — agent B. Sets `approved_by_agent_id`, then calls `executeReversal` in the same transaction.

When `requires_approval` is false, step 1 executes inline and returns `status: 'executed'`.

**Enforcement — four independent gates, three of them in the database:**

| Gate | Where |
|---|---|
| An agent cannot approve their own request | `rvr_no_self_approval` CHECK |
| A request needing approval cannot be `executed` without an approver | `rvr_four_eyes` CHECK, reading the frozen `requires_approval` |
| A request can execute at most once | `rvr_executed_ref_uniq` partial UNIQUE on `executed_ref_id` |
| Only `executeReversal` posts a reversing group, and it reads the row `FOR UPDATE` and asserts status before calling `postEntries` | code — the single posting path |

Bypassing all four takes a schema migration — reviewed, and audited by 13. A service-layer bug defeats the fourth gate and none of the first three.

**Concurrency.** Two simultaneous approvals both `SELECT … FOR UPDATE` the request row; the loser sees `executed` and gets `409 request_not_pending`. Exactly one group posts. `Promise.all` test in §9.3.

**Expiry.** `sweepReversalApprovals` expires `pending_approval` and `approved` rows past `expires_at` every 5 minutes. An approval granted Monday must not execute Friday against a balance that has since changed.

### 6.9 What makes the auditor's question answerable

Two facts, both structural:

1. **`created_at` is knowledge time and nothing is ever backdated.** Entries are inserted at `now()` and never updated; corrections post in the period they are discovered, never into the period they correct. *"What did you think was true on the 14th"* is one query:

   ```sql
   SELECT SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END)
     FROM ledger_entries
    WHERE account_id = $1 AND created_at <= $2;
   ```

   It reads only rows that existed at `$2`, because rows that did not exist then have a later `created_at` by construction. `(account_id, created_at)` makes it a range scan and monthly partition pruning bounds it. An operations query, not a hot path — reachable from `GET /support/accounts/:id/ledger?asOf=` and nowhere else.

2. **`reverses_ref_id` gives the discovery timeline.** *"When did you learn otherwise"* is:

   ```sql
   SELECT DISTINCT ref_id, MIN(created_at) AS posted_at
     FROM ledger_entries WHERE reverses_ref_id = $1 GROUP BY ref_id ORDER BY posted_at;
   ```

   joined to `reversal_requests` and `disputes` for who decided and why, and to `audit.support_actions` for each decision's before/after.

**Deliberate simplification: single-timeline, not bitemporal.** No `valid_time` interval, no as-of-as-of. Backdating is what forces bitemporality and this system never backdates. **Upgrade trigger:** finance must restate a closed accounting period — then an `effective_at` column and a period-close table are the addition, and the `created_at` timeline survives underneath unchanged.

### 6.10 Agent authorization

Agents are `Principal`s. `userId` matches `^agt_`; scopes come from the IdP claim, are validated by 01's auth middleware, and are copied verbatim onto every audit record so a later privilege change cannot rewrite what an agent was permitted to do at the time.

| Scope | Gates |
|---|---|
| `support:dispute:read` | read any dispute, its evidence and transitions, the subject transaction's legs, `GET /support/accounts/:id/ledger` |
| `support:dispute:write` | assign, transition, attach evidence, submit representment |
| `support:freeze:write` | freeze, release, list freezes |
| `support:reversal:request` | create a reversal request, list requests, list suspense positions |
| `support:reversal:approve` | approve or reject a request |
| `support:audit:read` | `GET /support/audit` |

An agent may hold both reversal scopes — small teams exist — and still cannot self-approve, because the constraint is on identity, not on scope.

**No scope permits posting an arbitrary ledger entry.** The four shapes accept, in total: an existing `ref_id`, an optional `amountCents` bounded by that `ref_id`'s total, an optional `suspensePositionId`, a `reasonCode`, and free text. No account id, no direction, no currency — every leg is derived. An agent who wants to move money to an account of their choosing has no input that expresses the idea.

---

## 7. Events

All via `enqueueEvent(tx, e)` inside the transaction that caused them. Consumers dedupe on `event_id`; delivery is at-least-once.

| Event | Payload | Consumers |
|---|---|---|
| `dispute.opened` | `disputeId, source, subjectRefId, subjectTxnId, claimantUserId, amountCents, reasonCode, respondByAt` | 09 (notify), 13 |
| `dispute.status_changed` | `disputeId, fromStatus, toStatus, resolution, actorKind, actorId, reasonCode` | 09, 13 |
| `dispute.deadline_approaching` | `disputeId, respondByAt, hoursRemaining` | 09 (agent alert), 13 |
| `dispute.resolved` | `disputeId, resolution, amountReversedCents, reversalRefId` | 09, 11, 13 |
| `chargeback.received` | `disputeId, networkCaseId, originalRefId, reversalRefId, amountCents, networkReasonCode, suspensePositionId` | 09, 11, 13 |
| `chargeback.representment_submitted` | `disputeId, networkCaseId, evidenceCount, submittedAt` | 13 |
| `transaction.reversed` | `originalRefId, reversalRefId, amountCents, shape, disputeId` | 09 (history reindex + notify), 11, 13 |
| `transaction.partially_reversed` | `originalRefId, reversalRefId, amountCents, cumulativeReversedCents, originalAmountCents` | 09, 11, 13 |
| `account.frozen` | `accountId, userId, freezeId, origin, reasonCode, inflightSagaIds` | 09 (notify), 06, 13 |
| `account.unfrozen` | `accountId, userId, freezeId, remainingActiveFreezes` | 09, 06, 13 |
| `suspense.position_opened` | `positionId, amountCents, shortfallAccountId, originalRefId, disputeId` | **11 (break queue)**, 13 |
| `suspense.position_written_off` | `positionId, amountCents, resolvedRefId, approvedByAgentId` | 11, 13 |

---

## 8. Failure modes

| # | Failure | Behaviour |
|---|---|---|
| 1 | **Chargeback against an already-swept merchant payout.** Clawback exceeds `merchant_payout` available. | Coverage substitution (§6.4): the merchant is debited for everything they have, the remainder debits `suspense`. The claimant is credited in full. A `suspense_positions` row opens and `suspense.position_opened` fires to 11. The books stay balanced and the exposure is one visible number. Never: a negative `merchant_payout`, a partial credit to the claimant, or a failed reversal. |
| 2 | **Chargeback whose payer wallet is also empty** (funds spent onward and swept). | Same substitution against `user_wallet`. Full amount to `suspense`, account frozen (`origin: 'dispute'`). The merchant is not clawed back — they took a good-faith wallet payment. |
| 3 | **Freeze lands while a cash-out saga is past its rail call.** | The saga completes. The freeze snapshots `inflight_saga_ids` so the agent sees the escaped amount immediately. Compensation, if it fires, carries `reverses_ref_id` and passes the guard trigger. Documented as a bounded exposure, not treated as a bug — an initiated ACH cannot be recalled. |
| 4 | **Freeze lands between `assertNotFrozen` and the leg insert.** | The `ledger_entries_freeze_guard` trigger raises `55006` inside the transaction; the whole posting rolls back. The edge guard is the friendly path; the trigger is the correct one. |
| 5 | **Reversal executed twice — same request.** | `executeReversal` reads the row `FOR UPDATE` and rejects any status other than the expected one → `409 request_not_pending`. If that check is ever bugged, `rvr_executed_ref_uniq` raises a unique violation and the transaction aborts. No second group is posted under any combination of the two. |
| 6 | **Reversal executed twice — two requests against the same original.** | The cumulative cap (§6.3) locks the `transactions` header `FOR UPDATE` and sums executed reversals. The second request exceeding the original gets `409 reversal_exceeds_original`. Two partials that together fit are legitimate and both post. |
| 7 | **Two agents approve the same request concurrently.** | Both contend on the request row's `FOR UPDATE`. One executes; the other sees `executed` and gets `409 request_not_pending`. |
| 8 | **Card network resends a chargeback event.** | 05's `providerEventId` dedupe catches most. `disputes_network_case_uniq` catches the rest: `ingestChargeback` finds the existing dispute and returns it without posting. Idempotent at both layers because either alone can be defeated by a network that reuses one id and not the other. |
| 9 | **Chargeback for a `ref_id` in a cold-archived partition.** | The reversal cannot mirror legs it cannot read. `ingestChargeback` fails with `409 original_not_reversible`, opens the dispute in `open` with `reason_code = 'original_archived'`, and pages finance-ops. Cold-archiving is 5-year (§4.3) and the longest network window is ~120 days, so this is an alarm on a should-never-happen, not a workflow. |
| 10 | **Representment window missed.** | `sweepDisputeDeadlines` transitions to `lost` / `response_window_expired`. The ingestion reversal already stands, so there is no ledger effect — the loss was realised on day one and the window only ever offered a chance to undo it. |
| 11 | **Approved reversal executes days later against a changed balance.** | Cannot happen: `expires_at` is 24 h and `sweepReversalApprovals` expires it. Within the window, `executeReversal` re-plans against current balances rather than replaying the stored plan, so a balance that dropped between request and approval routes the difference to `suspense` instead of failing. |
| 12 | **Audit insert fails (chain unique violation from a concurrent same-actor action).** | Retried once inside the same transaction; a second failure aborts the whole action. An action that cannot be audited does not happen. |
| 13 | **Audit chain broken — a row edited or deleted out of band.** | `verifyAuditChain` runs nightly per active `chain_key` and alarms with the first broken `chain_seq`. The S3 Object-Lock export is the recovery copy: the in-database chain proves tampering occurred; the S3 copy says what the record said. |
| 14 | **A `suspense` position is never resolved.** | It sits `open` and grows the `suspense` account's debit balance. 11's nightly break report surfaces every position older than 30 days. There is no auto-write-off — recognising a loss is a decision, and it requires two agents. |

---

## 9. Test plan

Vitest, integration against the live Compose stack (Postgres `55433`, LocalStack `54567`, Redis `56380`). No mocked database anywhere in this list — every claim is about constraint or lock behaviour, and a mock would test the mock.

### 9.1 `four-eyes cannot be bypassed` — `test/four-eyes.int.test.ts`

- Agent A requests ≥ threshold, agent A approves over HTTP → `403 self_approval_forbidden`, and no `ledger_entries` row carries that `reverses_ref_id`.
- Direct `UPDATE reversal_requests SET approved_by_agent_id = requested_by_agent_id` → `rvr_no_self_approval` violation.
- Direct `UPDATE … SET status='executed', executed_ref_id='x'` on a `requires_approval` row with no approver → `rvr_four_eyes` violation.
- Threshold lowered after a high-value request was created → the stored `requires_approval` still governs; raised after a low-value one → likewise. Config cannot retroactively change either.
- A plan opening a suspense position of 1 cent, and any `suspense_write_off` → `requiresApproval === true` regardless of amount.
- With `executeReversal`'s status check removed in a test build, the DB constraints alone still block self-approval and double execution.
- Route enumeration over the `/support` router: no route accepts `accountId` + `direction` + `amountCents`; none matches `/ledger-entries` or `/adjust`.

### 9.2 `a reversal never mutates the original entries` — `test/reversal-immutability.int.test.ts`

- Row-hash every `ledger_entries` row for `ref_A`, run `full_reversal`, `partial_reversal` twice, and `representment_restore`; re-read → byte-identical, same count, same ids.
- `UPDATE` and `DELETE` against `ref_A`'s entries → both rejected by 02's immutability rule.
- `SUM(signed)` over `ref_A ∪ ref_C` after a full reversal → exactly `0`.
- `transactions.status` → `reversed` after a full reversal, `partially_reversed` after a partial.

### 9.3 Concurrency — every one uses `Promise.all`

- `two agents approve the same request concurrently` → exactly one `executed`, one reversing group; the other gets `409 request_not_pending`.
- `two partial reversals of the same original, together exceeding the total` → one succeeds, one `409 reversal_exceeds_original`; `Σ reversed ≤ original`.
- `two partial reversals that together fit` → both post; `Σ = requested`; ledger sums to zero.
- `freeze and an outbound transfer` → the transfer fully completes or is fully rejected, never a partial group; the balance is one of exactly two values.
- `the same chargeback event delivered twice` → one dispute row, one reversing group, one `chargeback.received` event id.
- `freeze and unfreeze of the same account` → `accounts.status` matches the active-freeze count; no lost freeze.
- `two support actions by the same agent` → both audited, `chain_seq` contiguous, chain verifies.

### 9.4 Reversing-entry construction and suspense

- `full reversal mirrors every leg with flipped direction` — leg-for-leg on `(accountId, amount)`, all carrying `reverses_ref_id`, all `state: 'settled'`.
- `partial reversal allocates pro rata with a deterministic residual` — the §6.3 worked example exactly; re-planning yields identical legs.
- `partial reversal of 1 cent on a 3-leg payment` — zero-amount legs omitted; `postEntries` never receives one; still sums to zero.
- `representment_restore reverses the reversal, not the original` — `reverses_ref_id` points at the ingestion reversal; the wallet returns to its pre-chargeback balance to the cent.
- `merchant swept, clawback exceeds balance` — the §6.4 worked example exactly: 2000/7700 split, claimant credited 10000, group sums to zero.
- `merchant balance exactly covers` → no suspense leg, no position row. `merchant balance is zero` → whole clawback to suspense, no zero-amount merchant leg.
- `merchant_payout never goes negative` — property test over 200 random (balance, clawback) pairs.
- `write-off requires four-eyes and closes the position` — single agent rejected; two agents post `credit suspense / debit fee_revenue`; `suspense` nets to zero.

### 9.5 Dispute lifecycle

- `every legal transition in §6.6 succeeds` and `every illegal pair is rejected` — both table-driven over the §6.6 table and its complement; illegal pairs write no `dispute_transitions` row.
- `deadline sweeper expires a network dispute to lost`, on the simulator's controllable clock; `deadline sweeper is idempotent` — three runs on one tick, one transition, one event.
- `representment after the window` → `409 response_window_expired`; `representment with no evidence` → `409 no_evidence_attached`.
- `chargeback 90 simulated days after the original` — `CardRail` driven to "chargeback, days later"; the reversal posts against a prior monthly partition.
- `duplicate customer dispute returns the existing one` → `200`, same id, one row. `dispute outside the filing window` → `409 dispute_window_expired`.
- `won/lost does not close while a reversal is pending approval` — closes in the transaction that executes it.

### 9.6 Freeze

- `frozen user can read balance and history` → `200`; `frozen user can open and view a dispute` → `201`/`200`.
- `frozen user cannot transfer, pay, withdraw, or top up` → `403 account_frozen` on all four.
- `frozen user still receives an inbound P2P credit` → posts.
- `a reversal against a frozen account succeeds` — the `reverses_ref_id` bypass, end to end.
- `the guard trigger blocks a debit even when assertNotFrozen is skipped` — direct `postEntries`, no edge guard → `55006`.
- `freezes stack; releasing one leaves the account frozen`; the second release returns it to `active`.
- `releasing a risk-origin freeze needs a second agent` → `409 risk_freeze_requires_second_agent`; direct `UPDATE` → `frz_risk_release_four_eyes` violation.
- `freeze snapshots in-flight sagas` into `inflight_saga_ids`; `freeze does not release existing holds`.
- `06's scorer and an agent produce identical freeze rows apart from actor` — one mechanism, proven by the row shape.

### 9.7 Audit store

- `every mutating support action writes exactly one audit record` — table-driven over every mutating `/support` route; asserts `action`, `subject_kind`, `before_json`, `after_json`, `actor_scopes`.
- `the application role cannot read the audit table` → insufficient privilege on `SELECT` as `wallet_app`. `… cannot update or delete`, and `TRUNCATE is rejected` → `55006`.
- `chain_seq and prev_hash are assigned by the database` — caller-supplied values are overwritten.
- `a tampered record breaks the chain` — edit as table owner; `verifyAuditChain` returns `ok:false` with the correct `brokenAtSeq`.
- `there are no foreign keys from audit.support_actions into public` — `information_schema` assertion.
- `an action whose audit insert fails does not commit` — inject a chain collision; the reversal rolls back.
- `hourly S3 export writes NDJSON matching the table`, against LocalStack.

### 9.8 As-of query and authorization

- `balance as of a date before a reversal ignores the reversal` — pay on day 1, reverse on day 30, query day 15.
- `balance as of now equals getBalance` to the cent, on 50 randomised accounts. `as_of in the future` → `422 as_of_in_future`.
- `correction history returns the full chain in order` — `ref_A ← ref_C ← ref_D` with posting times and deciding agents.
- `each /support route rejects a principal missing its scope` — table-driven over §5.2 → `403 forbidden_scope`.
- `a non-agent principal cannot reach /support` → `403` even holding a matching scope string.
- `scopes are captured on the audit record at action time` — changing them afterwards does not change the stored record.

---

## 10. Definition of done

1. **Every posting an agent can cause derives from an existing `ref_id`.** No endpoint accepts an account id with a direction and an amount. Proven by the route-enumeration test, not by reading the code.
2. **`ledger_entries.reverses_ref_id` is set on every leg of every reversing group**, and `getCorrectionHistory` walks `ref_A → ref_C → ref_D` for a chargeback that was reversed and then restored on representment.
3. **A full reversal, a partial reversal, a chargeback, and a write-off are the same construction** — one `planReversal`, one `executeReversal`, one `postEntries` call site. There is no second path that inserts a `ledger_entries` row from this split.
4. **`getBalanceAsOf(account, T)` reproduces the balance as it stood at `T`** for any `T` in the retained window, and equals `getBalance` at `T = now()`.
5. **Four-eyes survives a service-layer bug.** With `executeReversal`'s status check deliberately removed in a test build, the DB constraints still prevent a self-approved high-value reversal and still prevent double execution.
6. **One freeze mechanism.** `grep` for writes to `accounts.status` finds exactly `freezeAccount` and `releaseFreeze`. 06's scorer calls the same function an agent does; 13's audit confirms it.
7. **A frozen user can read their balance, read their history, and open a dispute**, and cannot move money out or top money in.
8. **`suspense` absorbs every uncovered clawback**, `merchant_payout` and `user_wallet` never go negative, and each position surfaces to 11 as an event within one nightly cycle.
9. **A missed representment window resolves to `lost` by the sweeper**, on the simulator's clock, in a test that runs in milliseconds.
10. **The audit store is independent, concretely:** separate schema, INSERT-only application role, DB-assigned hash chain, no FKs into `public`, Object-Locked S3 export. All five asserted by tests.
11. **The ledger sums to zero** after every test in §9 — a global assertion in the integration teardown, per N1.
12. All §9 tests exist, are green against the Compose stack, and were written before their implementations.

---

## 11. Open questions for the plan

1. **Network reason-code taxonomy.** The `dispute_reason_code` and `network_reason_code` vocabularies are stored as free text with a validated allow-list. The allow-list's contents — and the mapping from a network reason code to whether representment is even worth attempting — come from the card scheme's dispute manual, which is not in `requirements.md`. The plan should either pick a small representative set for the `CardRail` simulator and say so, or defer the mapping to a config file the simulator seeds.
2. **Reg E provisional credit.** Excluded in §2 as a policy decision, not an engineering one. If the product does carry Reg E liability, the flow is a `full_reversal` at `open` plus a `representment_restore` on denial — no new mechanism — but it changes the dispute transition table and the four-eyes threshold's applicability. Worth confirming before the transition table is implemented rather than after.
3. **Recovery of a written-off suspense position.** §6.4 routes an out-of-band merchant recovery through 11 as an ordinary credit to `fee_revenue`, which nets correctly but leaves no linkage back to the `suspense_positions` row. If finance needs that linkage, it is a `recovered_ref_id` column and a second resolution outcome — small, but it belongs to whichever of 10 and 11 the plan decides owns the receipt.
