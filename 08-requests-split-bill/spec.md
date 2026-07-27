# Split 08 — Requests & Split Bill

**Requirements owned:** F8
**Depends on:** 02 (`executeP2PTransferInTx`, `resolvePayee`), 01 (`Money`, `withTransaction`,
`enqueueEvent`, `Principal`, `idempotent()`), 03 (`requireKycApproved`)
**Consumed by:** 09 (every lifecycle event becomes a notification and a history row)

Package `@app/requests`, edge `services/requests`.

## 1. Purpose

A money request is an **intent to receive**. It moves nothing. When the payer accepts, an
ordinary P2P transfer runs through split 02's normal path — same risk gate, same locking, same
ledger entries — and the request records which transfer discharged it.

That is the whole design. Everything below is bookkeeping around it, plus one genuinely subtle
piece: allocating a bill across N people so the parts sum exactly to the whole.

## 2. Scope

### In scope

Single money request — create, accept, decline, cancel, expire. Bill split — a parent grouping N
requests sharing a total, allocated evenly or by caller-supplied custom shares, DB-enforced to
sum to the total. Partial fulfillment derived from the children. Six domain events for 09.

### Out of scope (and which split owns it instead)

| Not here | Owner |
|---|---|
| Ledger entries, holds, balances, account locking | 02 — 08 calls one function and nothing below it |
| Risk assessment | 06, invoked inside 02's transfer path |
| KYC status and the funds-movement gate | 03 |
| Notifications, push, email, history indexing | 09 — 08 emits events, sends nothing |
| Reversing an accepted request (refund, dispute) | 10 — an accepted request is a settled transfer like any other |
| Merchant invoices and payment intents | 07 |
| Handle / phone / QR resolution to a user | 02 (F6) — 08 calls its resolver |

Deliberately not built, with the trigger that would change that:

| Not built | Build it when |
|---|---|
| **Reminders, nudges, scheduled follow-ups** — a second system with its own retry and quiet-hours semantics. The remedy for silence is expiry, or cancel and ask again. | Product asks for a nudge with a delivery guarantee |
| **The creator as a participant in their own split** — they already paid their share, so `total_cents` is *what is collected from others* and a self-participant row could never generate a request. | The UI must render "your share" inside the split object |
| **Per-request expiry override** — one fixed window is one fewer input to validate. | 30 days is materially wrong for a real use case |
| **Acceptance attempt history** — a failed acceptance returns an error to the payer, who is holding the phone. | Acceptance becomes asynchronous, at which point the caller is gone and an attempt record is the only record |
| **Fairness rotation of the extra cent** — deterministic beats fair at this size. | Splits repeat between the same group often enough for anyone to notice |

## 3. Data model

Postgres, `infra/migrations/`. Three tables. No partitioning, no shard key — one row per
request, not per ledger leg, and never joined to `ledger_entries`.

```sql
CREATE TABLE bill_splits (
  id            TEXT PRIMARY KEY,                                    -- spl_*
  creator_id    UUID        NOT NULL,
  total_cents   BIGINT      NOT NULL CHECK (total_cents > 0),
  currency      TEXT        NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  mode          TEXT        NOT NULL CHECK (mode IN ('even','custom')),
  memo          TEXT                 CHECK (memo IS NULL OR length(memo) <= 140),
  cancelled_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX bill_splits_creator_idx ON bill_splits (creator_id, created_at DESC);

CREATE TABLE money_requests (
  id            TEXT PRIMARY KEY,                                    -- req_*
  requester_id  UUID        NOT NULL,
  payer_id      UUID        NOT NULL,
  amount_cents  BIGINT      NOT NULL CHECK (amount_cents > 0),
  currency      TEXT        NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  note          TEXT                 CHECK (note IS NULL OR length(note) <= 140),
  status        TEXT        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','accepted','declined','expired','cancelled')),
  split_id      TEXT                 REFERENCES bill_splits(id),
  transfer_id   TEXT,                                                -- txn_*, no FK: see below
  expires_at    TIMESTAMPTZ NOT NULL,
  resolved_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT no_self_request    CHECK (requester_id <> payer_id),
  CONSTRAINT accepted_has_xfer  CHECK ((status = 'accepted') = (transfer_id IS NOT NULL)),
  CONSTRAINT pending_unresolved CHECK ((status = 'pending')  = (resolved_at IS NULL))
);
CREATE INDEX money_requests_payer_idx     ON money_requests (payer_id, status, created_at DESC);
CREATE INDEX money_requests_requester_idx ON money_requests (requester_id, status, created_at DESC);
CREATE INDEX money_requests_split_idx     ON money_requests (split_id) WHERE split_id IS NOT NULL;
CREATE INDEX money_requests_sweep_idx     ON money_requests (expires_at) WHERE status = 'pending';

CREATE TABLE split_participants (
  split_id      TEXT     NOT NULL REFERENCES bill_splits(id),
  position      SMALLINT NOT NULL CHECK (position >= 0 AND position < 25),
  payer_id      UUID     NOT NULL,
  share_cents   BIGINT   NOT NULL CHECK (share_cents >= 0),
  request_id    TEXT     UNIQUE REFERENCES money_requests(id),
  PRIMARY KEY (split_id, position),
  UNIQUE (split_id, payer_id),
  CONSTRAINT zero_share_has_no_request CHECK ((share_cents = 0) = (request_id IS NULL))
);
```

