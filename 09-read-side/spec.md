# Split 09 — Read Side

**Requirements owned:** F9 (searchable history + exportable statements), F10 (real-time notifications on every balance-changing event), N4 (balance & history reads p50 < 50 ms · p99 < 150 ms), N6 (eventual consistency off the ledger, with the §5.4 contract made concrete)

**Depends on:** 02-ledger-core — by **events** (the outbox stream, the whole input to this split) and by **schema** (read-only `SELECT` on `transactions` and `ledger_entries`, for the strongly consistent single-transaction read in §5.1 and for statement generation in §6.5). Transitively consumes events emitted by 05, 07, 08 and 10; those splits own their payloads. No API call into 02.

**Consumed by:** nothing. This is a leaf. No split reads from the OpenSearch index, the notification tables, or the statement bucket.

**Two boundary notes on the owned requirements**, both recorded rather than resolved silently:

- **N4 covers "balance & history reads", but `GET /v1/wallets/me` is 02's route.** This split cannot own the latency of an endpoint it does not implement. It owns the history half outright and discharges the balance half as a *negative* obligation: nothing here may add a dependency to the balance path. §6.2 states it and §10.4 tests it.
- **N6 is claimed by both 02 and 09** in the manifest's §3 table, against §11's rule that every requirement is claimed by exactly one split. The workable reading, and the one this spec builds to: **02 owns the strong half** (ACID on ledger and balance), **09 owns the eventual half** (the §5.4 lag contract, its measurement, and its client-visible behaviour). Confirm with 02; see §11.

---

## 1. Purpose

Turn the outbox stream into the three things a user actually sees: a history list, a statement they can hand to an accountant, and a notification when their money moves.

All three are event consumers. None of them is on the write path, none of them can block a ledger commit, and none of them has a code path or a database grant that reaches `ledger_entries`. That last property is a §9 security claim — *the notifications service has no path to a ledger write by construction, not by convention* — and this split is where "by construction" has to mean something checkable. It means three things here: separate Postgres roles with no grants on ledger tables, a lint-enforced import ban, and a schema test split 13 re-runs.

The interesting tension is N4 against N6. The home screen wants a 50 ms p50 over a search index that will hold ~10 billion documents at 5-year retention, while the consistency contract permits that index to be 5 seconds behind the ledger. §6 spends most of its length on how both hold at once, and §8 on what the API says when one of them stops holding.

---

## 2. Scope

### In scope

| | |
|---|---|
| **Transaction history index** | The OpenSearch index, its mapping, its monthly-index/alias topology, and the routing and index-sort choices that make N4 hold. |
| **Indexer** | The outbox consumer that projects ledger events into per-viewer transaction documents. At-least-once in, idempotent out. |
| **Reindex** | Rebuild-from-Postgres with an alias flip, no downtime, no missed events during the rebuild. |
| **History query surface** | `GET /v1/wallets/me/transactions` — cursor pagination, five filter dimensions, free-text on the note. |
| **Single-transaction read** | `GET /v1/wallets/me/transactions/:txnId` — a strongly consistent key lookup against Postgres. This is the index-lag escape hatch. |
| **Statement export** | Request → async generate from Postgres → S3 → notify → presigned download. Monthly periods, CSV. |
| **Notification fan-out** | `NotificationProvider` with a `Log` implementation, per-channel routing, user preferences, quiet hours, and exactly-one-send-per `(event, user, channel)`. |
| **In-app inbox** | The one channel that is a stored artifact rather than a provider call, because it is the only channel the API itself can serve back. |
| **The consistency contract** | Lag measurement, lag exposure to clients, and the documented client behaviour that keeps a 3-second index lag from becoming a support ticket. |

### Out of scope (and which split owns it instead)

