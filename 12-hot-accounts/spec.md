# Split 12 — Hot Accounts

**Requirements owned:** M8 (hot accounts) · N10 (scalability — and the one contention pattern sharding
cannot reach)
**Depends on:** 01 — `Money`, `withTransaction`, `enqueueEvent`, `Principal`, `idempotent()`, config, AWS
clients, logging. 02 — **pattern**: 12 wraps 02's write path and its balance read; it extends neither and
changes no signature in `@app/ledger`.
**Consumed by:** nothing directly. 07's viral `merchant_payout` row is the primary beneficiary, 02's
`POST /v1/transfers` the second.

---

## 1. Purpose

One mechanism above an already-correct write path: writes to a small named set of accounts are serialized
through an SQS FIFO queue instead of racing for one row lock, and the Redis balance cache is invalidated on
every ledger commit so it can never answer with a number the ledger has superseded.

The load-bearing claim is what this split does **not** do. 02's sorted `FOR UPDATE` under `SERIALIZABLE`
remains the correctness mechanism for every write, queued or direct. The queue is a contention mitigation:
if it is empty, misrouted, drained early, doubly delivered or entirely bypassed, the ledger is still exactly
right — merely slower. Every choice below follows from refusing to let a queue become load-bearing for N1.

---

## 2. Scope

### In scope

| Area | Detail |
|---|---|
| Designation | `hot_accounts`, `cold → hot → draining → cold`, manual and automatic promotion, drain-before-demote |
| Routing | In-process hot-set snapshot, the any-participant-hot rule, `MessageGroupId` selection |
| Queue | `wallet-hot-writes.fifo` + DLQ, attributes, message shape, consumer topology |
| Async write record | `hot_writes` — durable command, enqueue-recovery source, and the outcome a `202` cannot carry |
| `postRouted` | The one wrapper 02's and 07's posting call sites move to |
| Balance cache | `wal:bal:*`, guarded populate, invalidate-after-commit, version fence |
| HTTP | Queued-write status poll + the operator designation surface |

### Out of scope (and which split owns it instead)

| Not here | Owner | Note |
|---|---|---|
| `postEntries`, holds, `getBalance`, the ledger schema, sorted-order locking, `40001` retry | 02 | Called unchanged. A required change to any `@app/ledger` signature means 12 designed something wrong |
| `accounts.balance_cents` — the *Postgres* cache written in the posting transaction (manifest §6.5) | 02 | Two different caches; §6.7 keeps them straight |
| `withTransaction`, outbox, `Money`, `idempotent()` | 01 | Imported |
| Risk assessment and the 50 ms gate | 06 | Unchanged, still called **before** any routing decision |
| Merchant fee legs, capture semantics, payout batches | 07 | 07 decides the legs; 12 decides which process posts them |
| Saga steps, rail calls, compensation, reversals, corrections | 05, 10, 11 | **Ineligible for the hot path** (§6.2) and unchanged |
| History indexing, notifications | 09 | Consumes identical events on both paths |
| Consumer autoscaling, alarm wiring, dashboards | 13 | 12 exports the metrics; 13 pages on them |
| Four-eyes on designation | — | Not built. Designation moves no money; 10's four-eyes is for reversals |

---

## 3. Data model

Migrations `infra/migrations/12xx_*.sql` — 01 §3.2 reserves `1200`–`1299` for this split.

```sql
CREATE TYPE hot_account_state  AS ENUM ('cold', 'hot', 'draining');
CREATE TYPE hot_account_reason AS ENUM ('manual', 'auto_contention');
CREATE TABLE hot_accounts (
  account_id         TEXT PRIMARY KEY REFERENCES accounts (id),
  state              hot_account_state  NOT NULL,
  reason             hot_account_reason NOT NULL,
  actor_id           TEXT        NULL,          -- support principal; NULL for auto
  note               TEXT        NULL CHECK (length(note) <= 280),
  promoted_at        TIMESTAMPTZ NULL,
  drain_started_at   TIMESTAMPTZ NULL,
  drain_marker_ref   TEXT        NULL,          -- the sentinel that proves the drain (§6.5)
  demoted_at         TIMESTAMPTZ NULL,
  last_transition_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_hot_state_coherent CHECK (
       (state = 'hot'      AND promoted_at IS NOT NULL AND demoted_at IS NULL)
    OR (state = 'draining' AND promoted_at IS NOT NULL AND drain_started_at IS NOT NULL
                           AND drain_marker_ref IS NOT NULL AND demoted_at IS NULL)
    OR (state = 'cold'     AND demoted_at IS NOT NULL))
);
CREATE INDEX idx_hot_accounts_active ON hot_accounts (account_id) WHERE state <> 'cold';
```

Demoted rows are **kept, not deleted**: `last_transition_at` is the flap-cooldown source, and the row is the
history an operator wants when the account goes hot again next payday.

`hot_writes` is the durable record of a posting accepted but not yet applied. It exists because a `202`
cannot carry an outcome, and it doubles as the enqueue-recovery source and the per-account depth gauge.