`transfer_id` carries no foreign key: 02's ledger tables are shard- and partition-managed, and
08's dependency on 02 is API-level (manifest §4). An opaque reference keeps it that way.

`accepted_has_xfer` enforces this split's central claim at schema level — there is no
representable state meaning "accepted, money did not move." `zero_share_has_no_request` is the
entire 0-cent participant rule in one line (§6.3).

**Shares sum to the total, enforced by the database** — 02's balanced-legs discipline (manifest
§6.3) applied to allocation. Deferred, so participants can be inserted one at a time inside one
transaction and checked once at commit.

```sql
CREATE FUNCTION assert_split_shares_sum() RETURNS TRIGGER AS $$
DECLARE sid TEXT; s BIGINT; t BIGINT;
BEGIN
  sid := COALESCE(NEW.split_id, OLD.split_id);
  SELECT total_cents INTO t FROM bill_splits WHERE id = sid;
  IF t IS NULL THEN RETURN NULL; END IF;
  SELECT COALESCE(SUM(share_cents), 0) INTO s FROM split_participants WHERE split_id = sid;
  IF s <> t THEN
    RAISE EXCEPTION 'split % shares sum to %, total is %', sid, s, t USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER split_shares_sum_to_total
  AFTER INSERT OR UPDATE OR DELETE ON split_participants
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_split_shares_sum();
```

**There is no stored status on `bill_splits`.** The parent's status is a pure function of its
children (§6.4); a denormalized copy is a drift bug waiting for a partial write. Upgrade
trigger: when listing splits filtered by status needs an index rather than an aggregate, add
the column and recompute it from the children inside every transition transaction.

## 4. Public interface

### 4.0 Required from split 02 — pinned here

02's spec is authored in parallel and the manifest names only its ledger primitives. 08 needs
exactly two things from it. If 02 lands with other names, these are the two renames.

```ts
// @app/ledger — the P2P transfer path. 08 calls this and nothing below it.
export interface P2PTransferInput {
  initiatorId: string;          // who caused the movement — the payer
  fromUserId:  string;          // 02 resolves each to that user's `user_wallet` account
  toUserId:    string;
  amountCents: Money;
  currency:    'USD';
  note?:       string;
  riskContext: RiskContext;
}
export interface P2PTransferResult {
  transferId: string;           // txn_*
  refId: string; fromAvailableCents: Money; toAvailableCents: Money;
}
/**
 * Composable half of POST /v1/transfers, run inside the caller's transaction:
 *   RiskGate.assess -> SELECT accounts ... ORDER BY id FOR UPDATE -> postEntries
 *   -> balance cache -> enqueueEvent('transfer.completed').
 * Throws InsufficientFundsError | RiskBlockedError | KycNotApprovedError.
 */
export function executeP2PTransferInTx(tx: Tx, input: P2PTransferInput): Promise<P2PTransferResult>;

/** Handle / phone / QR payload -> user. Shared with POST /v1/transfers (F6). */
export function resolvePayee(identifier: PayeeIdentifier): Promise<{ userId: string }>;
```