| Excluded | Owner |
|---|---|
| `GET /v1/wallets/me` — the balance endpoint itself | **02**. It reads the authoritative `accounts` row (and 12's Redis cache). N4 covers its latency and §6.2 states this split's obligations toward it, but the route and its handler are 02's. |
| Any write to `ledger_entries`, `accounts`, `transactions` or `holds` | **02**. Not "we choose not to" — no grant, no import, no path. |
| `enqueueEvent` and the outbox publisher | **01**. This split consumes from the SQS queues 01's publisher feeds. |
| Event payload shapes | The emitting split (02, 05, 07, 08, 10). §7 names the envelope fields this split *requires*; it does not define anyone's payload. |
| `GET /v1/transfers/:id` | **02**. Transfer-specific status polling. |
| Redis balance cache and its invalidation | **12**. This split never writes that key. |
| Cold-archive of the ledger to Parquet | **11**. Statements read live Postgres; see §6.5 for the retention interaction. |
| A real push/SMS/email vendor | Nobody. There is no vendor in this build. `LogNotificationProvider` is the whole delivery tier and §4 explains why that is sufficient to prove the mechanism. |
| Device-token registry | **01** (`DynamoDB` sessions/device tokens). The notifier reads it; it does not own it. |
| Fraud-driven notifications' *decision* (freeze, step-up) | **06** / **10** decide and emit. This split only delivers. |

---

## 3. Data model

### 3.1 OpenSearch — the transaction history index

**One document per (transaction, viewing wallet).** Not one per ledger entry. A user thinks in transactions: *I sent Jane $25*, not *a $25 debit leg on `acc_…` and a $25 credit leg on `acc_…`*. A P2P transfer therefore produces exactly two documents — one for the sender with `amount_cents` negative, one for the recipient with it positive — each carrying the other party as `counterparty`. A three-leg merchant payment with a fee produces two documents, not three: the payer sees `-2500`, the merchant sees `+2450`, and the `fee_revenue` leg is not a user-facing row at all. Internal accounts (`funding_clearing`, `payout_clearing`, `fee_revenue`, `suspense`) never get a document.

**Index topology.** Monthly concrete indices `wallet_txn-v1-YYYY.MM`, two aliases over them:

- `wallet_txn_read` — spans every month. Queries hit it, narrowed by the date filter so a default home-screen query touches one or two months, not sixty.
- `wallet_txn_write` — points at the current month only. The indexer writes here; a late-arriving event for a prior month is written to that month's concrete index by name (§6.3).

Monthly indices are what make the mapping-change story survivable and what make 5-year retention a `DELETE index` instead of a 10-billion-document delete-by-query.

```json
PUT wallet_txn-v1-2026.07
{
  "settings": {
    "index": {
      "number_of_shards": 6,
      "number_of_replicas": 1,
      "refresh_interval": "1s",
      "sort.field": ["occurred_at", "txn_id"],
      "sort.order": ["desc", "desc"],
      "mapping.total_fields.limit": 60,
      "max_result_window": 10000
    },
    "analysis": {
      "analyzer": {
        "note_analyzer": {
          "type": "custom", "tokenizer": "standard",
          "filter": ["lowercase", "asciifolding", "english_possessive_stemmer", "english_stop"]
        }
      },
      "filter": {
        "english_possessive_stemmer": { "type": "stemmer", "language": "possessive_english" },
        "english_stop": { "type": "stop", "stopwords": "_english_" }
      }
    }
  },
  "mappings": {
    "dynamic": "strict",
    "_routing": { "required": true },
    "properties": {
      "txn_id":       { "type": "keyword" },
      "wallet_id":    { "type": "keyword" },
      "user_id":      { "type": "keyword" },
      "ref_id":       { "type": "keyword" },

      "type":         { "type": "keyword" },
      "status":       { "type": "keyword" },
      "direction":    { "type": "keyword" },

      "amount_cents":     { "type": "long" },
      "abs_amount_cents": { "type": "long" },
      "balance_after_cents": { "type": "long", "index": false },
      "currency":     { "type": "keyword" },

      "counterparty": {
        "properties": {
          "kind":         { "type": "keyword" },
          "id":           { "type": "keyword" },
          "handle":       { "type": "keyword" },
          "display_name": { "type": "text", "analyzer": "note_analyzer",
                            "fields": { "raw": { "type": "keyword", "ignore_above": 128 } } }
        }
      },

      "note":         { "type": "text", "analyzer": "note_analyzer" },

      "occurred_at":  { "type": "date", "format": "strict_date_time" },
      "indexed_at":   { "type": "date", "format": "strict_date_time" },
      "event_seq":    { "type": "long", "index": false }
    }
  }
}
```

| Field | Indexed | In `_source` | Why |
|---|---|---|---|
| `txn_id`, `wallet_id`, `user_id`, `ref_id` | yes | yes | `wallet_id` is the filter every query carries and the routing key. `ref_id` links to the ledger for support tooling. |
| `type`, `status`, `direction` | yes | yes | Filter dimensions. `direction` is `in`/`out` — redundant with the sign of `amount_cents`, kept because a keyword term filter is cheaper than a range on a signed long and this is the most-used filter after date. |
| `amount_cents` | yes | yes | **Signed**, from this wallet's point of view. Negative = money left. |
| `abs_amount_cents` | yes | yes | The amount-range filter operates on magnitude; a user filtering "over $50" means either direction. Denormalized so the query never needs a script. |
| `balance_after_cents` | **no** | yes | Displayed in the list, never filtered or sorted on. `index: false` and no doc_values. |
| `counterparty.*` | yes | yes | `handle` exact-match for the counterparty filter; `display_name` analyzed so free text finds "Jane's Coffee". |
| `note` | yes | yes | Free-text search target. Analyzed only — **no `note.raw`**, because nobody filters on an exact note string. |
| `occurred_at` | yes | yes | Sort key, range filter, and the numerator of the lag metric. Ledger commit time, not index time. |
| `indexed_at` | yes | yes | Lag measurement only. Never exposed to clients. |
| `event_seq` | **no** | yes | The external version. Not queried; kept in `_source` for operator forensics. |

`_source` is enabled and the API returns hits directly from it — no second fetch against Postgres to hydrate a page. Round-tripping 25 hits through the ledger to render a list would put the home screen on the write path and would spend the entire N4 budget.

**Sizing.** ~7.3 B transactions over 5 years (§4.2) × ~1.9 user-facing documents each ≈ **~14 B documents**, ~450 B each with `_source`, ≈ **6.3 TB** with one replica ≈ **12.6 TB** on disk. That is 60 monthly indices at ~210 GB each, 6 primaries each at ~35 GB — inside the "keep a shard under 50 GB" rule with room for the payday months. v1 runs a single-node OpenSearch container: **1 shard, 0 replicas**, and the shard count lives in config, not in the mapping literal.

**Routing.** `_routing` is **required** and is always `wallet_id`. Every query in §5 is scoped to one wallet, so routing turns a 6-shard scatter-gather into a single-shard lookup. This is the largest single contributor to the p99 target — it removes the slowest-of-six tail from every request.

**Index sort.** `occurred_at desc, txn_id desc` matches the default query's sort exactly, so with `track_total_hits: false` OpenSearch terminates the segment scan once it has 25 hits instead of scoring the segment. Costs ~5% on index throughput; buys the home screen.

### 3.2 Postgres — read-side tables

All in the default schema, migrations under `infra/migrations/`. Every table here is owned by this split; no other split writes them.

```sql
-- 09_01_notification_preferences.sql
CREATE TABLE notification_preferences (
  user_id            text        PRIMARY KEY,
  push_enabled       boolean     NOT NULL DEFAULT true,
  sms_enabled        boolean     NOT NULL DEFAULT false,
  email_enabled      boolean     NOT NULL DEFAULT true,
  quiet_hours_start  smallint,
  quiet_hours_end    smallint,
  timezone           text        NOT NULL DEFAULT 'UTC',
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT quiet_hours_paired
    CHECK (num_nonnulls(quiet_hours_start, quiet_hours_end) <> 1),
  CONSTRAINT quiet_hours_range
    CHECK ((quiet_hours_start IS NULL OR quiet_hours_start BETWEEN 0 AND 23)
       AND (quiet_hours_end   IS NULL OR quiet_hours_end   BETWEEN 0 AND 23))
);
-- Absent row = all defaults. The notifier never inserts a row on the delivery path;
-- only PUT /v1/notifications/preferences does, via upsert.

-- 09_02_notifications.sql
CREATE TABLE notifications (
  event_id       uuid        NOT NULL,
  user_id        text        NOT NULL,
  channel        text        NOT NULL
                 CHECK (channel IN ('in_app','push','sms','email')),
  kind           text        NOT NULL,
  urgency        text        NOT NULL DEFAULT 'normal'
                 CHECK (urgency IN ('normal','urgent')),
  state          text        NOT NULL DEFAULT 'queued'
                 CHECK (state IN ('queued','sent','suppressed','failed')),
  title          text        NOT NULL,
  body           text        NOT NULL,
  data           jsonb       NOT NULL DEFAULT '{}'::jsonb,
  deliver_after  timestamptz NOT NULL DEFAULT now(),
  attempts       smallint    NOT NULL DEFAULT 0,
  suppress_reason text,
  provider_message_id text,
  read_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  sent_at        timestamptz,
  PRIMARY KEY (event_id, user_id, channel)
);

-- The inbox query: one user's in-app feed, newest first.
CREATE INDEX notifications_inbox_idx
  ON notifications (user_id, created_at DESC, event_id)
  WHERE channel = 'in_app';

-- The delivery sweeper: what is due and not yet resolved.
CREATE INDEX notifications_due_idx
  ON notifications (deliver_after)
  WHERE state = 'queued';

-- 09_03_statement_jobs.sql
CREATE TABLE statement_jobs (
  id            text        PRIMARY KEY,   -- stm_*
  user_id       text        NOT NULL,
  wallet_id     text        NOT NULL,
  period_start  date        NOT NULL,
  period_end    date        NOT NULL,      -- exclusive
  format        text        NOT NULL DEFAULT 'csv' CHECK (format IN ('csv')),
  status        text        NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued','generating','ready','failed')),
  s3_key        text,
  byte_size     bigint,
  row_count     integer,
  sha256        text,
  opening_balance_cents bigint,
  closing_balance_cents bigint,
  error_code    text,
  attempts      smallint    NOT NULL DEFAULT 0,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  expires_at    timestamptz NOT NULL,
  CONSTRAINT statement_period_monthly
    CHECK (period_end = (period_start + INTERVAL '1 month')::date
       AND date_trunc('month', period_start) = period_start),
  CONSTRAINT statement_ready_has_object
    CHECK (status <> 'ready' OR (s3_key IS NOT NULL AND sha256 IS NOT NULL))
);

-- One statement per (user, period, format). A repeat request returns the existing job.
CREATE UNIQUE INDEX statement_jobs_natural_key
  ON statement_jobs (user_id, period_start, format);

-- 09_04_reindex_jobs.sql
CREATE TABLE reindex_jobs (
  id                 text        PRIMARY KEY,   -- rix_*
  target_version     text        NOT NULL,      -- e.g. 'v2'
  status             text        NOT NULL DEFAULT 'running'
                     CHECK (status IN ('running','caught_up','swapped','aborted')),
  cursor_created_at  timestamptz,
  cursor_txn_id      text,
  docs_written       bigint      NOT NULL DEFAULT 0,
  started_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz
);
```

There is deliberately **no `consumed_events` dedupe table for the indexer**. Its dedupe is document identity plus external versioning (§6.3) — replaying an event rewrites the same `_id` with the same `event_seq` and OpenSearch rejects it as a version conflict, which is a no-op with the same end state. The notifier *does* need a table, because sending is not idempotent: `notifications`' primary key `(event_id, user_id, channel)` **is** that table (§6.6). One dedupe mechanism per consumer, each the cheapest one that actually works for that consumer's side effect.

### 3.3 Postgres roles — the by-construction claim

```sql
-- 09_05_roles.sql
CREATE ROLE read_side_ro LOGIN;    -- services/read-api, services/read-indexer
CREATE ROLE notifier_rw   LOGIN;   -- services/notifier

GRANT SELECT ON transactions, ledger_entries, accounts TO read_side_ro;
GRANT SELECT, INSERT, UPDATE ON statement_jobs, reindex_jobs TO read_side_ro;
GRANT SELECT, INSERT, UPDATE ON notifications, notification_preferences TO read_side_ro;

GRANT SELECT, INSERT, UPDATE ON notifications, notification_preferences TO notifier_rw;
-- notifier_rw receives no grant on transactions, ledger_entries, accounts or holds.
REVOKE ALL ON transactions, ledger_entries, accounts, holds FROM notifier_rw;
```

`read_side_ro` holds `SELECT` on the ledger tables because statements are generated from them (§6.5) — read-only, and no `INSERT`/`UPDATE`/`DELETE` anywhere near them. `notifier_rw` cannot name those tables at all. §9 asserts both with `has_table_privilege`, and split 13 re-runs the same assertion as part of its audit.

---

## 4. Public interface

Packages: `@app/history`, `@app/notifications`, `@app/statements`. Services: `services/read-api` (Fastify), `services/read-indexer` (indexer loop + statement worker loop, both need ledger `SELECT`), `services/notifier` (its own process precisely so its role can be ledger-blind).

### 4.1 `@app/history`

```ts
import type { Money, Principal } from '@app/core';

export type TxnType =
  | 'transfer' | 'topup' | 'withdrawal' | 'payment' | 'refund'
  | 'reversal' | 'request_settlement' | 'adjustment';

export type TxnStatus = 'pending' | 'completed' | 'failed' | 'reversed';
export type TxnDirection = 'in' | 'out';

export interface Counterparty {
  readonly kind: 'user' | 'merchant' | 'bank' | 'card' | 'system';
  readonly id: string;
  readonly handle: string | null;
  readonly displayName: string;
}

/** One row as the user sees it. Exactly the shape returned by the HTTP layer. */
export interface HistoryItem {
  readonly txnId: string;
  readonly refId: string;
  readonly type: TxnType;
  readonly status: TxnStatus;
  readonly direction: TxnDirection;
  /** Signed, from this wallet's point of view. Negative = money left. Integer cents. */
  readonly amountCents: number;
  readonly currency: 'USD';
  readonly balanceAfterCents: number | null;
  readonly counterparty: Counterparty;
  readonly note: string | null;
  readonly occurredAt: string;
}

export interface HistoryFilters {
  readonly from?: string;             // ISO 8601, inclusive
  readonly to?: string;               // ISO 8601, exclusive
  readonly types?: readonly TxnType[];
  readonly statuses?: readonly TxnStatus[];
  readonly direction?: TxnDirection;
  readonly counterpartyHandle?: string;
  readonly minAmountCents?: number;   // magnitude, inclusive
  readonly maxAmountCents?: number;   // magnitude, inclusive
  readonly q?: string;                // free text over note + counterparty.display_name
}

export interface HistoryQuery {
  readonly walletId: string;
  readonly limit: number;             // 1..100
  readonly cursor?: string;
  readonly filters: HistoryFilters;
}

export interface HistoryMeta {
  /** Observed indexer lag at request time, seconds, rounded to 0.1. */
  readonly indexLagSeconds: number;
  /** true when observed lag exceeds the §5.4 contract of 5 s. */
  readonly degraded: boolean;
  /** true when OpenSearch was unreachable and this page came from the Redis page-1 cache. */
  readonly stale: boolean;
  readonly asOf: string;
}

export interface HistoryPage {
  readonly items: readonly HistoryItem[];
  readonly nextCursor: string | null;
  readonly meta: HistoryMeta;
}

export function searchHistory(q: HistoryQuery, principal: Principal): Promise<HistoryPage>;

/** Strongly consistent single-transaction read, straight from Postgres. Key lookup only. */
export function getTransaction(
  txnId: string, walletId: string, principal: Principal,
): Promise<HistoryItem | null>;

// --- cursor ---------------------------------------------------------------

export interface CursorPayload {
  readonly v: 1;
  readonly t: string;   // occurred_at of the last item on the page
  readonly i: string;   // txn_id of the last item on the page
  readonly f: string;   // sha256(canonicalJson(filters)).slice(0, 16)
}
export function encodeCursor(p: CursorPayload): string;   // base64url
export function decodeCursor(s: string): CursorPayload;   // throws InvalidCursorError

// --- indexer --------------------------------------------------------------

export interface TxnDoc {
  readonly _id: string;        // `${txnId}:${walletId}`
  readonly routing: string;    // walletId
  readonly version: number;    // event_seq
  readonly index: string;      // concrete monthly index, resolved from occurredAt
  readonly body: Record<string, unknown>;
}

/** Pure. One event in, zero to two documents out. No I/O — this is the unit-testable core. */
export function projectEvent(e: LedgerEvent): readonly TxnDoc[];

export interface IndexResult {
  readonly indexed: number;
  readonly versionConflicts: number;   // duplicate or out-of-order redelivery; not an error
  readonly failed: readonly { id: string; reason: string }[];
}
export function indexBatch(docs: readonly TxnDoc[]): Promise<IndexResult>;

export const TXN_INDEX_MAPPING: Readonly<Record<string, unknown>>;
export const TXN_INDEX_SETTINGS: (shards: number, replicas: number) => Readonly<Record<string, unknown>>;
export function monthlyIndexName(version: string, occurredAt: string): string;
```

### 4.2 `@app/notifications`

```ts
export type NotificationChannel = 'in_app' | 'push' | 'sms' | 'email';

export type NotificationKind =
  | 'transfer_received' | 'transfer_sent' | 'topup_completed' | 'topup_failed'
  | 'withdrawal_completed' | 'withdrawal_failed' | 'payment_completed'
  | 'refund_received' | 'reversal_posted' | 'request_received'
  | 'request_accepted' | 'request_declined' | 'dispute_opened'
  | 'dispute_resolved' | 'account_frozen' | 'statement_ready';

export interface NotificationMessage {
  /** `${eventId}:${userId}:${channel}` — stable across retries, the provider's dedupe key. */
  readonly notificationId: string;
  readonly userId: string;
  readonly channel: NotificationChannel;
  readonly kind: NotificationKind;
  readonly title: string;
  readonly body: string;
  /**
   * String values only. Amounts arrive here as integer-cent strings.
   * No Money instance, no nested object, no float — and nothing that could carry a PAN.
   */
  readonly data: Readonly<Record<string, string>>;
  readonly urgency: 'normal' | 'urgent';
}

export interface NotificationSendResult {
  readonly providerMessageId: string | null;
  readonly acceptedAt: string;
}

export interface NotificationProvider {
  readonly name: string;
  readonly channels: readonly NotificationChannel[];
  /** Throws on transient failure — the caller retries. Must be safe to call twice with the
   *  same notificationId; a real vendor would dedupe on it. */
  send(m: NotificationMessage): Promise<NotificationSendResult>;
}

/** v1's only implementation. Writes a structured log line and returns accepted. */
export class LogNotificationProvider implements NotificationProvider { /* … */ }

export interface NotificationPreferences {
  readonly userId: string;
  readonly pushEnabled: boolean;
  readonly smsEnabled: boolean;
  readonly emailEnabled: boolean;
  readonly quietHoursStart: number | null;
  readonly quietHoursEnd: number | null;
  readonly timezone: string;          // IANA
}

/** Pure. Decides which channels fire and when, given prefs and the clock. */
export function routeNotification(
  kind: NotificationKind,
  urgency: 'normal' | 'urgent',
  prefs: NotificationPreferences,
  now: Date,
): readonly { channel: NotificationChannel; deliverAfter: Date }[];

/** Pure. The quiet-hours calculation, separated because it is the part with the timezone bugs. */
export function nextDeliveryTime(prefs: NotificationPreferences, now: Date): Date;

/** Consumer entry point. Idempotent on eventId. */
export function handleEvent(e: LedgerEvent, provider: NotificationProvider): Promise<void>;
```

`LogNotificationProvider` is the entire delivery tier, and that is not a shortcut around the requirement. F10 is "real-time notifications for every balance-changing event", and every part of that which can be got wrong — deciding *which* events notify, fanning one event out to two users, honouring preferences, not sending twice on redelivery, deferring for quiet hours — happens strictly above the provider interface and is fully testable against a `Log` implementation that records what it was asked to send. A vendor SDK would add credentials, network flakiness and nothing testable. **Upgrade trigger:** the first real channel. At that point `send` gains a per-channel rate limiter and a bounded retry with a dead-letter, and `notifications.state` gains `'bounced'`.

### 4.3 `@app/statements`

```ts
export interface StatementJob {
  readonly id: string;                // stm_*
  readonly userId: string;
  readonly walletId: string;
  readonly periodStart: string;       // YYYY-MM-01
  readonly periodEnd: string;         // exclusive
  readonly format: 'csv';
  readonly status: 'queued' | 'generating' | 'ready' | 'failed';
  readonly rowCount: number | null;
  readonly byteSize: number | null;
  readonly sha256: string | null;
  readonly errorCode: string | null;
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly expiresAt: string;
}

/** Idempotent on (userId, periodStart, format): a repeat request returns the existing job. */
export function requestStatement(args: {
  userId: string; walletId: string; periodStart: string; format: 'csv';
}, principal: Principal): Promise<{ job: StatementJob; created: boolean }>;

/** Worker entry point. Reads Postgres, writes S3, flips status, enqueues statement.ready. */
export function generateStatement(jobId: string): Promise<void>;

export function presignStatement(
  jobId: string, principal: Principal,
): Promise<{ url: string; expiresAt: string }>;

export function listStatements(
  userId: string, cursor: string | undefined, limit: number,
): Promise<{ items: readonly StatementJob[]; nextCursor: string | null }>;
```

---

## 5. HTTP surface

All routes live in `services/read-api` and require a bearer token resolving to a `Principal` (01). `me` resolves to the principal's own wallet; there is no path in this split to another user's history — a `walletId` is never accepted from the client.

**None of these endpoints requires an `Idempotency-Key`.** The manifest's rule is scoped to money-moving POSTs and there are none here. `POST /v1/statements` is idempotent on its natural key and `POST /v1/notifications/read` is idempotent by construction; adding the header would imply a money-movement contract this split does not have.

### 5.1 History

**`GET /v1/wallets/me/transactions`**

| Query param | Type | Default | Notes |
|---|---|---|---|
| `cursor` | string | — | Opaque. Mutually exclusive with changing any filter. |
| `limit` | int | `25` | 1–100. |
| `from` / `to` | ISO 8601 | `to` = now, `from` = `to − 90d` | `from` inclusive, `to` exclusive. Range capped at 400 days; wider requests get `400 date_range_too_wide` and are told to use a statement. |
| `type` | enum, repeatable | all | `transfer`,`topup`,`withdrawal`,`payment`,`refund`,`reversal`,`request_settlement`,`adjustment` |
| `status` | enum, repeatable | all | `pending`,`completed`,`failed`,`reversed` |
| `direction` | enum | both | `in` \| `out` |
| `counterparty` | string | — | Exact handle (`@jane`) or `mer_*` id. |
| `minAmount` / `maxAmount` | int cents | — | Magnitude, inclusive. Rejects negatives and non-integers. |
| `q` | string | — | Free text, ≤ 128 chars, matched against `note` and `counterparty.display_name`. |

```json
200 OK
{
  "items": [
    { "txnId": "txn_9c1a7d3e", "refId": "ref_2f81…", "type": "transfer",
      "status": "completed", "direction": "out", "amountCents": -2500,
      "currency": "USD", "balanceAfterCents": 14213,
      "counterparty": { "kind": "user", "id": "usr_4b2", "handle": "@jane",
                        "displayName": "Jane Okafor" },
      "note": "dinner split", "occurredAt": "2026-07-12T18:42:03Z" }
  ],
  "nextCursor": "eyJ2IjoxLCJ0IjoiMjAyNi0wNy0xMlQxODo0MjowM1oiLCJpIjoidHhuXzljMWE3ZDNlIiwiZiI6ImE0ZTFiOTIwYzMzZDdmMDIifQ",
  "meta": { "indexLagSeconds": 0.4, "degraded": false, "stale": false,
            "asOf": "2026-07-12T18:42:07Z" }
}
```

`nextCursor` is `null` on the last page. There is **no total count** — `track_total_hits` is off and a count over 14 B documents is neither cheap nor useful.

| Code | Error | When |
|---|---|---|
| `400` | `invalid_cursor` | Cursor fails base64url decode, JSON parse, or version check. |
| `400` | `invalid_filter` | Unknown param, bad enum, non-integer amount, negative amount, `minAmount > maxAmount`, `from >= to`, `limit` out of range, `q` over 128 chars. |
| `400` | `date_range_too_wide` | `to − from > 400 days`. |
| `401` | `unauthorized` | No or invalid token. |
| `409` | `cursor_filter_mismatch` | Cursor's filter hash differs from the request's filters. Paging with changed filters silently skips rows; it is rejected instead. |
| `429` | `rate_limited` | Per-principal limit (Redis, 01). `Retry-After` set. |
| `503` | `history_unavailable` | OpenSearch unreachable **and** no warm page-1 cache. `Retry-After: 5`. See §8.1. |

**`GET /v1/wallets/me/transactions/:txnId`**

Strongly consistent. Reads `transactions` + `ledger_entries` by primary key from Postgres, projects the same `HistoryItem` shape, never touches OpenSearch. This is the endpoint a client hits when it holds a `txnId` from a write response and wants to confirm the row exists regardless of index lag, and the endpoint support uses when a user says "it's not in my history".

```json
200 OK   { "item": { …HistoryItem… },
           "meta": { "consistency": "strong", "source": "ledger" } }
```

| Code | Error | When |
|---|---|---|
| `401` | `unauthorized` | — |
| `403` | `transaction_forbidden` | The transaction exists but has no leg touching this principal's wallet. |
| `404` | `transaction_not_found` | No such `txn_id`. |

`403` and `404` are deliberately distinguishable. They leak only whether a `txn_*` id exists, which is unguessable, and collapsing them would make the support workflow guess.

### 5.2 Statements

**`POST /v1/statements`**

```json
{ "period": "2026-06", "format": "csv" }
```

```json
202 Accepted
{ "statementId": "stm_7c31ab", "status": "queued", "period": "2026-06",
  "format": "csv", "requestedAt": "2026-07-12T18:42:03Z",
  "expiresAt": "2033-07-12T00:00:00Z" }
```

Returns `200` with the existing job when one already exists for `(user, period, format)` — including when it is already `ready`.

| Code | Error | When |
|---|---|---|
| `400` | `invalid_period` | Not `YYYY-MM`, or not a whole calendar month. |
| `400` | `period_in_future` | `period` starts after the current month. |
| `400` | `unsupported_format` | Anything but `csv`. |
| `401` | `unauthorized` | — |
| `409` | `period_before_account_open` | Period ends before the wallet existed. |
| `429` | `rate_limited` | 10 distinct periods per user per hour. |

**`GET /v1/statements`** — cursor-paginated list of the principal's jobs, newest period first. Errors: `400 invalid_cursor`, `401`.

**`GET /v1/statements/:id`** — one job. Errors: `401`, `403 statement_forbidden`, `404 statement_not_found`.

**`GET /v1/statements/:id/download`**

```json
200 OK
{ "url": "https://…s3…/statements/usr_4b2/2026-06/stm_7c31ab.csv?X-Amz-…",
  "expiresAt": "2026-07-12T18:57:03Z", "sha256": "9f2c…", "byteSize": 20481 }
```

The URL is minted **at download time**, not at generation time, and lives 15 minutes. A presigned URL stored in a job row is a bearer token to a financial document sitting in a database column with a `SELECT` grant on it.

| Code | Error | When |
|---|---|---|
| `401` | `unauthorized` | — |
| `403` | `statement_forbidden` | Job belongs to another user. |
| `404` | `statement_not_found` | — |
| `409` | `statement_not_ready` | `status` is `queued` or `generating`. Body carries `status`. |
| `410` | `statement_expired` | `expires_at` has passed; the object is gone. |
| `422` | `statement_failed` | `status = failed`. Body carries `errorCode`. |

### 5.3 Notifications

**`GET /v1/notifications`** — the in-app inbox. Cursor-paginated over `(created_at desc, event_id desc)`, `limit` 1–100 default 25, optional `unreadOnly=true`.

```json
200 OK
{ "items": [ { "eventId": "evt_…", "kind": "transfer_received",
               "title": "You received $25.00", "body": "From Jane Okafor",
               "data": { "txnId": "txn_9c1a7d3e", "amountCents": "2500" },
               "createdAt": "2026-07-12T18:42:04Z", "readAt": null } ],
  "nextCursor": null, "unreadCount": 3 }
```

`unreadCount` is capped at 99 and computed with `LIMIT 100` — the exact count above 99 is not worth an unbounded scan. Errors: `400 invalid_cursor`, `401`.

**`POST /v1/notifications/read`** — `{ "upToCreatedAt": "2026-07-12T18:42:04Z" }` marks every in-app notification for the principal at or before that instant as read. Idempotent. `200 { "markedRead": 3 }`. Errors: `400 invalid_timestamp`, `401`.

**`GET /v1/notifications/preferences`** — returns the stored row or the defaults if absent. Errors: `401`.

**`PUT /v1/notifications/preferences`**

```json
{ "pushEnabled": true, "smsEnabled": false, "emailEnabled": true,
  "quietHours": { "start": 22, "end": 7 }, "timezone": "America/New_York" }
```

Full replacement, upserted. `quietHours: null` disables. `200` with the stored state.

| Code | Error | When |
|---|---|---|
| `400` | `invalid_preferences` | Hour outside 0–23, only one of start/end supplied, unknown field. |
| `400` | `invalid_timezone` | Not a valid IANA zone per `Intl.supportedValuesOf('timeZone')`. |
| `401` | `unauthorized` | — |

There is no preference that disables `in_app`. The inbox is the audit trail of what the user was told; a user who has silenced every channel still gets the row, and F10's "every balance-changing event" stays literally true. **Urgent** notifications (`account_frozen`, `dispute_opened`, `dispute_resolved`) ignore channel preferences and quiet hours — a frozen account the user is not told about is a support call, and these are exactly the events a fraudster would want silenced.

---

## 6. Mechanisms

### 6.1 The consistency contract

| Endpoint | Source | Guarantee | Owner |
|---|---|---|---|
| `GET /v1/wallets/me` | `accounts` row / 12's Redis cache, invalidated in-transaction | **Strong.** Never stale after a confirmed write. | 02 |
| `GET /v1/wallets/me/transactions/:txnId` | `transactions` + `ledger_entries`, PK lookup | **Strong.** | 09 |
| `GET /v1/wallets/me/transactions` | OpenSearch | **Eventual, target p99 lag < 5 s.** | 09 |
| `POST /v1/transfers` response body | The committing transaction itself | **Authoritative for that transaction.** | 02 |

The last row is the load-bearing one. When `POST /v1/transfers` returns `200`, the money has moved (N2) and the response body is the truth about that transaction. The history list is a *projection* of the truth and is allowed to be seconds behind it. A client that treats the list as the source of truth for a transaction it just performed has misread the contract.

**How lag is measured.** Every event carries `occurred_at` — the ledger commit time, stamped by `enqueueEvent` inside the write transaction, not the publish time and not the SQS enqueue time. The indexer stamps `indexed_at` when the bulk response acknowledges the document. `lag = indexed_at − occurred_at` and is the whole pipeline: outbox poll, SQS, consume, project, bulk, refresh.

Three consumers of that number:

1. **Histogram** `read_side_index_lag_seconds`, buckets `[0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 120]`, exported per event type. The SLO alarm is p99 over a 5-minute window > 5 s.
2. **A Redis gauge** `readside:lag:p99` written by the indexer once per batch with a 30 s TTL. `searchHistory` reads it for `meta.indexLagSeconds`. A missing key means the indexer is not running and reads as `Infinity` → `degraded: true`. Reading a Redis key costs the request under a millisecond; querying OpenSearch for `max(indexed_at)` per request would not.
3. **A canary.** A synthetic wallet gets a $0.01 self-transfer every 30 s, and a job records how long until it is searchable. This measures what the histogram cannot: refresh visibility, not just write acknowledgement. A document that is bulk-indexed but not yet refreshed does not exist for the user.

**When the contract is exceeded.** Nothing 500s. History keeps serving — stale results are still correct results, just incomplete at the head. The response sets `meta.degraded: true`, the alarm fires, and the indexer autoscales on SQS `ApproximateAgeOfOldestMessage` (the metric that actually tracks lag) rather than on queue depth. If lag exceeds **120 s** the API additionally sets `Warning: 199 - "history index degraded"`, which is what an operator greps for.

**What a client that just completed a transfer sees, and the UI contract.** This is the "I paid but it's not there" support ticket, and it is prevented at the contract layer rather than by making the index faster:

1. The transfer response body is authoritative. The client renders that transaction at the head of the list from its own response, immediately, with no server round-trip.
2. The client holds it there, marked locally as un-reconciled, until the same `txnId` arrives from `GET /v1/wallets/me/transactions`, then drops the local copy. Both are keyed on `txnId`, so the merge is a deduplication, not a heuristic.
3. If the client lost the response (the app was killed mid-request) it re-issues the same request with the same `Idempotency-Key` and gets the stored response back (M3) — that path is also authoritative.
4. Any client, at any time, can call `GET /v1/wallets/me/transactions/:txnId` for a strongly consistent answer about one transaction.
5. The balance never lags. `GET /v1/wallets/me` is strongly consistent, so the number at the top of the screen is right even in the window where the list is short a row. The failure that generates support tickets is *balance dropped, transaction absent* — and that combination is impossible here, because the balance is authoritative and the row is already rendered from step 1.

Step 1 is a client obligation and there is no client in this build (X8). It is written down here because it is the half of the contract the API cannot enforce — exactly like the `Idempotency-Key`-minted-once rule in §5 of requirements.md, and stated for the same reason.

### 6.2 N4 — where 150 ms goes

Peak read load is ~600 QPS (§4.2) across balance and history. Budget for a p99 history request:

| Stage | Budget | How it is held |
|---|---|---|
| TLS + Fastify routing + auth | 8 ms | Thin edge, no business logic. Token verification is a 01 concern with its own cache. |
| Validation + cursor decode | 1 ms | Pure functions, no I/O. |
| Redis lag gauge read | 1 ms | Single `GET`, pipelined with the page-1 cache lookup. |
| Page-1 cache hit | 3 ms | Terminates here for the common case — see below. |
| OpenSearch query (cache miss) | 90 ms | Routed to one shard, index-sorted, `track_total_hits: false`, `_source` returned directly. |
| Serialization | 5 ms | ≤ 100 items. |
| Headroom | 45 ms | GC, network jitter, a slow shard. |

**Where Redis sits relative to OpenSearch: strictly in front, strictly for page one, strictly unfiltered.** Key `readside:hist:{walletId}:p1`, holding the 25 most recent items as the serialized response body, TTL 60 s.

- It is populated on a cache miss by the API.
- It is **invalidated by the indexer**, not by TTL alone: after a successful bulk, the indexer `DEL`s the key for every affected `walletId`. This is the same discipline as 12's balance-cache invalidation and it is why the TTL can be long enough to be useful.
- Any request with a cursor, or with any filter other than the default date window, bypasses it entirely. Caching filtered pages would multiply the key space by the filter cross-product for a hit rate near zero.

The hit rate that matters: DAU do 3 reads/day and the overwhelming majority are "open the app, look at the last few transactions". That is page one, unfiltered, and it is what the cache is shaped for. Everything else pays the OpenSearch cost and still fits the budget.

Three index-side decisions do the rest of the work, in order of how much they matter:

1. **Routing on `wallet_id`.** Every query is single-wallet, so `?routing=` turns scatter-gather over 6 shards into one shard. p99 stops being "slowest of six".
2. **Index sort matching the default query sort.** `occurred_at desc, txn_id desc` plus `track_total_hits: false` lets segments terminate early instead of being fully scanned.
3. **Date-narrowed alias resolution.** The default 90-day window resolves to 3–4 monthly indices, not 60. A user with five years of history pays for the months they asked for.

**`GET /v1/wallets/me` is not this split's route, but N4 covers it and this split owes it one thing:** never adding a dependency to it. The balance endpoint reads one `accounts` row (or 12's Redis key). It does not consult OpenSearch, it does not consult the lag gauge, and no code in this split may make it do so. That is the entire reason it can hold a 50 ms p50 while the history index is rebuilding.