```sql
CREATE TYPE hot_write_state AS ENUM ('queued', 'posted', 'failed');
CREATE TABLE hot_writes (
  id                TEXT     PRIMARY KEY,        -- hw_*
  ref_id            TEXT     NOT NULL UNIQUE,    -- ledger causality key; the exactly-once fence
  message_group_id  TEXT     NOT NULL,           -- the account id this posting serializes behind
  account_ids       TEXT[]   NOT NULL,
  posting           JSONB    NOT NULL,           -- legs + header + declared events, verbatim
  state             hot_write_state NOT NULL DEFAULT 'queued',
  principal_id      TEXT     NOT NULL,
  correlation_id    TEXT     NOT NULL,
  transaction_id    TEXT     NULL,               -- txn_*, once the header is written
  failure_code      TEXT     NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  enqueued_at       TIMESTAMPTZ NULL,            -- set after SendMessage returns
  resolved_at       TIMESTAMPTZ NULL,
  CONSTRAINT chk_hw_id_prefix  CHECK (id LIKE 'hw\_%'),
  CONSTRAINT chk_hw_ref_prefix CHECK (ref_id LIKE 'ref\_%'),
  CONSTRAINT chk_hw_terminal CHECK (
       (state = 'queued' AND resolved_at IS NULL     AND failure_code IS NULL)
    OR (state = 'posted' AND resolved_at IS NOT NULL AND failure_code IS NULL)
    OR (state = 'failed' AND resolved_at IS NOT NULL AND failure_code IS NOT NULL))
);
CREATE INDEX idx_hw_unsent ON hot_writes (created_at)                -- enqueue-recovery sweeper
  WHERE state = 'queued' AND enqueued_at IS NULL;
CREATE INDEX idx_hw_depth ON hot_writes (message_group_id) WHERE state = 'queued';
CREATE INDEX idx_hw_sweep ON hot_writes (resolved_at) WHERE resolved_at IS NOT NULL;
```

`ref_id UNIQUE` mirrors the ledger's own uniqueness, making a duplicate `postRouted` a constraint violation
rather than a second queued command. `posting` holds account ids, integer cents and the caller's `note` — no
PAN, no PII beyond what `transactions` already stores. Terminal rows are swept after
`HOT_WRITE_RETENTION_DAYS` (7), matching 01's outbox.