08 imports neither `postEntries` nor `placeHold`. §9 asserts this.

### 4.1 `@app/requests`

```ts
export type RequestStatus = 'pending' | 'accepted' | 'declined' | 'expired' | 'cancelled';
export type SplitStatus   = 'open' | 'settled' | 'closed_unsettled' | 'cancelled';

export interface MoneyRequest {
  id: string; requesterId: string; payerId: string;
  amountCents: Money; currency: 'USD'; note?: string;
  status: RequestStatus; splitId?: string; transferId?: string;
  expiresAt: Date; resolvedAt?: Date; createdAt: Date;
}
export interface SplitParticipant {
  position: number; payerId: string; shareCents: Money;
  requestId?: string; status: RequestStatus | 'nothing_owed';
}
export interface SplitView {
  id: string; creatorId: string; totalCents: Money; currency: 'USD';
  mode: 'even' | 'custom'; memo?: string; status: SplitStatus;
  collectedCents: Money; outstandingCents: Money;
  participants: SplitParticipant[]; createdAt: Date; cancelledAt?: Date;
}
export interface CreateRequestCommand {
  payer: PayeeIdentifier;                                   // { userId } | { handle } | { phone }
  amountCents: Money; note?: string;
}
export interface CreateSplitCommand {
  totalCents: Money; memo?: string; mode: 'even' | 'custom';
  participants: Array<{ payer: PayeeIdentifier; shareCents?: Money }>;  // shareCents iff custom
}
export interface AcceptResult { request: MoneyRequest; transfer: P2PTransferResult }

/** Pure. n shares summing exactly to totalCents, differing by at most 1. */
export function allocateEven(totalCents: Money, n: number): Money[];

export interface RequestService {
  create(p: Principal, cmd: CreateRequestCommand): Promise<MoneyRequest>;
  accept(p: Principal, requestId: string, risk: RiskContext): Promise<AcceptResult>;
  decline(p: Principal, requestId: string): Promise<MoneyRequest>;
  cancel(p: Principal, requestId: string): Promise<MoneyRequest>;
  get(p: Principal, requestId: string): Promise<MoneyRequest>;
  list(p: Principal, q: ListRequestsQuery): Promise<Page<MoneyRequest>>;
}
export interface SplitService {
  create(p: Principal, cmd: CreateSplitCommand): Promise<SplitView>;
  get(p: Principal, splitId: string): Promise<SplitView>;
  cancel(p: Principal, splitId: string): Promise<SplitView>;
}

/** Flips pending rows past expires_at, one event each. Idempotent by its WHERE clause. */
export function sweepExpiredRequests(limit?: number): Promise<{ expired: number }>;
```

## 5. HTTP surface

Fastify, thin. Every path requires an authenticated `Principal`.

| Method & path | Idempotency-Key | Purpose |
|---|---|---|
| `POST /v1/requests` | **required** | Create one money request |
| `GET /v1/requests/:id` | — | Read one; requester or payer only |
| `GET /v1/requests` | — | List; `role=payer\|requester` required, `status` repeatable, keyset `cursor` on `(created_at, id)`, `limit` ≤ 100 (default 25) |
| `POST /v1/requests/:id/accept` | **required** | Payer accepts — **the money-moving endpoint** |
| `POST /v1/requests/:id/decline` | — | Payer declines |
| `POST /v1/requests/:id/cancel` | — | Requester cancels |
| `POST /v1/bill-splits` | **required** | Create a split and its N requests |
| `GET /v1/bill-splits/:id` | — | Read; creator or participant only |
| `POST /v1/bill-splits/:id/cancel` | — | Creator cancels every still-pending child |

`accept` needs a key because it moves money (manifest §6.7). The two creates need one because a
retry would otherwise produce a second row and a second notification — same protocol, different
reason. Decline and cancel need none: they are flips to a terminal state, and repeating one
returns `200` with the same body.

`POST /v1/requests` — `{ "payerHandle": "@bob", "amountCents": 2500, "note": "dinner" }` →