### 6.3 The indexer

`services/read-indexer`, an SQS consumer on the `read-side-index` queue that 01's outbox publisher fans out to.

```
loop:
  msgs = sqs.receiveMessage(maxMessages: 10, waitTimeSeconds: 20)   # long poll
  docs = msgs.flatMap(m => projectEvent(parse(m.body)))             # pure, 0..2 docs each
  if docs.isEmpty: deleteAll(msgs); continue
  res  = opensearch.bulk(docs, refresh: false)                      # see below on refresh
  for each item in res:
     200/201                    -> ok
     409 version_conflict       -> ok, treat as indexed (duplicate or stale redelivery)
     429 / 5xx                  -> leave message on queue, do not delete
     400 mapper_parsing         -> DLQ the message, alarm
  deleteMessageBatch(msgs where every doc succeeded)
  redis.setex('readside:lag:p99', 30, observedLag)
  redis.del(affectedWalletKeys)                                     # page-1 cache invalidation
```

**Batching.** Up to 10 messages per receive, bulk-flushed on 500 documents or 250 ms, whichever comes first. 250 ms is a twentieth of the lag budget and buys a 10–20× reduction in bulk round-trips at peak. `refresh: false` on the bulk; the index's `refresh_interval` of `1s` handles visibility. Forcing `refresh: wait_for` per bulk would guarantee visibility and destroy indexing throughput — the 1 s interval is already 5× inside the contract.