**SQS FIFO**, created by `infra/bootstrap.ts` (01's script, extended here), idempotent on
`QueueAlreadyExists`:

| Queue | Attributes |
|---|---|
| `wallet-hot-writes.fifo` | `FifoQueue=true` · `ContentBasedDeduplication=false` · `DeduplicationScope=messageGroup` · `FifoThroughputLimit=perMessageGroupId` · `VisibilityTimeout=30` · `MessageRetentionPeriod=345600` (4 d) · `ReceiveMessageWaitTimeSeconds=20` · `RedrivePolicy → dlq, maxReceiveCount=5` |
| `wallet-hot-writes-dlq.fifo` | `FifoQueue=true` · `MessageRetentionPeriod=1209600` (14 d) |

`DeduplicationScope=messageGroup` + `FifoThroughputLimit=perMessageGroupId` is high-throughput FIFO:
ordering and the single-in-flight guarantee stay **per group**, so one hot account's depth no longer caps the
queue's aggregate rate. Without both, the whole queue shares one ceiling and onboarding the second hot
account is a regression.

Message body, deliberately minimal — `{ "hotWriteId": "hw_3k9x…", "refId": "ref_8f2b…", "correlationId":
"req_7f3a…" }` — with `MessageGroupId = <routing account id>` and `MessageDeduplicationId = refId`. The
posting stays in `hot_writes.posting`: that row is already required by the status endpoint and the recovery
sweeper, so putting the payload in the message too would be two sources of truth for one command.

**Redis keys.** Nothing here is authoritative; any key can vanish and the only consequence is a Postgres read.

| Key | Value | TTL | Written by |
|---|---|---|---|
| `wal:bal:<accountId>` | `{"b":14213,"p":-2500,"v":41}` | `HOT_BALANCE_TTL_MS` (5 s) | read path only, under the version guard |
| `wal:bal:ver:<accountId>` | integer | 1 h, refreshed on `INCR` | write path, after commit |
| `hot:contention:<accountId>:<epochMinute>` | integer | 180 s | routed write path, after the transaction |

---

## 4. Public interface

Package `@app/hot-accounts`. Service `services/hot-accounts` — consumer loop, designation evaluator,
sweepers, one process. 01's `IdPrefix` union gains `'hw'`.

```ts
import type { Money, Tx, Principal } from '@app/core';
import { withTransaction, enqueueEvent } from '@app/core';
import { postEntries, getBalance, type Leg } from '@app/ledger';

export type HotState = 'cold' | 'hot' | 'draining';
/** In-process snapshot, refreshed every HOT_ROUTE_REFRESH_MS. Sourced from Postgres, not Redis. */
export function hotStateOf(accountId: string): HotState;
export function snapshotAgeMs(): number;
/** null ⇒ post directly. Otherwise the MessageGroupId to serialize this posting behind. */
export function routeFor(accountIds: readonly string[]): string | null;

export interface TransactionHeader {                    // exactly 02's transactions row, as data
  transactionId: string;                                // txn_*, minted by the caller
  type: 'p2p_transfer' | 'merchant_payment' | 'refund' | 'adjustment';
  initiatorId: string;  counterpartyId: string | null;
  amountCents: Money;   currency: 'USD';  note: string | null;
}
export interface RoutedPosting {
  refId: string;                                        // ref_*, minted by the caller
  legs: readonly Leg[];
  header: TransactionHeader | null;
  events: readonly { type: string; aggregateId: string; payload: unknown }[];
  principalId: string;
}
export type RoutedResult =
  | { outcome: 'posted'; refId: string;
      balances: Record<string, { availableCents: Money; pendingCents: Money }> }
  | { outcome: 'queued'; hotWriteId: string; refId: string; transactionId: string | null };
export function postRouted(p: RoutedPosting): Promise<RoutedResult>;

/** Cache-aside wrapper over 02's getBalance. Same return shape, same guarantee. */
export function getBalanceCached(accountId: string):
  Promise<{ availableCents: Money; pendingCents: Money }>;
/** Called after COMMIT, before the HTTP response. Never inside a transaction. */
export function invalidateBalances(accountIds: readonly string[]): Promise<void>;

export function promote(tx: Tx, args: { accountId: string; reason: 'manual' | 'auto_contention';
                                        actorId?: string; note?: string }): Promise<void>;
export function beginDemotion(tx: Tx, args: { accountId: string; actorId?: string }): Promise<void>;
export function listHotAccounts(): Promise<readonly HotAccountView[]>;
```

Errors, all extending 01's `AppError`: `HotWriteNotFoundError` · `AccountAlreadyHotError` ·
`AccountNotHotError` · `DemotionInProgressError` · `HotAccountLimitReachedError` ·
`HotQueueUnavailableError` · `IneligiblePostingError`.

**`postRouted` takes no `Tx`, and that is the shape of the whole split.** `postEntries(tx, …)` runs inside
the caller's transaction; a queued posting runs inside a *different process's* transaction, so 12 owns the
transaction boundary rather than joining one. Hence the constraint on every eligible caller: **everything
wanted inside the posting transaction must be declarable as data, not passed as a closure** — a consumer
cannot execute a callback defined in the API process. A caller needing arbitrary in-transaction work (05's
saga rows, 10's audit rows) is **ineligible** and keeps calling `postEntries` directly. A real limit, stated
rather than papered over, and the reason 12 wires exactly two call sites.

`getBalanceCached` is swapped in at the composition root of `services/api` for 02's `GET /v1/wallets/me`
handler. **02's `getBalance` is unchanged and still reads the primary row**; the wrapper calls it on a miss.

---

## 5. HTTP surface

Routes registered into 01's `services/api`; preHandler order per 01 §5.3.

**`GET /v1/hot-writes/:id`** — scope `wallet:read`. `200 OK` →
`{ hotWriteId, status: 'queued'|'posted'|'failed', transferId, refId, failureCode, queuedAt, resolvedAt }`.
Errors: `401 unauthorized` · `404 hot_write_not_found` for an unknown id **or** a `principal_id` that is not
the caller — 404 not 403, per 02 §5.2, because a 403 turns this into an enumeration oracle.

| Method & path | Scope | Success | Errors |
|---|---|---|---|
| `POST /v1/admin/hot-accounts` `{accountId, note?}` | `support:write` | `201 {accountId, state:'hot', reason:'manual', promotedAt}` | `400 validation_error` · `401 unauthorized` · `403 forbidden` · `404 account_not_found` · `409 account_already_hot` · `409 demotion_in_progress` · `422 hot_account_limit_reached` |
| `DELETE /v1/admin/hot-accounts/:accountId` | `support:write` | `202 {accountId, state:'draining', queuedDepth}` | `401` · `403` · `404 account_not_hot` · `409 demotion_in_progress` |
| `GET /v1/admin/hot-accounts` | `support:read` | `200` array of `{accountId, state, reason, actorId, note, promotedAt, drainStartedAt, queuedDepth, oldestQueuedAgeMs}` | `401` · `403` |

Demotion returns `202`, not `200`: it is asynchronous by construction (§6.5) and a `200` would be a lie.

**What changes on 02's and 07's routes.** `POST /v1/transfers` and `POST /v1/payments` gain **one** new
outcome. No existing response changes — a direct-path write still returns 02's
`200 … "status": "completed"` body byte for byte.

```jsonc
// 202 Accepted — the posting was queued behind a hot account
{ "status": "queued", "hotWriteId": "hw_3k9x…", "transferId": "txn_9c1a7d3e",
  "refId": "ref_8f2b…", "pollUrl": "/v1/hot-writes/hw_3k9x…",
  "acceptedAt": "2026-07-27T18:42:03Z" }
```

`transferId` is minted at accept time; `GET /v1/transfers/:id` returns `404 transfer_not_found` until the
consumer writes the header, which is why `pollUrl` is authoritative meanwhile. The `202` is stored and
replayed by 01's `idempotent()` like any other response, so a retry of a queued write returns the same
`hotWriteId` and enqueues nothing. One new error: `503 hot_queue_unavailable` — the `hot_writes` row could
not be committed, nothing was accepted, safe to retry with the same key.

---

## 6. Mechanisms

### 6.1 The contention pattern

A payroll disbursement account debits thousands of wallets in minutes; a merchant that goes viral takes
thousands of credits in the same window. Every one of those postings locks the *same* `accounts` row. 02's
sorted `FOR UPDATE` makes them queue rather than deadlock and `withSerializableRetry` absorbs the `40001`s —
but each waiter holds a pooled connection for the whole wait, so one popular account becomes pool exhaustion
for every *other* account, and past five retries becomes `503 ledger_unavailable`.

`shard_of(account_id)` is irrelevant here: it distributes *distinct* keys and maps one account to exactly one
shard, so a single key taking disproportionate traffic lands wholly on one writer however many shards exist.

### 6.2 Routing — the dual-path decision

The routing check runs in the API process after 06's risk gate and before any transaction opens.

**Rule 1 — any participant hot ⇒ the whole posting is queued.** A posting is atomic; its legs cannot be split
across two paths. The queue carries the entire unit of work and the consumer calls the identical
`postEntries` with the identical legs. A cold counterparty's row is locked by the consumer exactly as it
would have been by the API process — it simply gains one more writer, which happens to be a queue consumer.

**Rule 2 — `MessageGroupId` is the lexicographically smallest hot account id in the posting.** The account
id, because that is the unit of contention: FIFO's single-in-flight-per-group guarantee is precisely "one
writer at a time for this account". Smallest-first, because 02 already uses sorted account id order as the
canonical tiebreak over exactly this set of ids.

**Two hot accounts in one posting** is what Rule 2 does not solve, and pretending otherwise would be the bug.
The message enters H₁'s group only, so the posting serializes against H₁'s traffic and stays concurrent with
H₂'s. No FIFO construction serializes one message against two groups. The consequence is bounded: for H₂ the
posting behaves exactly as it did before this split existed — 02's sorted row locks and `40001` retry,
correct but contended. *Upgrade trigger:* hot↔hot volume more than incidental; the fix is not more queues but
ordered lock acquisition across group ids above the consumer, which is 02's sorted-lock argument one layer up.

**Snapshot staleness is safe in both directions**, which is why routing reads an in-process snapshot
refreshed on a `HOT_ROUTE_REFRESH_MS` (1 s) timer rather than querying per request. Says *cold* while the
account is hot → the write goes direct, contends, correct. Says *hot* while it is cold → the write is queued,
drains into the same `postEntries`, correct. Neither direction can produce a wrong balance, because the queue
was never the correctness mechanism. Only postings expressible as `RoutedPosting` route at all — two call
sites; everything else pays 02's contention cost, a deliberate under-reach since those paths are low volume
against any one account.

### 6.3 How "one consumer per account" is actually achieved

Not by assigning accounts to consumers. `services/hot-accounts` runs N identical replicas, all long-polling
the *same* queue with no coordination and no account affinity. SQS FIFO supplies the serialization: **while a
message for a `MessageGroupId` is in flight, SQS delivers no other message for that group to anyone.** Group
affinity belongs to the broker, not the fleet, so a restart, a deploy or a scale-out rebalances nothing.

```
ReceiveMessage(MaxNumberOfMessages=10, WaitTimeSeconds=20)   # up to 10 distinct groups
for each message, independently:
    row = SELECT * FROM hot_writes WHERE id = $1
    if row.state <> 'queued':  DeleteMessage; continue         # already applied — redelivery
    withTransaction({ isolation: 'serializable' }, tx =>
        postEntries(tx, { refId: row.ref_id, legs: row.posting.legs })
        if row.posting.header:        INSERT INTO transactions …
        for e in row.posting.events:  enqueueEvent(tx, e)
        enqueueEvent(tx, { type: 'hot_write.posted', … })
        UPDATE hot_writes SET state='posted', transaction_id=…, resolved_at=now())
    DeleteMessage                                              # after commit, never before
    invalidateBalances(row.account_ids)                        # after commit (§6.7)
```

Messages in a batch come from *different* groups, so each is processed and deleted individually; a replica
dying mid-batch loses only its undeleted messages, and each returns to its own group's head.

**One consumer per account is a normal-operation property, not a guarantee, and nothing here leans on it.**
If a transaction outruns the 30 s visibility timeout, SQS redelivers while the first attempt is still running
and two replicas process the same posting concurrently. Both call `postEntries` with the same `ref_id`; one
wins the row lock and commits, the other gets `RefIdAlreadyPostedError` and treats it as success. **`ref_id`
uniqueness in the ledger — not SQS — is the exactly-once fence.** SQS's 5-minute deduplication window is a
convenience on top.

### 6.4 Accept and enqueue

When `routeFor` returns a group, `postRouted`: (1) commits `INSERT INTO hot_writes` with `state='queued'`,
`enqueued_at NULL` — read committed, no ledger rows touched; (2) `SendMessage` **outside** the transaction,
which is 01 §6.1's rule against non-database side effects inside `fn`, not a preference; (3)
`UPDATE … SET enqueued_at = now()`; (4) returns `202`.

A crash between 1 and 2 leaves a row on `idx_hw_unsent`; a sweeper re-sends anything older than
`HOT_ENQUEUE_RECOVERY_MS` (5 s), safely — `MessageDeduplicationId = refId` collapses it within 5 minutes and
`ref_id` forever. A failure at 2 with the row committed is not an error to the client; the sweeper owns it
and the `202` is honest. A failure at 1 is `503 hot_queue_unavailable` with nothing accepted. This is the
outbox's ordering for the outbox's reason: the durable record commits first, the external effect derives from
it, and a crash yields a duplicate, never a loss.

### 6.5 Designation

| Transition | Trigger | Effect |
|---|---|---|
| `cold → hot` | Admin `POST`, or the auto-evaluator | Immediate. No drain: in-flight direct writes hold row locks and complete correctly, and a direct write concurrent with a queued one is 02's ordinary contention |
| `hot → draining` | Admin `DELETE`, or the auto-evaluator | New writes **still queue**. A drain-marker message is enqueued into the account's group |
| `draining → cold` | The consumer reaches the drain marker | `state='cold'`, `demoted_at=now()`, emit `hot_account.demoted`. Snapshots follow within `HOT_ROUTE_REFRESH_MS` |

**The drain marker is the entire demotion mechanism.** `beginDemotion` enqueues a `hot_writes` row with an
empty leg list and `posting.kind = 'drain_marker'` into the same `MessageGroupId`. FIFO guarantees per-group
order, so when a consumer receives that marker every message enqueued before it for that account has already
been processed and deleted. No depth polling, no `ApproximateNumberOfMessages` guessing, no window.

The asymmetry — promotion instant, demotion drained — is not aesthetic. Promoting adds a serial path
alongside a parallel one and both are correct. Demoting *removes* the serial path while messages sit behind
it, so a new direct write could commit ahead of an older queued one to the same account. That reorders
`created_at` in `ledger_entries` (09's history order) and, for a debited account, changes which posting sees
`insufficient_funds`. No cent is lost either way, which is exactly why it must be prevented deliberately
rather than tolerated silently.

**Automatic promotion, kept cheap.** After every routed write that took `tx.attempt > 1` or exhausted its
retries, the wrapper issues one `INCR` on `hot:contention:<accountId>:<epochMinute>` — after the transaction,
never inside it. An evaluator loop in `services/hot-accounts` reads those counters every 30 s; it is
leader-free because `promote` is an idempotent `INSERT … ON CONFLICT`.

| Parameter | Default | Meaning |
|---|---|---|
| `HOT_PROMOTE_RETRIES_PER_MIN` / `HOT_PROMOTE_SUSTAIN_MIN` | 20 / 2 | Retried postings per account per minute, over N consecutive minutes |
| `HOT_DEMOTE_WRITES_PER_MIN` / `HOT_DEMOTE_SUSTAIN_MIN` | 2 / 30 | Queue throughput below which the account stops being hot |
| `HOT_FLAP_COOLDOWN_MIN` | 60 | Minimum since `last_transition_at` for any automatic transition |
| `HOT_MAX_ACCOUNTS` | 64 | Hard cap on `hot` + `draining` |

Two rules keep this from becoming the autoscaler it must not be. **Auto-demotion applies only to
`reason='auto_contention'`** — an operator's designation is removed by an operator. And the cap is enforced,
because promoting an uncontended account is a **throughput reduction**: its writes become strictly serial
where the direct path runs them concurrently and only occasionally retries. Over-promotion is this feature's
failure mode, not under-promotion.

### 6.6 Latency, honestly

N3 (p50 < 200 ms, p99 < 800 ms) was written for a synchronous path. A queued write is not one.

| Path | Span | Target |
|---|---|---|
| Direct | Unchanged from 02 | p50 < 200 ms · p99 < 800 ms (N3) |
| Queued — accept | Idempotency claim + one small `INSERT` + `SendMessage` | p50 < 60 ms · p99 < 200 ms — **N3 is met on the `202`** |
| Queued — accept → committed | Enqueue to `hot_write.posted` | p50 < 500 ms · p99 < 3 s at steady state; **degrades linearly with per-group depth**, which is the point |

The client learns the outcome three ways, none of them new machinery: poll `pollUrl`, poll 02's
`GET /v1/transfers/:id` once the header exists, or receive 09's notification off `transfer.completed`, which
the consumer emits from inside the posting transaction exactly as the direct path does.

**The trade.** Under a spike the queued path converts contention into queue depth — a number that grows
smoothly, is visible before it hurts, and is boring to page on. The named alternative is to stay synchronous
and raise 02's retry cap, which converts the same contention into held connections (the write path's real
ceiling, requirements §4.2), then pool exhaustion for *every* account, then `503 ledger_unavailable` at p99.
Both answers make the user wait; only one keeps the waiting off the connection pool and out of everyone
else's requests. The relaxation applies to ≤ 64 named accounts and nothing else.

### 6.7 The Redis balance cache and its invalidation

**Two caches, one name.** Manifest §6.5 — "the balance cache is written inside the same transaction as the
entries" — binds `accounts.balance_cents`, the Postgres materialization 02 owns and 12 never touches. The
Redis key is a second, weaker cache in front of the *read* of that row. Conflating them is how this split
would break N1.

**Writers never write a balance into Redis; they only invalidate.** The write path issues one `INCR` + `DEL`;
populates happen exclusively on the read path. A bug anywhere in 12's write path can therefore cause a cache
*miss* — slow — and can never cause a wrong value.

**Race A — a slow reader repopulates a stale value.** Present in every ordering: a reader misses, reads
Postgres, stalls, a writer commits, and the stalled reader then writes its obsolete value into the cache
where it survives to TTL. Mechanism — a per-account version fence:

```
read:   v   = GET wal:bal:ver:<acc>                         (absent ⇒ SET NX 0, v = 0)
        hit = GET wal:bal:<acc>;   if hit && hit.v === v  → serve hit
        row = await getBalance(acc)                         -- 02's primary-row read, unchanged
        EVALSHA guardedSet: SET wal:bal:<acc> {b,p,v} PX ttl  ONLY IF wal:bal:ver:<acc> === v
        serve row
write:  after COMMIT → EVALSHA bump: INCR wal:bal:ver:<acc>; DEL wal:bal:<acc>   (one round trip)
```

The reader samples the version *before* reading Postgres, so any commit landing in between bumps it and the
guarded `SET` refuses. The stale value never enters the cache.

**Race B — the window around the commit itself.** This is the ordering choice.

| Ordering | Window | What a concurrent reader observes | Verdict |
|---|---|---|---|
| `DEL` then `COMMIT` | between the two | Miss → reads the *pre-commit* row → repopulates. Without the fence the stale entry survives to TTL; with it, a guaranteed miss on every read in the window | **Rejected.** It also invalidates transactions that go on to abort, and its failure mode is a *persisting* wrong value rather than a transient one |
| **`COMMIT`, then `INCR`+`DEL`, awaited before the HTTP response** | ~1 ms | A cache *hit* on the pre-commit value, to a reader with no happens-after edge to the commit | **Chosen** |
| `COMMIT`, crash before `INCR` | until `HOT_BALANCE_TTL_MS` | Pre-commit value | Bounded by the 5 s TTL; `hot_cache_invalidate_failed_total` alarms |

The chosen ordering satisfies requirements §5.4 as written — *never serves a stale balance **after a
confirmed transfer***. That is read-your-write, not linearizability across unrelated clients: the
invalidation is awaited before the `200`/`202` is sent, so a client holding a confirmation cannot
subsequently observe the old number, on either path. A third party sampling during that ~1 ms has, by
construction, no confirmation to be "after".

`HOT_BALANCE_TTL_MS` is a **correctness parameter, not a performance one** — the only bound on the crash
window — which is why it is 5 s rather than something impressive. The cache is not how N4 (p50 < 50 ms) is
met; 02's single-row primary read already meets it. It exists to keep a viral merchant's dashboard from
amplifying reads onto the primary the write path is already bound to. *Upgrade trigger:* raising the TTL
requires the fence and the crash-window test green under fault injection first, in that order.

**Redis unavailable.** `getBalanceCached` catches, calls `getBalance`, serves, counts
`hot_cache_unavailable_total` — correct, one Postgres read slower, no error to the client. On the write side
invalidation is attempted, logged and counted on failure; the money has already moved so the response is
still sent, with the TTL as the bound. Routing does **not** depend on Redis, so a Redis outage cannot
misroute a write.

### 6.8 Metrics

| Metric | Alarm |
|---|---|
| `hot_queue_depth{accountId}` · `hot_queue_oldest_age_ms{accountId}` | depth > 500 warn; **age > 30 000 pages — the metric this split exists to page on** |
| `hot_write_latency_ms` (accept → commit) · `hot_write_failed_total{code}` · `hot_dlq_depth` | p99 > 3 000 warn; any `internal_error` or DLQ > 0 pages |
| `hot_accounts_active` | ≥ `HOT_MAX_ACCOUNTS` warn |
| `hot_cache_hit_ratio` · `hot_cache_guard_rejected_total` | rising guard rejections mean Race A is live and being caught |
| `hot_cache_invalidate_failed_total` · `hot_cache_unavailable_total` | invalidate failures > 0 page |

---

## 7. Events

Only via `enqueueEvent(tx, …)` (manifest §6.6); consumers dedupe on `event_id`.

| `type` | `aggregateId` | Emitted in | Payload |
|---|---|---|---|
| `hot_account.promoted` | `accountId` | `promote` | `{ accountId, reason, actorId, note, occurredAt }` |
| `hot_account.demotion_started` | `accountId` | `beginDemotion` | `{ accountId, actorId, queuedDepth, occurredAt }` |
| `hot_account.demoted` | `accountId` | the drain-marker transaction | `{ accountId, reason, drainedCount, occurredAt }` |
| `hot_write.posted` | `hotWriteId` | the consumer's posting transaction | `{ hotWriteId, refId, transactionId, accountIds, queueLatencyMs, occurredAt }` |
| `hot_write.failed` | `hotWriteId` | the consumer's failure transaction | `{ hotWriteId, refId, failureCode, accountIds, occurredAt }` |

The caller's declared events — `ledger.posted` from `postEntries`, `transfer.completed`, 07's capture events
— are emitted **identically on both paths**, inside the same transaction as the legs. Nothing downstream can
tell which path a posting took, and 09 needs no change.

---

## 8. Failure modes

| # | Failure | Behaviour | Blast radius |
|---|---|---|---|
| 1 | **Consumer dies mid-batch** | Undeleted messages redeliver to the head of their own groups after the visibility timeout; order within every group survives because SQS never advanced past the undeleted message. If it died *after* COMMIT, the replica re-reads `hot_writes`, sees `posted` and deletes | That account stalls ≤ 30 s. No reorder, no loss, zero duplicate entries |
| 2 | **Transaction outruns the visibility timeout** | Two replicas hold the same message; both post one `ref_id`; one wins the row lock, the loser gets `RefIdAlreadyPostedError` and treats it as success. The DB is the fence, not SQS | None. This is why §6.3 refuses to call FIFO a correctness mechanism |
| 3 | **Backlog beyond the visibility timeout** | Nothing breaks — FIFO holds order regardless of depth. Depth grows, end-to-end latency grows linearly, `202`s issue at full rate. `hot_queue_oldest_age_ms` pages | Latency on one account, alarmed before it is user-visible |
| 4 | **Poison — deterministic** (`insufficient_funds`, `account_frozen`, `currency_mismatch`, any 4xx `AppError`) | **Not retried.** `hot_writes → failed` with the code, `hot_write.failed` enqueued, message deleted immediately; the client sees it on `pollUrl` | One write. A group is never blocked by a failure that would fail again |
| 5 | **Poison — indeterminate** (DB down, `TxInDoubt`, 5xx) | Not deleted; redelivered up to `maxReceiveCount=5`, then DLQ | The group is head-of-line blocked for up to 5 × 30 s = **150 s** before the DLQ unblocks it. That number is the price of FIFO ordering and is stated, not hidden |
| 6 | **Redis unavailable** | Reads fall through to `getBalance`. Invalidation failures counted; the 5 s TTL bounds staleness. Auto-promotion pauses. **Routing is unaffected** | Sub-millisecond per balance read; no correctness impact anywhere |
| 7 | **Crash between COMMIT and invalidate** | Stale entry until TTL | ≤ 5 s of staleness for readers other than the confirmed writer |
| 8 | **Crash between INSERT and SendMessage** | `idx_hw_unsent` sweeper re-sends at 5 s; deduped by `MessageDeduplicationId`, then by `ref_id` | ≤ 5 s added latency for one write |
| 9 | **Demotion completes while writes are queued** | Structurally prevented: the marker is the last message in the group and the state flips only when the consumer reaches it | None. Without the marker: reordered entries, and a debited account seeing `insufficient_funds` on the wrong posting |
| 10 | **Stale routing snapshot** · **two hot accounts in one posting** | Both degrade to 02: a missed promotion or the second hot account contends under sorted row locks; a missed demotion queues | Performance only — ≤ 1 s of staleness, or residual contention on one account |
| 11 | **Every consumer replica down** | `202`s keep being accepted and messages accumulate durably for 4 days. **No money is affected.** Escape hatch: demote the account — new writes go direct and the backlog drains when the consumer returns | Queued writes for hot accounts delayed; every other account untouched |
| 12 | **`HOT_MAX_ACCOUNTS` reached** | `422 hot_account_limit_reached`. The cap exists because promotion serializes an account (§6.5) | A clear operator error, not a silent throughput cliff |

---

## 9. Test plan

Vitest, TDD, integration against the live Compose stack — Postgres `55433`, LocalStack `54567` (SQS FIFO),
Redis `56380`. Never a mock: a FIFO group guarantee tested against a fake tests the fake. Every concurrency
claim uses `Promise.all` with genuinely interleaved calls.

**`hot-accounts.concurrency.test.ts`**

| Test | Setup | Asserts |
|---|---|---|
| **`N concurrent credits to one hot account produce the correct final balance with no deadlock`** | One `merchant_payout` promoted `hot`; `Promise.all` of 200 routed postings of `7c` from 200 funded wallets | All 200 → `202`; after drain every `hot_writes` row is `posted`; `balance_cents` is exactly `1400c` and equals `resumAccount`; `pg_stat_database.deadlocks` delta is **0**; 400 entries; whole-table `SUM(signed_amount_cents)` is exactly `0` |
| `the same load without promotion is also correct` *(control)* | Identical 200 postings, account `cold` | Same final balance — proving the queue is a mitigation, not a correctness mechanism — plus the retry-count delta showing it does something |
| **`hot↔cold transfer`** | Wallet H `hot`, wallet C `cold`; `Promise.all` of 50 × H→C interleaved with 50 × C→H | All 100 land; both balances resum exactly; total conserved; every H-touching posting carries `message_group_id = acc_H`; deadlock delta 0 |
| `two hot accounts in one posting` | H₁, H₂ both `hot`; 30 concurrent H₁→H₂ | One message each with `message_group_id = min(acc_H1, acc_H2)`; all post; balances exact |
| `routing flips mid-flight` | 100 concurrent postings while promoting the target | Both direct and queued counts > 0; final balance exact either way |

**`demotion.test.ts`** — headlined by **`demotion while queued drains before going direct`**: enqueue 100,
call `beginDemotion`, immediately fire 50 more with `Promise.all`; all 150 post, the 50 late ones were
**queued, not direct** (`hot_writes` rows exist for all 150), state ends `cold`, and the `created_at` order
of that account's entries matches accept order exactly. Plus `the drain marker is the last message in its
group` · `a write accepted after demotion completes goes direct` (no `hot_writes` row; `200`, not `202`) ·
`promotion during draining is 409` · `auto-promotion fires on sustained contention with
reason='auto_contention'` · `auto-demotion never touches a manual designation` · `two automatic transitions
inside HOT_FLAP_COOLDOWN_MIN are refused` · `the 65th promotion is 422`.

**`queue.test.ts`** — `per-group order survives a consumer restart` (kill mid-batch, restart; entry order
equals enqueue order) · `a redelivered message posts no second entry pair` (suppress the delete; exactly 2
entries, `RefIdAlreadyPostedError` hit) · `a deterministic failure does not block its group` (an
`insufficient_funds` posting followed by 10 valid ones — the 10 land, the failure is `failed` with its code,
DLQ empty) · `an indeterminate failure reaches the DLQ after maxReceiveCount` and `the group drains once it
does` · `a crash between INSERT and SendMessage is recovered by the sweeper` · `different groups are
processed concurrently` (two hot accounts, `Promise.all`, overlapping transaction windows).

**`balance-cache.test.ts`** — headlined by **`the stale repopulate race never lands`**:
`Promise.all([ read with a stall injected between the version sample and the guarded SET, write ])` over 200
iterations; the cache never holds the pre-commit value once both settle, and
`hot_cache_guard_rejected_total > 0` proves the fence actually fired. Plus `read-your-write after a direct
write` and `after a queued write` (requirements §5.4) · `invalidation is awaited before the response` —
`INCR` completes before the body is written, on both `200` and `202` · `a crash between commit and
invalidate is bounded by the TTL` · `Redis down serves correct balances` and `does not misroute` · `cache
and primary never disagree` over 500 accounts.

**HTTP and schema** — `202 body shape exactly as §5` · `five concurrent identical requests with one
Idempotency-Key produce one hot_writes row and five identical 202s` (`Promise.all`) · `GET /v1/hot-writes/:id`
returns `queued` then `posted` · `404 not 403 for a third party` · `GET /v1/transfers/:id` is 404 until the
header exists, then the header · every error code in §5 · each `hot_account.*` / `hot_write.*` event appears
exactly once in the outbox, inside its transaction · `chk_hot_state_coherent` rejects every incoherent
combination · `hot_writes.ref_id` is unique · `chk_hw_terminal` rejects a `failed` row without a code and a
`posted` row with one · terminal rows past retention are swept and `queued` rows never are · no `NODE_ENV`
or `isLocal` anywhere.

---

## 10. Definition of done

- [ ] Migrations create `hot_accounts` and `hot_writes` with every §3 constraint; `bootstrap.ts` creates
      `wallet-hot-writes.fifo` and its DLQ with the §3 attributes, idempotently.
- [ ] `postRouted` exists with exactly the §4 signature, wired into **two** call sites — 02's
      `POST /v1/transfers` and 07's capture — and nowhere else. No `@app/ledger` signature changed.
- [ ] `MessageGroupId` is the smallest hot account id in the posting and `MessageDeduplicationId` is the
      `refId`, proven for the one-hot and two-hot cases.
- [ ] N concurrent credits to one hot account produce the exact final balance, equal to the resum, with a
      `pg_stat_database.deadlocks` delta of `0` — `Promise.all`, real Compose stack — and the unpromoted
      control produces the same balance. A hot↔cold transfer in both directions is correct.
- [ ] Demotion drains: the marker is the last message in its group, and a write accepted during `draining`
      is still queued, proven with 50 concurrent late writes.
- [ ] Automatic transitions respect the thresholds, the flap cooldown, the `auto_contention` restriction and
      `HOT_MAX_ACCOUNTS`.
- [ ] The `202` contract holds: stored and replayed by `idempotent()`, one `hot_writes` row under five
      concurrent identical requests, `pollUrl` authoritative until the header exists.
- [ ] Deterministic failures never block a group; indeterminate ones reach the DLQ after `maxReceiveCount`
      and the group drains afterwards.
- [ ] Invalidation is `COMMIT → INCR + DEL`, awaited before the response, and the version fence rejects a
      stale repopulate across a 200-iteration race test. Writers never `SET` a balance into Redis.
- [ ] `GET /v1/wallets/me` is read-your-write consistent after both a direct and a queued write, and correct
      with Redis stopped.
- [ ] Every §6.8 metric exported; integration tests green from a cold `docker compose up`.

---

## 11. Open questions for the plan

1. **Who owns the Redis client factory?** 01 §2 assigns "Redis client and cache invalidation" to 12, but 06
   — built in group A, *before* 12 — names 01 as the source of its Redis client and builds nine rules on it.
   Proposal: **`redis()` joins `dynamoDoc()` / `sqs()` / `s3()` in `@app/config` (01)**, and 12 owns only the
   balance-cache keys and their invalidation. A one-function addition to a factory list 01 already has, and
   it removes a build-order impossibility. Settle before 06 is planned; the change to 12 is nil either way.

2. **Does 07's capture response reuse this `202` shape?** 07 §6.9 hands the contract here and §5 defines one
   shape for both call sites. If `POST /v1/payments` needs a payment-intent-shaped body, the `202` grows a
   `paymentIntentId` and `pollUrl` is unchanged. Confirm with 07's author before the plan fixes the schema.

3. **`'hw'` in 01's `IdPrefix` union.** 12 needs `newId('hw')` and 01's union is a fixed literal list. One
   token in 01's file, but a cross-split edit — batch it with whatever else needs one.