```json
{ "requestId": "req_4a91c2", "status": "pending", "payerId": "usr_b", "amountCents": 2500,
  "currency": "USD", "note": "dinner", "expiresAt": "2026-08-26T18:42:03Z",
  "createdAt": "2026-07-27T18:42:03Z" }
```

`POST /v1/bill-splits` — `{ "totalCents": 1000, "mode": "even", "memo": "taxi",
"participants": [{"payerHandle":"@bob"}, {"payerHandle":"@carol"}, {"payerUserId":"usr_d"}] }` →

```json
{ "splitId": "spl_7f20a4", "status": "open", "totalCents": 1000,
  "collectedCents": 0, "outstandingCents": 1000, "participants": [
  { "position": 0, "payerId": "usr_b", "shareCents": 334, "requestId": "req_1", "status": "pending" },
  { "position": 1, "payerId": "usr_c", "shareCents": 333, "requestId": "req_2", "status": "pending" },
  { "position": 2, "payerId": "usr_d", "shareCents": 333, "requestId": "req_3", "status": "pending" }] }
```

`POST /v1/requests/:id/accept` → `{ "requestId": "req_4a91c2", "status": "accepted",
"transferId": "txn_9c1a7d3e", "amountCents": 2500, "newAvailableBalanceCents": 11713 }`

### Error codes

| Code | HTTP | When |
|---|---|---|
| `idempotency_key_required` | 400 | Header absent on a keyed endpoint (M3) |
| `request_still_processing` | 409 | Key exists, `status = processing` (M3) |
| `idempotency_key_reused_with_different_body` | 422 | Key exists, `bodyHash` differs (M3) |
| `request_not_found` | 404 | No such request, or caller is neither party |
| `split_not_found` | 404 | No such split, or caller is neither creator nor participant |
| `payee_not_found` | 404 | Handle or phone resolved to nothing |
| `not_the_payer` | 403 | Accept or decline by anyone but the payer |
| `not_the_requester` | 403 | Cancel by anyone but the requester / split creator |
| `kyc_not_approved` | 403 | Requester at create; payer at accept, raised inside 02 |
| `risk_blocked` | 403 | `RiskGate.assess` returned `block` inside 02's transfer |
| `request_not_pending` | 409 | Transition attempted from a terminal state |
| `request_expired` | 409 | `now() >= expires_at`, whatever the stored status says |
| `split_not_open` | 409 | Cancel on an already-cancelled split |
| `insufficient_funds` | 422 | Payer's available balance < amount, raised inside 02 |
| `invalid_amount` | 422 | `amountCents` / `totalCents` ≤ 0 or non-integer |
| `self_request` | 422 | Payer is the requester; also a participant of their own split |
| `duplicate_participant` | 422 | Same payer twice in one split |
| `too_many_participants` | 422 | More than 25 participants |
| `shares_do_not_sum_to_total` | 422 | `mode: custom` and Σ shares ≠ total |
| `shares_required_for_custom` | 422 | `mode: custom` with a participant missing `shareCents` |

## 6. Mechanisms

### 6.1 Lifecycle

Five states, four of them terminal. Nothing leaves a terminal state — a declined request is not
revived; the requester creates a new one.

| From | Transition | Who may trigger it | To | Side effects |
|---|---|---|---|---|
| `pending` | accept | payer only | `accepted` | P2P transfer via 02, `transfer_id` + `resolved_at` set, `request.accepted`, plus `split.settled` if it was the last one |
| `pending` | accept, transfer throws | payer only | `pending` | **none** — the transaction rolls back whole |
| `pending` | decline | payer only | `declined` | `resolved_at`, `request.declined` |
| `pending` | cancel | requester only | `cancelled` | `resolved_at`, `request.cancelled` |
| `pending` | expire | sweeper (system) | `expired` | `resolved_at`, `request.expired` |
| any terminal state | anything | — | — | `409 request_not_pending` |

**Cancel vs. decline** differ only in who acts, and that difference is the entire content of the
event 09 turns into a notification: `request.cancelled` tells the payer to stop worrying about
it, `request.declined` tells the requester they are not getting paid. Neither touches a balance.
Cancelling a split cancels every child still `pending`; children already `accepted` are
untouched — that money moved, and unmoving it is a reversing entry owned by split 10.