**At-least-once, and why there is no dedupe table.** SQS delivers at least once and the outbox publisher retries, so the same `event_id` will arrive twice. Every write is:

```
PUT /wallet_txn-v1-2026.07/_doc/{txnId}:{walletId}?routing={walletId}&version={event_seq}&version_type=external
```

The `_id` is derived from the event's own content, so a replay targets the same document. `event_seq` is the outbox's monotonic sequence, so a replay carries the same version and OpenSearch answers `409 version_conflict` — which the indexer counts and treats as success, because the document already holds exactly what the replay would have written. **Dedupe on `event_id` is satisfied here by deriving the document identity and its version from the event, rather than by remembering which events were seen.** No table, no TTL, no unbounded growth, and it is correct for redelivery at any distance in time.

The same mechanism fixes **out-of-order delivery**, which SQS standard queues also permit. A transaction moves `pending → completed`, emitted as two events with increasing `event_seq`. If they arrive reversed, the `completed` write lands first, then the `pending` write is rejected with `409` because its version is lower. The document keeps the newer state. Without external versioning this is a silent regression to `pending` that nothing would catch.

**Late months.** `monthlyIndexName('v1', occurredAt)` resolves the target index from the event's own `occurred_at`, so a redelivery arriving in August for a July transaction lands in `wallet_txn-v1-2026.07`. The indexer never writes through `wallet_txn_write`; that alias exists for operator convenience and for the reindex dual-write (§6.7).

**Projection.** `projectEvent` is pure and is where the transaction-not-entry model is enforced: it reads the event's `parties` array, drops every party whose account kind is internal, and emits one document per remaining party with `amount_cents` signed from that party's perspective and the *other* party as `counterparty`. An event with zero user-facing parties (a `fee_revenue`-only correction, an internal sweep) produces zero documents and its message is deleted. An event whose envelope is missing a required field (§7) produces zero documents and goes to the DLQ, because silently indexing a partial row is worse than a paged alarm.

### 6.4 Cursor pagination

Offset pagination is not available, and the reason is not aesthetic. `from: 100000` makes every shard build and discard 100,000 hits, `max_result_window` caps it at 10,000 anyway, and — worse for correctness — a new transaction arriving between page 1 and page 2 shifts every subsequent offset by one, so the user sees a row twice and never sees another. On a list that is written to continuously and read newest-first, offsets are wrong before they are slow.

The cursor is `search_after` over the composite sort key `[occurred_at desc, txn_id desc]`. `txn_id` is the tiebreaker and it is mandatory: `occurred_at` collides at millisecond resolution, and without a unique tiebreaker `search_after` either drops or repeats the colliding rows.

```
cursor = base64url(json({ v: 1, t: <occurred_at of last item>, i: <txn_id of last item>,
                          f: sha256(canonicalJson(filters)).slice(0,16) }))
```

The cursor is **not** encrypted or signed. It contains no secret — a timestamp and a `txn_id` the caller was just shown — and every request re-authorizes against the principal's own wallet, so a forged cursor can only page through the forger's own history. Signing it would add a key-rotation problem to solve nothing. **Upgrade trigger:** if a future cursor ever carries a `wallet_id` or a filter the server does not re-derive from the principal, it must be signed.

`f` is the filter fingerprint. Continuing a cursor under different filters produces a page that skips rows silently, which reads as data loss; the request is rejected with `409 cursor_filter_mismatch` instead. Newly-arrived transactions never appear mid-pagination because they sort above the cursor's position — the user's page 2 is stable even as page 1 grows underneath it, which is the other thing offsets get wrong.

### 6.5 Statement export

**Generated from Postgres, never from OpenSearch.** A statement is a financial document a user may hand to an accountant or a tax authority. It has to be exact and reproducible, and the search index is explicitly permitted to be behind and is rebuilt from scratch when a mapping changes. The index is a UI affordance; the ledger is the record.

```
POST /v1/statements
  └─ upsert statement_jobs (status=queued)          ← idempotent on (user, period, format)
  └─ withTransaction: enqueueEvent(tx, statement.requested)
  └─ 202 { statementId, status: "queued" }

services/read-indexer, statement loop
  └─ claim: UPDATE statement_jobs SET status='generating', attempts=attempts+1
             WHERE id=$1 AND status IN ('queued','generating') RETURNING *
  └─ keyset-scan ledger_entries JOIN transactions for (wallet, period), ordered by (created_at, id)
  └─ stream rows -> CSV -> S3 multipart upload      ← streamed, never buffered whole
  └─ withTransaction:
       UPDATE statement_jobs SET status='ready', s3_key, sha256, row_count, byte_size,
                                 opening_balance_cents, closing_balance_cents, completed_at
       enqueueEvent(tx, statement.ready)            ← same transaction as the status flip
  └─ notifier consumes statement.ready -> statement_ready notification

GET /v1/statements/:id/download
  └─ presign GET, 15 min -> { url, expiresAt, sha256, byteSize }
```

**Why async.** A heavy month for an active user is thousands of rows; the scan, the CSV render and the S3 upload are seconds, not milliseconds. Doing that inside a request would blow N4 for the one endpoint most likely to be hit repeatedly by an impatient user, hold a database connection from a pool sized for the write path's headroom (§4.2), and lose all its work on a client timeout. Async makes it re-runnable, cancellable, and cacheable — the second request for the same period is a `200` pointing at an object that already exists.

**Format.** CSV, RFC 4180, UTF-8 with BOM (so Excel does not mangle it), header row, one row per transaction from that wallet's perspective — the same projection as the index, from the authoritative source. Columns: `date,txn_id,ref_id,type,status,direction,amount_cents,currency,balance_after_cents,counterparty_kind,counterparty_handle,counterparty_name,note`. **Amounts are integer cents in the file**, with `amount_cents` signed. A statement that writes `25.00` invites a spreadsheet to parse it as a float, and the one rule this system does not bend is that money is an integer. The job row carries `opening_balance_cents` and `closing_balance_cents` so the file is self-checking: opening + Σ`amount_cents` = closing, and a test asserts it.

PDF is deliberately absent. **Upgrade trigger:** the first regulatory or partner requirement for a rendered statement. It is a rendering layer over the same query and the same job row, not a new mechanism.

**Storage and retention.** `s3://{bucket}/statements/{user_id}/{YYYY-MM}/{statement_id}.csv`, SSE-KMS with the PII key (§9 of requirements.md), bucket private with public access blocked, versioning on. `expires_at` is **request time + 7 years**, matching financial-record retention and outliving the 5-year hot ledger window — which is exactly why generation must happen while the period is still in Postgres. A lifecycle rule moves objects to Glacier Instant Retrieval at 90 days and expires them at 7 years; `410 statement_expired` is returned when `expires_at` has passed. **Open interaction with split 11:** a period cold-archived to Parquet before a statement was ever requested cannot be generated from live Postgres. v1 sidesteps this because 11's archive window (settled, reconciled months, 5-year retention) is far wider than any realistic statement request. §11 records it.

### 6.6 Notification fan-out

`services/notifier`, an SQS consumer on the `read-side-notify` queue. One event fans out to one *or two* users (a transfer notifies sender and recipient) and to one or more channels per user.

```
handleEvent(e):
  recipients = recipientsFor(e)                       # pure: [{ userId, kind, urgency }]
  for r in recipients:
    prefs    = loadPreferences(r.userId)              # row or defaults
    channels = routeNotification(r.kind, r.urgency, prefs, now)   # pure
    rows     = [ in_app always ] ++ channels
    INSERT INTO notifications (event_id, user_id, channel, …, state)
      VALUES … ON CONFLICT (event_id, user_id, channel) DO NOTHING
      RETURNING event_id, user_id, channel                        # ← the claim
    for each row actually returned by RETURNING:
       if state = 'suppressed'      -> done, nothing to send
       elif deliver_after > now     -> done, the sweeper will pick it up
       else                          -> provider.send(msg); UPDATE … SET state='sent', sent_at=now()
  deleteMessage
```

**Dedupe.** The primary key `(event_id, user_id, channel)` with `ON CONFLICT DO NOTHING … RETURNING` is a claim: exactly one delivery of the event wins the insert and is the only one that calls `provider.send`. A redelivery inserts nothing, gets an empty `RETURNING`, sends nothing, and deletes the message. This is why the notifier has a dedupe table when the indexer does not — indexing is naturally idempotent, sending is not, and "did I already send this" is a question only durable state can answer.