**A request holds no money.** Creating one leaves both balances unchanged. No hold, no
reservation, no `pending_cents` movement, no call to `placeHold`. A pending request is a row in
one table and nothing else, and that is why this split is small. §9 asserts it directly.

### 6.2 Acceptance

```
POST /v1/requests/:id/accept          — wrapped in idempotent(), key mandatory
withTransaction(async tx => {
  r = SELECT * FROM money_requests WHERE id = $1 FOR UPDATE
  r ?? throw NotFound;  r.payer_id === principal.userId ?? throw NotThePayer
  r.status === 'pending' ?? throw RequestNotPending
  now() < r.expires_at   ?? throw RequestExpired          // gate, independent of the sweeper

  t = await executeP2PTransferInTx(tx, {                  // 02: risk -> sorted FOR UPDATE
        initiatorId: r.payer_id, fromUserId: r.payer_id,  //     -> postEntries -> cache
        toUserId: r.requester_id, amountCents: r.amount_cents,
        currency: r.currency, note: r.note,
        riskContext: { ...ctx, channel: 'p2p', sourceRequestId: r.id } })

  UPDATE money_requests SET status='accepted', transfer_id=t.transferId, resolved_at=now()
   WHERE id = r.id
  enqueueEvent(tx, { type: 'request.accepted', … })
  if (r.split_id && isSplitSettled(tx, r.split_id)) enqueueEvent(tx, { type: 'split.settled', … })
})
```