Suppressed deliveries are **written as rows** with `state='suppressed'` and a `suppress_reason`, not skipped. A skipped channel leaves nothing for a redelivery to collide with, so the second delivery would re-evaluate preferences — and if the user enabled push in the intervening second, it would send. Writing the suppression makes the decision as durable as the send.

**The crash window.** A crash between the `INSERT` and a successful `send` leaves a row in `queued`. A sweeper claims rows with `state='queued' AND deliver_after <= now()` older than 60 s, `attempts < 5`, `FOR UPDATE SKIP LOCKED`, and sends them. So the honest guarantee is: **at most one send per `(event_id, user_id, channel)` once a send has been acknowledged; at least one send overall.** Exactly-once delivery across a process boundary is not achievable and this spec does not claim it. What it does claim, and tests, is that ordinary at-least-once *event redelivery* — the common case, and the one non-negotiable #6 is about — never produces a second push. `attempts >= 5` moves the row to `failed` and alarms; it does not retry forever.

**Per-channel routing.**

| Kind | in_app | push | sms | email | urgency |
|---|---|---|---|---|---|
| `transfer_received`, `refund_received` | always | if enabled | no | no | normal |
| `transfer_sent`, `payment_completed` | always | if enabled | no | no | normal |
| `topup_completed`, `withdrawal_completed` | always | if enabled | no | if enabled | normal |
| `topup_failed`, `withdrawal_failed` | always | if enabled | if enabled | if enabled | normal |
| `request_received`, `request_accepted`, `request_declined` | always | if enabled | no | no | normal |
| `reversal_posted` | always | if enabled | no | if enabled | normal |
| `dispute_opened`, `dispute_resolved` | always | **forced** | no | **forced** | urgent |
| `account_frozen` | always | **forced** | **forced** | **forced** | urgent |
| `statement_ready` | always | no | no | if enabled | normal |

SMS is off by default and reserved for failure and urgent kinds. It is the channel with a real per-message cost and the highest annoyance ceiling; defaulting it on would be a decision made by a table rather than by a user.

**Quiet hours.** `nextDeliveryTime` converts `now` into the user's IANA zone, and if the local hour falls inside `[start, end)` — wrapping across midnight when `start > end`, which is the normal case — returns the next local `end` boundary as `deliver_after`; otherwise `now`. `in_app` ignores quiet hours entirely (it makes no sound). Urgent kinds ignore them. Rows with a future `deliver_after` are picked up by the same sweeper as the crash window, which is why quiet hours cost roughly nothing to implement: it is one pure function and a column the sweeper already reads.

### 6.7 Reindex from scratch

The mapping will change. `dynamic: strict` guarantees that adding a field is a deliberate act, and OpenSearch will not let most field changes happen in place. The procedure rebuilds ~14 B documents with the old index serving throughout.

1. **Create.** `wallet_txn-v2-YYYY.MM` for every month in retention, with the new mapping and `refresh_interval: -1`, `number_of_replicas: 0` — bulk indexing into an index that is not refreshing and not replicating is several times faster.
2. **Dual-write.** Point `wallet_txn_write` at both `v1` and `v2` current-month indices and switch the indexer to write both versions for every event. `wallet_txn_read` still resolves to `v1` only, so every read is unaffected. From this moment forward no new event can be missed by `v2`, which is what makes the backfill's cutoff safe.
3. **Backfill.** `reindex_jobs` row; keyset-scan `transactions` joined to `ledger_entries` in `(created_at, id)` order — never `OFFSET`, for the same reason §6.4 gives — projecting each row through the *same* `projectEvent` code path the indexer uses, so a backfilled document and a live-indexed one are byte-identical. Cursor persisted to `reindex_jobs` every batch, so an interrupted backfill resumes rather than restarts. Runs against a Postgres reader with a statement timeout and a throttle; it must never be the reason the write path loses connection-pool headroom. **`_version` for backfilled documents is the `event_seq` recorded on the transaction**, so a live event that overtakes the backfill wins and the backfill's older version is rejected as a `409` — the two writers cannot fight.
4. **Settle.** `refresh_interval` back to `1s`, replicas back to 1, `_forcemerge` older months to 1 segment.
5. **Verify.** Per-month document counts `v1` vs `v2` within tolerance (`v2` ≥ `v1`; late events land in both). A random sample of 10,000 `_id`s compared field-by-field. Both a query and a gate: a mismatch aborts.
6. **Swap.** One atomic `POST /_aliases` moving `wallet_txn_read` from every `v1` index to every `v2` index. Atomic across all indices, so no request ever sees a half-swapped alias.
7. **Drain and drop.** Keep `v1` and the dual-write for 7 days. Rollback is the reverse alias call and takes seconds. After 7 days, stop dual-writing and delete `v1`.

Total downtime: none. Total read impact: none until step 6, and step 6 is a metadata operation. What it costs instead is disk — both versions coexist for a week, which is the trade, and it is stated in the runbook so nobody is surprised by the storage alarm.

**v1's answer is simpler than the above and that is fine:** at project scale the backfill is a single job reading a few thousand transactions and takes seconds. Steps 2 and 5 exist because the procedure has to be the one that works at 14 B documents, not the one that works against the seed data. The code path is the same either way; only the runtime differs.

---

## 7. Events

### 7.1 Consumed

01's outbox publisher fans domain events to SNS, and this split owns two SQS subscriptions: `read-side-index` and `read-side-notify`. They are separate queues on purpose — a poisoned notification must not stall indexing, and an OpenSearch outage must not stop notifications.

| Event | Emitter | Indexed | Notified | Notes |
|---|---|---|---|---|
| `transfer.completed` | 02 | ✓ | ✓ both users | Two documents, opposite signs. |
| `transfer.failed` | 02 | ✓ (status → `failed`) | sender only | |
| `hold.placed` | 02 | ✓ (`status: pending`) | no | A pending row appears; the user sees it as in-flight. |
| `hold.settled` | 02 | ✓ (→ `completed`) | no | The owning flow's own event notifies. |
| `hold.released` | 02 | ✓ (→ `failed`) | no | |
| `topup.initiated` / `.completed` / `.failed` | 05 | ✓ | on `.completed`, `.failed` | |
| `withdrawal.initiated` / `.completed` / `.failed` | 05 | ✓ | on `.completed`, `.failed` | |
| `payment.completed` | 07 | ✓ | ✓ payer + merchant | Fee leg is dropped from projection. |
| `payment.refunded` | 07 | ✓ (new `refund` txn) | ✓ payer | |
| `merchant_payout.completed` | 07 | ✓ merchant only | ✓ merchant | |
| `request.created` / `.accepted` / `.declined` / `.expired` | 08 | `.accepted` only | ✓ counterparty | A pending request is not a transaction; only its settlement is. |
| `dispute.opened` / `.resolved` | 10 | no | ✓ urgent | |
| `reversal.posted` | 10 | ✓ (new `reversal` txn) | ✓ | Never edits the reversed document. M9 shape, preserved in the index. |
| `account.frozen` | 10 / 06 | no | ✓ urgent, all channels | |
| `statement.ready` / `.failed` | **09** | no | ✓ | This split's own loop-closing event. |

### 7.2 Required envelope

The emitting split owns its payload. This split requires the following fields to be present, and this is the one cross-split contract the manifest left implicit that has to be pinned down here:

| Field | Type | Required for | Meaning |
|---|---|---|---|
| `event_id` | uuid | all | Dedupe key. Non-negotiable #6. |
| `event_seq` | bigint | all | The outbox row's monotonic sequence. Becomes the OpenSearch external version. |
| `type` | string | all | Dotted event type from the table above. |
| `occurred_at` | ISO 8601 | all | **Ledger commit time**, stamped inside the write transaction. The lag numerator. Not publish time. |
| `txn_id` | `txn_*` | indexed events | Document identity. |
| `ref_id` | string | indexed events | Ledger linkage. |
| `txn_type`, `txn_status` | enum | indexed events | Map to `type` / `status`. |
| `parties[]` | array | indexed events | One element per leg: `{ accountId, accountKind, walletId \| null, userId \| null, direction, amountCents }`. |
| `counterparty_display[]` | array | indexed events | `{ userId \| merchantId, handle \| null, displayName }` for each user-facing party. |
| `note` | string \| null | indexed events | Free-text search target. |
| `subject_user_ids[]` | string[] | notified events | Who is told. Empty means nobody is. |

An event missing a required field is **not** indexed and is **not** guessed at — it goes to the DLQ with an alarm. A history row assembled from a partial event is a wrong number on a screen about money.

### 7.3 Emitted

`statement.ready` and `statement.failed`, both via `enqueueEvent(tx, …)` inside the transaction that flips `statement_jobs.status`. Payload: `{ statementId, userId, period, format, status, errorCode? }`. No S3 URL in the payload — the URL is minted at download time (§5.2) and an event body is not a place to put a bearer token.

These are the only events this split emits, and they exist so the statement notification travels the same at-least-once, dedupe-on-`event_id` path as every other notification, rather than the statement worker calling the notifier directly and inventing a second delivery mechanism.

---

## 8. Failure modes

### 8.1 OpenSearch unavailable

**History `503`s. It does not fall back to Postgres.**

The tempting fallback — serve history from `transactions` and `ledger_entries` when the index is down — is the wrong call, and specifically because of the degradation ladder in §9 of requirements.md: *full service → read-only → outage*, so a database incident degrades reads last, not first. A fallback inverts that. An OpenSearch outage would redirect ~600 QPS of arbitrary filtered queries onto a 14.6-billion-row partitioned table sized for point lookups on the write path. Those queries have no supporting index (there is no `(wallet_id, occurred_at)` index on `ledger_entries` and adding one costs the write path), they would saturate the connection pool that §4.2 identifies as the write path's real constraint, and they would turn a degraded read into an inability to move money. **The blast radius of a search outage must stay inside search.**

What actually happens, in order:

| Condition | Response |
|---|---|
| OpenSearch down, page-1 cache **warm**, request is unfiltered page 1 | `200` with cached items and `meta.stale: true`, `meta.degraded: true`. The home screen still renders. |
| OpenSearch down, anything else | `503 history_unavailable`, `Retry-After: 5`. |
| `GET /v1/wallets/me/transactions/:txnId` | **Unaffected.** Postgres PK lookup. Still `200`. |
| `GET /v1/wallets/me` | **Unaffected.** 02's route, no OpenSearch dependency (§6.2). |
| `POST /v1/statements`, generation, download | **Unaffected.** Statements are generated from Postgres (§6.5). |
| Notifications | **Unaffected.** Separate queue, separate service, no OpenSearch dependency. |

So a total search outage costs the filtered-history view and nothing else. Balance, single-transaction reads, statements, notifications and every write path keep working. The circuit breaker opens after 5 consecutive failures or a 2 s timeout, half-opens after 10 s, and the API stops issuing queries while open rather than queueing them behind a dead socket.

### 8.2 Indexer lag exceeds the contract

Lag is a spectrum, and the response is graded rather than binary. Nothing in this ladder returns an error: stale history is incomplete, not wrong, and a `503` on a list that is 20 seconds behind would be a worse experience than the list.

| Observed p99 lag | API behaviour | Operational response |
|---|---|---|
| < 5 s | `meta.degraded: false` | Normal. |
| 5–120 s | `meta.degraded: true` | SLO alarm. Indexer scales out on SQS `ApproximateAgeOfOldestMessage`. |
| > 120 s | `meta.degraded: true` + `Warning: 199 - "history index degraded"` | Page. |
| Gauge key absent (indexer dead) | `indexLagSeconds: null`, `degraded: true` | Page immediately — a missing gauge is a stopped consumer, not a fast one. |

**Root causes and what each looks like.** A bulk-rejection storm shows as `429`s and a rising `versionConflicts`-free failure count — the fix is backpressure, not more consumers, and the indexer already leaves rejected messages on the queue rather than dropping them. A hot single wallet (a viral merchant) shows as lag concentrated on one routing value; it is the read-side twin of M8 and the mitigation is the same shape — the affected wallet's writes serialize behind each other while everything else stays fast. A mapping conflict shows as `400 mapper_parsing` and DLQ growth, and does not cause lag at all because those messages leave the queue.

**The queue is the buffer, and it is durable.** Nothing is lost while the indexer is behind — the events sit in SQS with a 14-day retention, and when the indexer catches up the documents appear with their original `occurred_at`, so they sort into the correct historical position rather than bunching at the head. A user who checks back later sees a correct list, not a reordered one. This is why `occurred_at` must be commit time and not index time; using index time would make a lag incident permanently visible in every affected user's history ordering.

### 8.3 Duplicate event delivery

At-least-once is the contract, so this is the normal case, not the failure case.

| Consumer | Second delivery does | Mechanism |
|---|---|---|
| Indexer | Nothing. `409 version_conflict`, counted, message deleted. | Document `_id` derived from the event + `event_seq` as external version (§6.3). |
| Indexer, *stale* redelivery after a status change | Nothing. The older `event_seq` loses. | Same. This is the one that matters — it prevents a `completed` row silently reverting to `pending`. |
| Notifier | Nothing. `ON CONFLICT DO NOTHING` returns no row, so no `send` is called. | PK `(event_id, user_id, channel)` (§6.6). |
| Notifier, suppressed channel | Nothing. The suppression is a stored row, so it collides too. | Same. |
| Statement worker | Nothing. The claim `UPDATE` matches zero rows for an already-`ready` job. | Conditional claim on `status`. |

### 8.4 Everything else

| Failure | Behaviour |
|---|---|
| Event missing a required envelope field (§7.2) | Zero documents, message to DLQ, alarm. Never a partially-populated row. |
| `LogNotificationProvider.send` throws | Row stays `queued`, `attempts` increments, sweeper retries. `attempts >= 5` → `failed` + alarm. No infinite retry. |
| Statement worker crashes mid-generation | Job stays `generating`; the claim `UPDATE` accepts `generating` older than 15 min and re-runs. S3 multipart upload is aborted by a 1-day lifecycle rule. Regeneration is deterministic — same period, same rows, same bytes. |
| S3 unavailable during generation | Job stays `generating`, `attempts` increments, retried with backoff. `attempts >= 3` → `failed` with `errorCode: storage_unavailable`, `statement.failed` emitted, user notified. |
| Redis unavailable | Page-1 cache misses and the lag gauge reads absent → every request goes to OpenSearch and `degraded` reads `true`. Correct but slower, and the `degraded` flag is a false positive. Acceptable: Redis being down is already an incident. |
| Presigned URL leaked | 15-minute lifetime; the object is not public; regenerating the URL does not extend the leaked one. No URL is ever persisted. |
| Clock skew between services | `occurred_at` comes from one place — the ledger's commit — so lag is measured against a single clock, and skew shows up as a negative lag, which is clamped to 0 and logged. |
| Indexer writing to a month whose index does not exist | Auto-create is **disabled** (`action.auto_create_index: false`). A missing index is a `400`, DLQ, and alarm — an auto-created index would silently have dynamic mapping and no routing requirement, which is worse than a page. A scheduled job pre-creates next month's index 7 days ahead. |

---

## 9. Test plan

TDD throughout. Integration tests run against the live Compose stack — Postgres `55433`, LocalStack `54567`, Redis `56380`, OpenSearch `59201`. Testing an OpenSearch mapping against a mock tests the mock, so every mapping, routing, versioning and query-shape assertion below runs against the real container.

### 9.1 Index and mapping (integration)

| Test | Asserts |
|---|---|
| `mapping applies cleanly and is strict` | The literal `TXN_INDEX_MAPPING` creates an index; a document with an unmapped field is rejected with `strict_dynamic_mapping_exception`. |
| `routing is required` | Indexing without `?routing=` is rejected. This is the N4 guarantee; if routing becomes optional the p99 degrades silently. |
| `balance_after_cents is not searchable` | A term query on it errors. Confirms `index: false` survived. |
| `note analysis` | "Dinner Split" matches `q=dinner`, `q=splitting`, and `q=DINNER`; does not match `q=lunch`. |
| `index sort is set` | `occurred_at desc, txn_id desc` present in settings — the early-termination premise. |
| `auto_create_index disabled` | Writing to a nonexistent monthly index errors rather than creating one. |

### 9.2 Projection (unit, pure)

| Test | Asserts |
|---|---|
| `transfer produces two documents with opposite signs` | Sender `-2500`, recipient `+2500`; each carries the other as `counterparty`; both share `txn_id` and `ref_id`; `_id`s differ. |
| `three-leg merchant payment produces two documents` | Payer `-2500`, merchant `+2450`; **no document for `fee_revenue`**. The fee is not a user-facing row. |
| `internal-only event produces zero documents` | A `funding_clearing`↔`suspense` sweep yields `[]`. |
| `missing envelope field produces zero documents and signals DLQ` | Per §7.2, for each required field. |
| `abs_amount_cents is the magnitude` | Holds for both signs. |
| `signed amount is always an integer` | Property test over random cents; no float ever appears in a document. |

### 9.3 The consistency contract

| Test | Asserts |
|---|---|
| **`lag from ledger commit to searchable is under 5 s`** | End-to-end against the real stack: `POST /v1/transfers`, then poll `GET /v1/wallets/me/transactions` until the `txnId` appears, measuring from the transfer's `createdAt`. **Fails if > 5 s.** This is the §5.4 contract as an executable assertion and it is the single most important test in this split. Run with 200 transfers to get a p99, not one sample. |
| `lag is measured from commit time, not index time` | A document indexed late still carries the original `occurred_at` and sorts into its historical position, not at the head. |
| `balance is strongly consistent while history lags` | Pause the indexer. `POST /v1/transfers` → `GET /v1/wallets/me` reflects the new balance immediately; `GET /v1/wallets/me/transactions` does not yet contain the row; `GET /v1/wallets/me/transactions/:txnId` **does**. This is the anti-support-ticket test — it proves every claim in §6.1 in one run. |
| `degraded flag flips` | With the indexer paused past 5 s, `meta.degraded` is `true`; after resume and catch-up it returns to `false`. |
| `absent lag gauge reads as degraded` | Delete the Redis key → `indexLagSeconds: null`, `degraded: true`. |

### 9.4 Query surface

| Test | Asserts |
|---|---|
| `cursor pagination is stable under concurrent writes` | Index 100 transactions, read page 1, index 10 more, read page 2 via cursor — **no duplicates, no skips**, and the 10 new rows do not appear. The property offset pagination cannot provide. |
| `tiebreaker handles identical timestamps` | 50 transactions sharing one millisecond paginate completely, each returned exactly once. |
| `cursor_filter_mismatch` | A cursor from an unfiltered query, replayed with `type=topup`, returns `409`. |
| `invalid cursor` | Truncated, non-base64, wrong `v` → `400 invalid_cursor`, never a 500. |
| `each filter dimension` | Date range, type, status, direction, counterparty handle, amount range, free text — one test each, plus one combining all seven. |
| `amount range is magnitude` | `minAmount=1000` returns both a `-2500` and a `+2500` row. |
| `no cross-wallet leakage` | Two wallets, interleaved transfers; each principal's history contains only its own documents, and no request parameter can change that. |
| `403 vs 404 on single-transaction read` | Another user's real `txnId` → `403`; a fabricated one → `404`. |

### 9.5 Indexer

| Test | Asserts |
|---|---|
| `duplicate event delivery indexes once` | Same event twice → one document, `versionConflicts: 1`, no error. |
| **`concurrent duplicate delivery`** | Two `indexBatch` calls for the same event via `Promise.all` → one document, correct content, no exception. Genuinely concurrent, not sequential. |
| `out-of-order delivery keeps the newer state` | Deliver `completed` (seq 200) then `pending` (seq 100) → document reads `completed`. The regression this design exists to prevent. |
| `page-1 cache invalidated on index` | Warm the cache, index a new transaction, re-read → the new row is present without waiting for the 60 s TTL. |
| `late month routes to the right index` | An event with a July `occurred_at` consumed in August lands in `wallet_txn-v1-2026.07`. |
| `bulk rejection leaves the message on the queue` | Simulated `429` → message not deleted, retried, eventually indexed. Nothing lost. |