Lock order: the `money_requests` row, then the two `accounts` rows in sorted ID order (02's rule,
02's code). `bill_splits` and `split_participants` rows are never locked — the settled check is
an aggregate read — so acceptance introduces no second lock ordering and cannot deadlock against
a sibling acceptance.

**When the transfer fails.** `executeP2PTransferInTx` throws `InsufficientFundsError` or
`RiskBlockedError`, aborting the whole transaction. The status update unwinds, the events unwind
with it — they were only rows in the outbox table — and no ledger entry committed. The request is
still `pending` and the API returns `422 insufficient_funds` or `403 risk_blocked`. There is no
compensation path because there is nothing to compensate, no retry loop, and no dead-letter
state: **the payer tops up and taps accept again**, a new HTTP request with a new idempotency
key. A request never dies from a failed acceptance; only the payer, the requester, or the clock
can end it.

The idempotency record stays `processing` throughout, so a concurrent retry of the same key gets
`409 request_still_processing` instead of racing the original into the ledger (M3). On a `40001`
serialization failure 01's `withTransaction` retries the body — safe because nothing committed
and the whole body replays from the row lock forward.

### 6.3 Allocation

`mode: 'custom'` runs no algorithm: the caller supplies every `shareCents` and Σ shares must
equal `totalCents` exactly, else `422`. The deferred trigger is the backstop.

`mode: 'even'` uses **base, plus one cent to the first `rem`** — largest remainder with a
deterministic tie-break:

```ts
export function allocateEven(totalCents: number, n: number): number[] {
  const base = Math.floor(totalCents / n);       // integers throughout — never a float divide
  const rem  = totalCents - base * n;            // 0 <= rem < n
  return Array.from({ length: n }, (_, i) => base + (i < rem ? 1 : 0));
}
```

Σ = `base·n + rem` = `totalCents` by construction, for every input; shares differ by at most one
cent. `i` is the participant's **position in the submitted array**, stored verbatim in
`split_participants.position`, so the allocation is reproducible from the request body alone.

| `totalCents` | `n` | base | rem | shares |
|---|---|---|---|---|
| 1000 | 3 | 333 | 1 | `334, 333, 333` |
| 1 | 5 | 0 | 1 | `1, 0, 0, 0, 0` |
| 100 | 4 | 25 | 0 | `25, 25, 25, 25` |
| 7 | 2 | 3 | 1 | `4, 3` |
| 999999999 | 7 | 142857142 | 5 | 142857143 ×5, 142857142 ×2 |

**Zero shares.** A participant allocated 0 cents gets a `split_participants` row and **no
`money_requests` row** — `zero_share_has_no_request` makes that the only legal shape. They stay on
the roster, have nothing to accept, and count as satisfied when the parent status is derived. This
is why `amount_cents > 0` can stay strict, and why a 0-cent transfer — which 02 would rightly
reject — is unreachable from here.

The whole split is created in one `withTransaction`: parent row, then per participant a request
(only if the share is non-zero) and a participant row, then one `request.created` per request.
The trigger checks the sum once, at commit.

### 6.4 Parent status and partial fulfillment

Derived, never stored:

| `SplitStatus` | Rule |
|---|---|
| `cancelled` | `cancelled_at IS NOT NULL` |
| `settled` | every participant satisfied — request `accepted`, or share is 0 |
| `open` | at least one request is `pending` |
| `closed_unsettled` | nothing `pending`, and at least one request `declined` or `expired` |

```sql
-- isSplitSettled(tx, splitId)
SELECT NOT EXISTS (
  SELECT 1 FROM split_participants p JOIN money_requests r ON r.id = p.request_id
   WHERE p.split_id = $1 AND r.status <> 'accepted');
```

`collectedCents` = Σ shares of accepted participants + Σ zero shares; `outstandingCents` =
`total_cents − collectedCents`. Partial fulfillment therefore needs no state of its own: three
paid and two declined is `closed_unsettled` with `outstandingCents > 0` and a per-participant
breakdown in the same response. The creator's remedies are exactly two — **cancel the split**
(kills the pending children, keeps the collected money) or **create a fresh request** to whoever
declined or lapsed. No re-open, no reminder, no nudge (§2).

Under `SERIALIZABLE`, two siblings accepting concurrently both run `isSplitSettled` over rows the
other is writing; SSI aborts one, `withTransaction` retries it, and the retry sees the sibling
committed. Exactly one `split.settled` is emitted, and §9 proves it with `Promise.all`.

### 6.5 Expiry

`expires_at = created_at + 30 days`, fixed at creation. Split children inherit the parent's
creation time, so a split expires as a unit.

1. **The gate.** Accept and decline compare `now()` against `expires_at` **inside the
   transaction** and reject `409 request_expired` regardless of what `status` says. Correctness
   never depends on a job having run.
2. **The materializer.** `sweepExpiredRequests()` runs on a 60-second interval timer in
   `services/requests` — one interval, no scheduler:

```sql
WITH due AS (
  SELECT id FROM money_requests
   WHERE status = 'pending' AND expires_at <= now()
   ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED)
UPDATE money_requests m SET status='expired', resolved_at=now()
  FROM due WHERE m.id = due.id RETURNING m.*;
```

One `request.expired` per returned row via `enqueueEvent` in the same transaction. The
`status = 'pending'` predicate makes a re-run a no-op — idempotent by construction, safe under
two workers via `SKIP LOCKED`. The sweeper exists only so listings read correctly and so 09 can
tell the requester nobody paid; it is a materializer, never a gate. Upgrade trigger: when it must
run outside the API service, move it behind EventBridge — the signature does not change.

### 6.6 Gates

- **Create** — `requireKycApproved(requester)` (03). An unverified user cannot solicit money.
- **Accept** — the KYC gate is inherited from 02's transfer path; 08 does not re-implement it.
- Both parties must resolve to active users; a `resolvePayee` miss is `404 payee_not_found`.
- Requester ≠ payer, DB-enforced by `no_self_request`.

## 7. Events

All via `enqueueEvent(tx, …)` inside the owning transaction (manifest §6.6). At-least-once; 09
dedupes on `event_id`. 08 sends nothing to anyone.

| Type | Emitted when | Payload beyond the envelope |
|---|---|---|
| `request.created` | Create, once per request including split children | `requestId, requesterId, payerId, amountCents, note, expiresAt, splitId?` |
| `request.accepted` | Acceptance commits | `requestId, requesterId, payerId, amountCents, transferId, splitId?` |
| `request.declined` | Payer declines | `requestId, requesterId, payerId, amountCents, splitId?` |
| `request.cancelled` | Requester cancels, incl. children of a cancelled split | `requestId, requesterId, payerId, amountCents, splitId?` |
| `request.expired` | Sweeper flips the row | `requestId, requesterId, payerId, amountCents, splitId?` |
| `split.settled` | The acceptance that leaves nothing outstanding | `splitId, creatorId, totalCents, participantCount` |

08 emits no balance-change event. Acceptance already produced 02's `transfer.completed`;
`request.accepted` carries `transferId` so 09 can correlate the two and decide whether that is
one notification or two. That decision is 09's.

## 8. Failure modes

| Failure | Behaviour |
|---|---|
| Insufficient funds at accept | Transaction aborts; request stays `pending`; no entries, no events; `422 insufficient_funds`. No retry, no queue. |
| `RiskGate` blocks the accept | Same shape, `403 risk_blocked`. The request survives; risk may clear later. |
| Accept of an expired request the sweeper has not reached | `409 request_expired` — the gate reads `expires_at`, not `status`. |
| Two payers accept siblings of one split concurrently | Both succeed. They contend only on the requester's `accounts` row, locked in sorted order by 02. Exactly one `split.settled`. |
| Same request accepted twice under one idempotency key | First wins; second sees `processing` → `409`, or the stored response → `200` replay. One transfer. |
| Accept and decline race on one request | The `FOR UPDATE` on the request row serializes them; the loser gets `409 request_not_pending`. If accept lost, no ledger entry exists. |
| Create retried after a network drop | `idempotent()` replays the stored response. One row, one `request.created`. |
| Custom shares do not sum | `422` at the service; the deferred trigger is the DB backstop if a code path ever forgets. |
| Split creation partially fails (one payer unresolvable) | The whole `withTransaction` rolls back — no parent, no children, no events. Splits are all-or-nothing. |
| Requester cancels while the payer is accepting | The request-row lock decides. Cancel first → accept gets `409 request_not_pending`. Accept first → cancel gets `409`; the money moved, and the remedy is a new transfer or a dispute (10). |
| Sweeper crashes mid-batch | Uncommitted rows stay `pending`; the next run picks them up. `SKIP LOCKED` keeps two workers off each other. |
| A very popular requester — one wallet credited by dozens of accepts | Row-lock contention on one `accounts` row: M8, owned by split 12, which wraps 02's write path. 08 needs no change. |

## 9. Test plan

TDD, Vitest, integration against the live Compose stack, `AWS_ENDPOINT_URL` as the only switch.
Tests that must exist:

**Allocation — pure, no DB**
1. `allocateEven(1000, 3)` → `[334, 333, 333]`; `allocateEven(1, 5)` → `[1, 0, 0, 0, 0]`.
2. `allocateEven(100, 4)` → all 25s; `(7, 2)` → `[4, 3]`; `(1, 1)` → `[1]`; `(999999999, 7)` sums exactly.
3. Property: ∀ `total` ∈ [1, 10⁷], `n` ∈ [1, 25] — `Σ shares === total` and `max − min ≤ 1`.

**Zero-cent participants**
4. Even split of 1 cent across 5 payers creates **one** `money_requests` row and five
   `split_participants` rows; the four zero rows have `request_id IS NULL`.
5. That split reaches `settled` when the single 1-cent request is accepted.
6. Raw insert of a 0-share participant carrying a `request_id` → `zero_share_has_no_request`.

**A request holds no money** — the load-bearing test of this split
7. `getBalance` for requester and payer identical before and after `POST /v1/requests`, and zero
   `ledger_entries` for the period. Same assertion for a 5-participant `POST /v1/bill-splits`.

**Acceptance**
8. Accept succeeds → two legs summing to zero under one `ref_id`, both balances moved,
   `status = accepted`, `transfer_id` set.
9. **Accept fails on insufficient funds** → `422`, still `pending`, `transfer_id` null, zero
   ledger entries for that payer, zero outbox rows enqueued.
10. Accept with `RiskGate` driven to `block` → `403`, request still `pending`.
11. Accept by a non-payer → `403 not_the_payer`; accept of a terminal request → `409 request_not_pending`.
12. Accept where `expires_at` is past but `status` is still `pending`, sweeper stubbed out →
    `409 request_expired`, no ledger entries.
13. Architecture test: `@app/requests` imports none of `postEntries`, `placeHold`, `settleHold`.

**Concurrency — genuinely concurrent, `Promise.all` (manifest §6.4)**
14. **Two participants accept the same split simultaneously** → both `200`, requester credited
    exactly `share₁ + share₂`, two distinct `ref_id`s, derived status correct.
15. Three participants of a 3-way split accept simultaneously → `settled`, and **exactly one**
    `split.settled` event in the outbox.
16. Same request, same idempotency key, two concurrent accepts → one transfer; responses
    `{200, 409 request_still_processing}` or two identical `200`s. Never two transfers.
17. Accept and decline one request concurrently → exactly one succeeds; if decline won, zero
    ledger entries exist.
18. Concurrent `POST /v1/requests` under one key → one row, one `request.created`. Two concurrent
    sweeps over one due set expire each row exactly once.

**Lifecycle, expiry, splits, gates**
19. Decline → `declined`, `resolved_at` set, no balance change, `request.declined` enqueued.
    Cancel by requester → `cancelled`; by anyone else → `403 not_the_requester`.
20. `sweepExpiredRequests` flips due rows and emits one event each; an immediate second run flips
    zero rows and emits zero events.
21. Custom shares summing to the total create N requests; not summing → `422`; a raw SQL insert
    violating the sum raises `23514` at commit.
22. Cancel a split with one accepted and two pending children → the two become `cancelled`, the
    accepted one untouched, `outstandingCents` reflects only the cancelled shares.
23. Partial fulfillment — one accept, one decline, one expiry → `closed_unsettled`, and
    `collectedCents` equals the accepted share.
24. Duplicate participant, 26 participants, self as participant → `422` each. A split whose
    handle does not resolve → `404` with zero rows in all three tables.
25. Unapproved requester creating → `403 kyc_not_approved`. Unapproved payer accepting → `403`
    raised inside 02, request still `pending`.

## 10. Definition of done

- F8 is met end to end: a user can request money from another user and split a bill N ways.
- All three tables exist with every constraint in §3, including the deferred sum trigger, and a
  migration test proves each one rejects its violation.
- Acceptance reaches the ledger **only** through `executeP2PTransferInTx` (test 13).
- `allocateEven` sums exactly across the property test's whole range, including 1000/3 and 1 cent
  across 5.
- A pending request provably changes no balance (test 7); a failed acceptance leaves it `pending`
  with no ledger entry and no event (test 9).
- All six events flow through `enqueueEvent(tx, …)` with the fields in §7; nothing here calls
  SNS, SES, or any notification API.
- Every concurrency claim in §6 and §8 has a `Promise.all` test that fails if its guard is removed.
- Keyed endpoints reject a missing key, replay a completed one, and `409` a `processing` one.
- Integration tests green against the Compose stack, `AWS_ENDPOINT_URL` the only environment switch.

## 11. Open questions for the plan

1. **02's transfer entry point.** §4.0 pins `executeP2PTransferInTx(tx, input)` and
   `resolvePayee(identifier)`; 02's spec is being written in parallel and the manifest names only
   its ledger primitives. If 02 exposes the composable transfer differently — as a service method,
   or taking account IDs rather than user IDs — 08 adopts 02's shape. What 08 will not compromise
   on: it must be callable **inside a caller-supplied transaction**, so the request's state change
   and the ledger write commit together. If 02 can only offer a function owning its own
   transaction, acceptance needs a deterministic key (`req_accept:<requestId>`) passed down, and
   §6.2 changes.
2. **One notification or two on acceptance.** `transfer.completed` (02) and `request.accepted`
   (08) describe the same moment to the same two people. 09 owns the call; 08 supplies
   `transferId` on its event either way.
3. **The 30-day expiry window** is an engineering default, not a product decision. Changing it is
   one constant and one test fixture.
4. **08 → 03 is an edge the manifest's graph does not draw** (§4 lists 08 as depending on 02
   alone). `requireKycApproved` at *creation* is the addition; acceptance inherits the gate from
   02. Not an ordering problem — 03 lands in group A, 08 in group B — but the graph should say so.
   Drop the create-time gate if the project prefers the drawn graph; the cost is that unverified
   users can solicit money they cannot receive.