### 9.6 Notifications

| Test | Asserts |
|---|---|
| **`duplicate event does not send two notifications`** | Same `transfer.completed` delivered twice → `LogNotificationProvider` recorded **exactly one** send per `(user, channel)`, and one `notifications` row per PK. The F10 correctness test. |
| **`concurrent duplicate delivery does not send twice`** | Two `handleEvent` calls for the same event via `Promise.all`, against the real Postgres → exactly one send. Proves the `ON CONFLICT … RETURNING` claim under genuine concurrency, which is the only way it can be proven. |
| `one transfer notifies both parties` | Sender gets `transfer_sent`, recipient gets `transfer_received`, distinct rows, distinct bodies. |
| `disabled channel is recorded as suppressed` | `pushEnabled: false` → a `push` row with `state='suppressed'`, no send — **and** a redelivery still sends nothing. |
| `in_app cannot be disabled` | Every channel off → the `in_app` row still exists. F10 stays literally true. |
| `quiet hours defer` | 23:00 local with quiet hours 22–07 → `deliver_after` is the next local 07:00; the sweeper sends it then and not before. |
| `quiet hours wrap midnight` | 02:00 local inside a 22–07 window is deferred, 08:00 is not. |
| `quiet hours respect the user's timezone` | Same UTC instant, two users in `America/New_York` and `Asia/Tokyo`, opposite deferral outcomes. |
| `urgent bypasses everything` | `account_frozen` with every channel disabled and quiet hours active → sends on all four channels immediately. |
| `crash between insert and send is recovered` | Insert a `queued` row, do not send, age it past 60 s → the sweeper sends it exactly once. |
| `send failures stop at five attempts` | A throwing provider → `state='failed'` after 5, no sixth call. |
| `notification data carries no float and no PAN` | Every `data` value is a string; amounts are integer-cent strings; a schema test asserts no key resembles a card field. |

### 9.7 Statements

| Test | Asserts |
|---|---|
| `statement is generated from Postgres, not the index` | Wipe the OpenSearch index entirely, then generate → the CSV is complete and correct. |
| `opening + sum = closing` | The self-check in §6.5, over a generated month with mixed types. |
| `amounts in the file are integer cents` | No `.` in any amount column, for every row. |
| **`concurrent requests create one job`** | Two `POST /v1/statements` for the same period via `Promise.all` → one `statement_jobs` row, both responses carry the same `statementId`. |
| **`concurrent workers generate once`** | Two `generateStatement` calls for the same job via `Promise.all` → one S3 object, one `statement.ready` event. |
| `download lifecycle` | `409` while `queued`, `200` with a presigned URL once `ready`, `410` past `expires_at`. |
| `presigned URL is short-lived and not persisted` | `expiresAt` ≈ 15 min; no column and no event payload anywhere contains a presigned URL. |
| `statement of another user` | `403 statement_forbidden`. |
| `empty period` | A month with no transactions produces a header-only CSV and `status: ready` — not `failed`. An accountant asking for an empty month gets an empty statement, not an error. |
| `statement.ready notifies` | The event flows through the notifier and produces a `statement_ready` notification. Closes the loop through the real path. |

### 9.8 The by-construction claim (§9 of requirements.md)

| Test | Asserts |
|---|---|
| **`notifier_rw has no ledger privilege`** | `has_table_privilege('notifier_rw', t, p)` is `false` for every `p` in `SELECT, INSERT, UPDATE, DELETE, TRUNCATE` and every `t` in `ledger_entries, accounts, transactions, holds`. |
| `read_side_ro cannot write the ledger` | `SELECT` true; `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE` all false on the same four tables. |
| `no import path to a ledger write` | A lint rule (`no-restricted-imports`) forbids `services/notifier` and `packages/notifications` from importing `postEntries`, `placeHold`, `settleHold`, `releaseHold` or anything under `@app/ledger/write`. A static check asserts the rule is configured and that the packages do not import them. |
| `attempting a ledger write as notifier_rw fails` | An actual `INSERT INTO ledger_entries` on a `notifier_rw` connection raises `42501 insufficient_privilege`. Proof, not configuration review. |

Split 13 re-runs 9.8 as part of its audit. It is written here rather than only there because a claim verified only by the auditing split is a claim the owning split never had to hold itself to.

### 9.9 Reindex

| Test | Asserts |
|---|---|
| `backfill reproduces live indexing byte-for-byte` | Index N transactions live, backfill the same N into a `v2` index from Postgres, compare every document field-by-field. Identical. Proves both paths share `projectEvent`. |
| `dual-write covers the backfill window` | Start dual-write, index new events during a backfill, swap → `v2` contains both backfilled and live documents, none missing, none duplicated. |
| `alias swap is atomic and reads never break` | Read continuously through the swap → every response is `200` and no response mixes `v1` and `v2` documents. |
| `interrupted backfill resumes` | Kill mid-run, restart → completes from the persisted cursor, no duplicate documents (the external version makes a re-run harmless). |
| `live event beats a backfilled one` | A newer live `event_seq` written during backfill is not overwritten by the backfill's older version. |

---

## 10. Definition of done

1. **F9 — history.** `GET /v1/wallets/me/transactions` serves cursor-paginated, filtered, free-text-searchable history from OpenSearch, with every filter in §5.1 and every error code implemented. `GET /v1/wallets/me/transactions/:txnId` serves a strongly consistent single transaction from Postgres.
2. **F9 — statements.** Monthly CSV statements generate from Postgres to S3 asynchronously, notify on completion, and download via a presigned URL minted at request time. Integer cents in the file; opening + Σ = closing asserted by a test.
3. **F10 — notifications.** Every event in §7.1's notified column produces exactly one notification per `(event, user, channel)` through `NotificationProvider`. `LogNotificationProvider` ships. Preferences, per-channel routing, quiet hours with correct timezone and midnight wrap, and urgent bypass all implemented and tested.
4. **N4.** p50 < 50 ms and p99 < 150 ms for `GET /v1/wallets/me/transactions`, measured against the Compose stack with a seeded index at realistic per-wallet depth. Routing, index sort, `track_total_hits: false` and the Redis page-1 cache all in place. Nothing this split adds touches `GET /v1/wallets/me`.
5. **N6.** The §6.1 contract table is implemented as written: strong on balance and single-transaction reads, eventual with a measured p99 < 5 s on the list. The lag test in §9.3 passes. `meta.degraded` flips correctly in both directions.
6. **At-least-once handled by construction.** Duplicate delivery is a no-op for all three consumers, proven by the concurrent `Promise.all` tests in §9.5, §9.6 and §9.7 — not by sequential calls in a suggestive order.
7. **Reindex works.** The full procedure in §6.7 runs end to end against the Compose stack with reads served throughout, and is written up as a runbook alongside the code.
8. **The ledger is unreachable from here.** All four tests in §9.8 pass. `notifier_rw` cannot name a ledger table; no package in this split imports a ledger write primitive.
9. **No PAN, no float, no second `Money`.** Amounts are integer cents in the index, in the CSV, in notification `data`, and in every response body. `@app/core`'s `Money` is the only definition used.
10. **`AWS_ENDPOINT_URL` and nothing else.** No `isLocal`, no `NODE_ENV` branch, in the OpenSearch client, the S3 client, or the SQS consumers. Shard and replica counts come from config.
11. **Every test in §9 exists and passes** against the live Compose stack, written test-first.

---

## 11. Open questions for the plan

1. **Does 01's published event envelope expose a monotonic `event_seq`?** §6.3's entire idempotency and ordering story rests on the outbox row's sequence surviving into the published message. If 01 publishes only `event_id` and not the sequence, this split needs either an ordering field added to the envelope or a fallback to `occurred_at` as the version — which is weaker, because two events for one transaction can share a millisecond. **Settle with 01 before planning.**

2. **Do merchants read history through this split?** 07 owns `merchant_payout` accounts and `mer_*` identities, and §7.1 indexes a merchant-side document for `payment.completed` and `merchant_payout.completed`. Whether merchants query it through `GET /v1/wallets/me/transactions` with a merchant principal, or through a 07-owned endpoint that calls `searchHistory`, is a boundary between 09 and 07 that neither requirements.md nor the manifest settles. The index shape supports both; the route ownership needs deciding.

3. **Who supplies counterparty display names?** §7.2 requires emitters to include `counterparty_display[]`, because this split has no user or merchant table and adding a join to a foreign split's table on the read path would be both a layering violation and an N4 risk. This makes every emitting split (02, 05, 07, 08, 10) responsible for denormalizing a name into its event. Confirm that is acceptable, and confirm with 03 what happens to already-indexed documents when a user changes their display name — v1's answer is that history keeps the name as it was at the time, which is arguably the correct behaviour for a financial record but should be a decision rather than an accident.

4. **Should `hold.placed` surface a `pending` row before the rail confirms?** §7.1 says yes, and it makes an in-flight cash-out visible, which is what users expect. But it also means a top-up that ultimately fails appears in history and then flips to `failed` — a row that appeared and changed. The alternative (index only on settlement) makes in-flight money invisible for T+2, which is worse. Flagged because it is a product call, not a technical one, and 05 owns the saga states that drive it.

5. **Statements for cold-archived periods.** §6.5 generates from live Postgres, and 11 cold-archives settled months to Parquet at 5 years while statement retention is 7. The windows do not collide in this build and v1 deliberately does not handle it. Confirm with 11 that its archive policy leaves generated statements untouched, and record the upgrade trigger: the first statement request for a period no longer in Postgres requires reading the Parquet archive, which is a new code path in this split.

6. **N6's split between 02 and 09**, per the header note. The manifest assigns it to both, which its own §11 forbids. This spec proceeds on "02 owns strong, 09 owns eventual" because that is the only division under which both splits' §3 descriptions make sense, but the manifest is binding and the ambiguity should be closed in writing before 13 audits requirement coverage and finds one requirement with two claimants. The same pattern exists for N1 (02 and 11); not this split's to resolve, but worth raising once.
