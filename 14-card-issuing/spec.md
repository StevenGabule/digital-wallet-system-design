# Split 14 — Card Issuing

**Requirements owned:** F13 (debit cards on the wallet balance — promoted from X3 on 2026-12-06 as
the first v2 extension; the rest of X3 stays excluded, §2).
**Depends on:** 01 (`Money`, `withTransaction`, `enqueueEvent`, `Principal`, `idempotent()`, config,
scopes) · 02 (**API**: `placeHold`/`releaseHold`/`postEntries`, the chart of accounts, `RiskGate`
port) · 03 (**API**: `requireKycApproved` inside the deciding transaction) · 04 (**pattern**: the
`t=…,v1=…` webhook signature, `panGuard`, `token_ref`, the no-PAN schema walk) · 06 (**API**: the
real `RiskGate`, with one new `action`) · 10 (**schema**: the freeze rule — frozen blocks plain
debits only) · 13 (**pattern**: route classification, the by-construction allow-list, the read-only
mode row, the coverage map).
**Consumed by:** 09 (history rows and notifications off this split's events), 13 (coverage, audit
triggers already cover every posting this split makes).

---

## 1. Purpose

A user who passed KYC can spend their wallet balance anywhere cards are accepted, through a debit
card the platform issues via an **issuer processor**. The processor and the card network sit outside
the boundary; they ask us, in real time, whether to approve each purchase, and later tell us what
the merchant actually collected.

The load-bearing claim: **an authorization is the only way a card reserves money, and it reserves it
with 02's hold under the same sorted `FOR UPDATE` + `SERIALIZABLE` path a transfer uses.** Two
purchases racing on one wallet cannot spend the same cent; the second sees the first's hold.

The second claim is the one card networks force on every issuer: **a clearing is an obligation, not a
request.** Once the network says the merchant was paid, we owe the network — whether or not an
authorization exists, whether or not it expired, whether or not the wallet can still cover it. A
clearing always posts. When the wallet cannot cover it, the uncovered part is posted against
`suspense` as a receivable (R3's rule: user wallets never go negative; suspense is where an
unresolved receivable belongs) and an event tells operations.

---

## 2. Scope

### In scope

| Area | Detail |
|---|---|
| Card program | Virtual (active at issue) and physical (inactive until activated) debit cards on the user's USD wallet. At most 5 live cards per user, at most 1 live physical card |
| Lifecycle | Provision through the processor; activate; freeze/unfreeze (user lock); cancel (terminal) |
| Spending controls | Per-transaction limit, rolling-24-hour limit, user-blockable merchant categories; cash access (MCC 6010/6011) always declined |
| Real-time decisions | Authorization requests and incremental authorizations, answered synchronously inside the webhook response |
| Network lifecycle | Full and partial reversals, expiry, clearings (exact, partial, over-capture, multi-clearing, force-post, late presentment), refunds |
| Ledger | New internal singleton kind `card_settlement` — the network settlement liability. Holds for reservations; postings for clearings and refunds |
| Read side | One `transactions` header per posted card transaction (`card_purchase`, `refund`); events for 09 |
| Processor | `CardIssuingProcessor` interface, `Log` and drivable `Simulated` implementations, and a signed network driver for tests |
| HTTP | The user card surface and `POST /webhooks/card-issuing` |

### Out of scope (and which split owns it instead)

| Not here | Owner | Note |
|---|---|---|
| Card manufacture, mailing, PIN set/change, PAN/CVV display | processor · X8 | The PAN is generated and held by the processor; the client shows it through the processor's own component. Nothing here can hold one (M6) |
| Apple/Google Pay token provisioning, 3-D Secure, ATM cash | X3 (remainder) | ATM and cash MCCs are declined at program level |
| Issuer-filed chargebacks (a cardholder disputing a card purchase) | X3 (remainder) | 10's dispute flow is the acquiring side (top-ups). Upgrade trigger: first cardholder dispute volume |
| The daily cash movement to the network, interchange income, reconciling the network settlement report | X3 (remainder) → 11 | `card_settlement` only accumulates in v1. Upgrade trigger: the first real network settlement report — then 11 gains an issuing matcher and a settlement posting clears the account. **Built as split 15 (F14), 2026-12-07** |
| Network stand-in rules | processor | We honor their result: a stand-in approval arrives later as a force-post |
| Foreign currency | X4 | Non-USD authorizations are declined |
| Fraud rules | 06 | Called unchanged through `assessWithDeadline`, with `action: 'card_authorization'` |
| Pushing freezes and cancels to the processor | — | Not built: we decide every authorization, so our state is authoritative. Upgrade trigger: a processor that bills per live card or reissues physical cards on expiry |

---

## 3. Data model

Four migrations. Postgres cannot use a new enum value in the transaction that adds it, so
`0025_card_issuing_enums.sql` adds `account_kind 'card_settlement'` and `transaction_type
'card_purchase'` on its own; `0026_card_issuing.sql` builds everything else and re-adds
`chk_accounts_owner` `NOT VALID`; `0027_card_issuing_validate.sql` validates it in a transaction of
its own, so the full-table check never runs under 0026's write-blocking lock.
`0028_coverage_split_shape.sql` widens 13's global `audit.requirement_claims.split` CHECK, which
pinned split numbers to 01–13, to a shape check, so this split's F13 claim can be recorded.

### 3.1 The `card_settlement` singleton

`acc_card_settlement_usd`, kind `card_settlement`, owner NULL. Every clearing credits it, every refund
debits it. Its balance is what the platform owes the network for card spend not yet paid out — an
internal account, allowed to go either way. `chk_accounts_owner` is re-created to list it among the
owner-less kinds, `NOT VALID` then `VALIDATE`, so the rewrite never holds a write-blocking lock on the
accounts table. 02's `SINGLETON_KINDS` and `CHART_OF_ACCOUNTS` gain the kind and the row.

Holds keep 02's fixed pending counterparty (`payout_clearing`). A reservation is money on its way out,
which is exactly what that account models; only the *settled* side of a card purchase lands in
`card_settlement`.

### 3.2 `cards`

| Column | Type | Rule |
|---|---|---|
| `id` | text | `crd_` + 16 base32 |
| `user_id` | text → `users` | |
| `wallet_account_id` | text → `accounts` | the user's USD `user_wallet` at issue time |
| `form` | text | `virtual` \| `physical` |
| `status` | text | `inactive` \| `active` \| `frozen` \| `canceled` |
| `processor_token` | `token_ref`, unique | the only handle on the card; never leaves this table except inside the processor call |
| `brand`, `last4`, `exp_month`, `exp_year` | | from the processor; `last4` `char(4)` digits |
| `per_txn_limit_cents`, `daily_limit_cents` | bigint | defaults $2,500 / $5,000; per-txn ≤ daily; caps $10,000 / $20,000 |
| `blocked_categories` | text[] | subset of `{gambling, crypto, adult}` |
| `cancel_reason` | text | `lost` \| `stolen` \| `user_request`, iff canceled |
| `activated_at`, `canceled_at`, `created_at`, `updated_at` | timestamptz | |

Partial unique index: one live physical card per user. The 5-live-cards cap is enforced in the issuing
transaction under `SERIALIZABLE` (a count plus an insert into the counted predicate — SSI cancels one
of two concurrent issuers).

### 3.3 `card_authorizations`

One row per authorization the network asked about, approved or declined.

| Column | Rule |
|---|---|
| `id` | `iau_` + 16 base32 — ours |
| `card_id`, `user_id`, `wallet_account_id` | |
| `network_auth_id` | the processor's id; unique per card |
| `status` | `approved` (open) \| `declined` \| `reversed` \| `expired` \| `closed` (fully cleared) |
| `decline_reason` | iff `declined`; one of §6.3's codes |
| `requested_cents` | what the network first asked for |
| `approved_cents` | the current authorized amount: increments add, partial reversals subtract; 0 iff declined |
| `captured_cents` | what clearings have taken against it so far |
| `hold_id` → `holds` | the ONE live reservation; NULL iff declined |
| `hold_seq` | increments each time the reservation is re-placed (the hold's `saga_id` is `<id>:<seq>`) |
| `merchant_name`, `merchant_mcc`, `merchant_country` | as sent; `mcc` is 4 digits |
| `expires_at` | the hold's expiry; NULL iff declined |

### 3.4 `card_transactions`

One row per **posted** card movement: `capture` (a clearing against an authorization), `force_capture`
(a clearing with no open authorization), `refund`.

| Column | Rule |
|---|---|
| `id` | `ict_` + 16 base32 |
| `card_id`, `user_id`, `authorization_id` (nullable) | |
| `network_txn_id` | the processor's clearing/refund id — **unique**: a second message for the same clearing never posts twice |
| `amount_cents` | > 0 |
| `wallet_cents`, `suspense_cents` | the split of `amount_cents` between the wallet and suspense; they sum to it |
| `txn_id` → `transactions`, `ref_id` | the header and the posting this row produced |

### 3.5 `card_network_events`

The webhook ledger. Primary key `provider_event_id`; `event_type`; `body_sha256 bytea`; `card_id`
(nullable — an unknown token still gets an answer); `outcome jsonb` — the exact response body we
returned, so a redelivery gets the identical answer. `outcome` carries a `NOT contains_pan_like(...)`
CHECK. The raw body is never stored.

---

## 4. Public interface (`@app/cards`)

```ts
issueCard(principal, { form }, deps): Promise<Card>
activateCard(principal, cardId, { last4 }): Promise<Card>
setCardFrozen(principal, cardId, frozen: boolean): Promise<Card>
cancelCard(principal, cardId, reason): Promise<Card>
updateSpendingControls(principal, cardId, patch): Promise<Card>
getCard(principal, cardId) / listCards(principal, { includeCanceled })
listAuthorizations(principal, cardId, { status? })

receiveNetworkMessage({ rawBody, signatureHeader }, deps): Promise<NetworkResponse>
expireCardAuthorizations(limit?): Promise<number>

interface CardIssuingProcessor {
  provisionCard(req: { cardId: string; userId: string; form: CardForm }): Promise<ProvisionedCard>;
}
```

`deps` carries the `CardIssuingProcessor`, 06's `RiskGate`, and a `RailClock` (signature skew is
measured on it, as in 04). Processor selection is config (`CARD_ISSUING_PROCESSOR=log|simulated`),
never environment detection.

---

## 5. HTTP surface

All user routes are owner-scoped (another user's card is a 404, never a 403), carry `wallet:read` or
`wallet:write`, and mount `panGuard()` where they take a body. No route accepts a PAN, a CVV or the
processor token, and no response returns the token.

| Route | Notes |
|---|---|
| `POST /v1/cards` | `{ form }`. `Idempotency-Key` required (issuing calls a paid external service). 201 + card view. 403 `kyc_required`; 409 `card_limit_reached`; 503 `card_processor_unavailable` (key released — nothing committed) |
| `GET /v1/cards`, `GET /v1/cards/:id` | card view: id, form, status, brand, last4, expiry, controls, timestamps |
| `POST /v1/cards/:id/activate` | `{ last4 }` — physical only; 422 `last4_mismatch`; idempotent on an active card |
| `POST /v1/cards/:id/freeze` · `/unfreeze` | idempotent by state; 409 on a canceled card |
| `POST /v1/cards/:id/cancel` | `{ reason }`; terminal; open authorizations stay open — the merchant may still clear them |
| `PUT /v1/cards/:id/controls` | `{ perTransactionLimitCents?, dailyLimitCents?, blockedCategories? }` |
| `GET /v1/cards/:id/authorizations` | the "pending card transactions" view; `?status=approved` |
| `POST /webhooks/card-issuing` | `X-Issuing-Signature: t=…,v1=…` over the raw bytes with `CARD_ISSUING_WEBHOOK_SECRET` — a secret of its own, because a forged authorization or clearing moves money; required, with no default. 64 KiB cap |

Route classes (13 §6.4): `/v1/cards*` is `mutation_nonfinancial` — issuing or freezing a card moves no
money. The webhook is under `/webhooks`, a `correction` the edge never blocks; read-only handling is
this split's own (§6.6).

---

## 6. Mechanisms

### 6.1 Issuing a card

KYC gate (03) → the user's wallet must exist → cap pre-check → `provisionCard` on the processor
(**outside** any transaction; the processor is idempotent on our pre-minted card id) → one
`SERIALIZABLE` transaction: re-check the caps, insert the row, `enqueueEvent('card.issued')`. A
processor failure commits nothing and answers 503 with the idempotency key released. A crash after
provisioning leaves an orphan card at the processor that no one holds a number for and that we
decline on sight — the safe direction.

### 6.2 The authorization decision

```
receive → verify signature over raw bytes → size cap → Luhn scan → parse → Luhn scan of every value and key
  ↳ already answered (provider_event_id)? → the stored outcome, byte-identical
pre-checks (no transaction): card by token, status, expiry, currency, MCC, per-transaction limit
risk: assessWithDeadline(06, action 'card_authorization')     ← before any transaction (02's rule)
SERIALIZABLE transaction:
  INSERT card_network_events … ON CONFLICT DO NOTHING           ← the race with a redelivery
  lock the card row (FOR NO KEY UPDATE); re-run the card checks under the lock
  requireKycApproved(user, { tx })                              ← in-transaction (03's TOCTOU rule)
  wallet status; degradation mode
  rolling-24h spend on this card + amount ≤ daily limit          ← card lock + SSI
  risk verdict → placeHold(wallet, amount, saga '<iau>:1', expiry +7d)  ← solvency, sorted locks
  INSERT card_authorizations (approved); enqueueEvent('card.authorization.approved')
COMMIT → { approved: true, authorizationId, approvedAmountCents }
```

**Every decline throws, rolls the whole transaction back, and is then recorded in a second short
transaction.** That is what makes partial work impossible: an incremental authorization releases the
old hold and places a bigger one, and if the bigger one is unaffordable the release must not survive.
The declined path writes the event row (and, for a known card, a `declined` authorization row) and
returns `{ approved: false, declineReason }`. A redelivered event id returns the first answer, approve
or decline, whatever changed in between.

**Precedence** is fixed, so a decline names the first rule that failed, not whichever ran first:
validation → card → KYC → account → mode → controls → risk → funds.

**The rolling-24h spend** sums, over the card's authorizations created in the last 24 hours, the
approved amount of each open one and the captured amount of every other non-declined one. A reversed
or expired authorization stops counting; an over-capture (a tip) counts at what the merchant took.

**The card lock is `FOR NO KEY UPDATE`, never `FOR UPDATE`.** Every row that references a card (the
event row this transaction writes first, an authorization, a card transaction) takes `FOR KEY SHARE`
on it through its foreign key, which `FOR UPDATE` conflicts with: two messages for one card would each
hold a share and wait for the other's. Authorization rows are locked the same way for the same reason.
The card lock serializes deciders; it does not make their snapshots fresh. A waiter wakes with a
snapshot older than the holder's commit, so its wallet lock raises `40001` and the decision re-runs on
fresh numbers (SSI covers the 24-hour sum the same way). A burst on one card can exhaust 01's five
retries; that answers 503, nothing of the attempt is kept, and the processor redelivers the same
event.

### 6.3 Decline codes

`card_not_found` · `card_inactive` · `card_frozen` · `card_canceled` · `card_expired` ·
`currency_not_supported` · `invalid_amount` · `kyc_not_approved` · `account_frozen` ·
`account_closed` · `system_read_only` · `merchant_category_blocked` · `exceeds_transaction_limit` ·
`exceeds_daily_limit` · `risk_blocked` · `risk_unavailable` · `insufficient_funds` ·
`authorization_not_open` (an increment on a closed authorization).

### 6.4 One live reservation per authorization

An authorization owns exactly one pending hold. Every amount change — an approved increment, a partial
reversal, a non-final clearing that leaves a remainder — releases the current hold and places a new
one for the new amount **in the same transaction** (`hold_seq` + 1). The solvency check then sees the
true question: can the wallet afford the *new total*, given that the old reservation is no longer
counted? No hold is ever resized in place, because 02's holds are all-or-nothing.

Lock order is always card or authorization row → hold row → account rows in sorted order. 02's hold
sweeper locks holds only, never an authorization, so the two cannot form a cycle.

Re-reserving after a reversal or a clearing never fails the message: those are obligations. If the
wallet was frozen since the purchase (a freeze blocks new pending debits) or a platform correction
left it unable to cover the remainder, the remainder goes unreserved and the authorization closes; a
later clearing is a force capture whose shortfall suspense fronts.

### 6.5 Clearings, force-posts and refunds

A clearing `C` against an **open** authorization: release the current hold, post `C`, add to
`captured_cents`. If the message says `final: false` and authorized money remains, re-reserve the
remainder; otherwise the authorization is `closed`. A clearing with no open authorization (none
given, unknown, declined, reversed, expired, closed) is a **force capture** — same posting, nothing to
release. That one path covers stand-in approvals, late presentment after expiry, and split shipments
past the first.

The posting, under a fresh `ref_id` that is also the header's:

```
debit  user_wallet       W = min(C, available after the release)   (0 if the wallet is frozen or closed)
debit  suspense          S = C − W                                 (only when S > 0)
credit card_settlement   C
```

`S > 0` emits `card.shortfall.recorded` — a receivable operations must collect. The wallet never
goes negative, and the network is always paid. The available balance is read with a plain
`SELECT` before `postEntries` takes its sorted locks; taking a lock on the wallet first would break
the sorted-order rule against a concurrent refund. If the wallet changed since the snapshot,
`postEntries`' `FOR UPDATE` raises `40001` and `withTransaction` retries with fresh numbers.

A refund `R`: debit `card_settlement`, credit the wallet (a frozen wallet still accepts credits; a
closed one cannot, so the credit lands in `suspense` and `card.refund.unapplied` is emitted).

Every posted movement writes one `transactions` header (`card_purchase` or `refund`, `completed`,
`note` = merchant name) and one `card_transactions` row, and emits `card.purchase.captured` or
`card.refund.posted` carrying `txnId` and `refId`, which is all 09's indexer needs. History shows the
wallet's own leg only: a clearing a frozen wallet could not pay has no wallet leg, so it is not a
history row until operations collects the receivable.

### 6.6 Reversals, expiry and degraded mode

A reversal of the open remainder (or with no amount) releases the hold: `reversed` if nothing was
captured, `closed` if something was. A smaller amount re-reserves the difference (§6.4). A reversal
for an unknown or no-longer-open authorization is acknowledged and recorded as `ignored`.

`expireCardAuthorizations` claims `approved` rows past `expires_at` with `FOR NO KEY UPDATE SKIP LOCKED`,
releases each hold, and marks the authorization `expired`. 02's own hold sweeper may get there first;
`releaseHold` is idempotent either way, and a clearing that arrives later is a force capture.

In `read_only` or `outage` mode an authorization is declined `system_read_only` — an explicit answer,
so the network does not stand in for us. Clearings, refunds and reversals of an open authorization are
obligations we cannot refuse (a reversal releases a hold, which writes ledger legs 13's guard refuses),
so they answer `503 system_read_only` before touching the ledger and the processor retries them after
recovery. A message that writes no ledger legs (a duplicate clearing, a reversal with nothing to
release) is still answered. 13's database guard stays the backstop.

### 6.7 PAN safety

Nothing in this split can hold a PAN. Processor tokens are `token_ref`; every id column carries a
prefix CHECK or a 04 allow-list entry naming its guard; every webhook body is Luhn-scanned, as raw bytes before
it is parsed and as values and keys after (an escape such as `\u0034` hides a digit from the bytes), before
anything is stored. The token is redacted from logs (04's `railLogRedaction` already covers
`processorToken`).

---

## 7. Events

| Type | Payload (beyond the envelope) | Consumers |
|---|---|---|
| `card.issued` | cardId, userId, form, status, last4 | 13 |
| `card.status_changed` | cardId, userId, from, to | 13 |
| `card.controls_updated` | cardId, userId, controls | 13 |
| `card.authorization.approved` | authorizationId, cardId, userId, amountCents, merchantName | 09 notify |
| `card.authorization.declined` | authorizationId?, cardId?, userId?, amountCents, reason, merchantName | 09 notify (when the user is known) |
| `card.authorization.incremented` / `.reversed` / `.expired` | authorizationId, cardId, userId, amounts | 13 |
| `card.purchase.captured` | txnId, refId, cardId, userId, amountCents, suspenseCents, authorizationId? | 09 index |
| `card.refund.posted` | txnId, refId, cardId, userId, amountCents | 09 index + notify |
| `card.shortfall.recorded` / `card.refund.unapplied` | txnId, refId, userId, amountCents | 13 (operations) |

---

## 8. Failure modes

| # | Situation | Behaviour |
|---|---|---|
| 1 | Two authorizations race on one wallet for more than it holds | Sorted locks + SERIALIZABLE: exactly the affordable ones approve |
| 2 | Two authorizations race on one card past the daily limit | The card row lock serializes the deciders; SSI aborts any decision made on a stale 24-hour sum |
| 3 | The same event delivered twice, concurrently | Unique `provider_event_id`; the loser returns the stored answer |
| 4 | Same clearing under two event ids | Unique `network_txn_id`; the second is acknowledged as `duplicate_clearing`, nothing posts |
| 5 | Clearing larger than the authorization (tip) | Released hold + full posting; uncovered part to suspense |
| 6 | Clearing after expiry or with no authorization | Force capture |
| 7 | Clearing on a frozen wallet | Posted entirely against suspense; frozen wallets cannot be debited (10) |
| 8 | Increment unaffordable | Whole transaction rolled back; the original reservation is untouched |
| 9 | Risk gate times out | Declined `risk_unavailable` (02 fails closed at the seam; 06 may fail open inside it) |
| 10 | Read-only mode | Authorizations declined; clearings, refunds and reversals 503 and are retried by the processor |
| 13 | A burst of messages on one card exhausts the serialization retries | 503 with nothing kept; the processor redelivers the same event and gets exactly one decision |
| 11 | Processor down while issuing | 503, nothing committed, key released |
| 12 | Forged or stale webhook | 401 before any parse; no table touched |

---

## 9. Test plan

Integration against the live Compose stack; the processor and network are the drivable simulator.

- **Issuing** — virtual active, physical inactive → activate (last4 check); caps (5 live, 1 physical)
  including two concurrent issuers; KYC gate; processor failure commits nothing; another user's card
  is a 404; the card view never carries the token.
- **Decisions** — one test per decline code in §6.3; approval places exactly one hold and moves
  `available`, not `balance`; precedence; redelivery returns the identical answer.
- **Concurrency** (`Promise.all`) — N authorizations on one wallet each worth more than half: exactly
  the affordable number approve; N on one card past the daily limit; concurrent duplicate delivery.
- **Lifecycle** — increment approve/decline (decline leaves the original hold intact); partial and full
  reversal; clearing exact / partial / over / multi (non-final then final) / force; duplicate clearing;
  refund, including to a frozen wallet; expiry by the sweeper and by 02's sweeper first; a late
  clearing after expiry.
- **Webhook security** — unsigned, tampered, stale, oversized, PAN-shaped, same id with a different
  body (422); nothing written in each case.
- **Degraded mode** — read_only declines authorizations and 503s clearings, refunds and reversals.
- **Ledger invariants** (property test) — a seeded random sequence of card operations; afterwards the
  ledger sums to zero, every account equals its resum, no wallet went negative, every open
  authorization has exactly one pending hold of `approved − captured`, and `card_settlement` equals
  captures minus refunds.
- **Read side** — real outbox rows through 09's real enrichment and projection: a purchase is one
  out-row for exactly the wallet's leg; a refund is an in-row; the notifier renders approvals, declines
  and refunds with ids and cents only in `data`.

---

## 10. Definition of done

1. `0025`–`0028` apply on a fresh database and on one migrated to `0024`; `acc_card_settlement_usd`
   seeded; 02's chart-of-accounts guard passes with the new row.
2. Virtual and physical cards issue, activate, freeze, unfreeze and cancel through the HTTP surface;
   `POST /v1/cards` is idempotent; caps hold under concurrency.
3. The authorization decision implements §6.2 with every §6.3 code tested, and redelivery returns the
   stored answer.
4. Increments, reversals, clearings (all five shapes), refunds and expiry post exactly the §6.5 legs,
   proven per shape.
5. Concurrent authorizations cannot overdraw a wallet or exceed a daily limit (`Promise.all`).
6. A clearing always posts; uncovered amounts land in suspense with an event; no wallet goes
   negative.
7. The webhook verifies the signature over raw bytes before anything else, with its own secret.
8. Read-only mode declines authorizations and defers clearings, refunds and reversals.
9. The property test holds every invariant in §9.
10. The no-PAN schema walk passes with the new tables; the by-construction import allow-list names
    `packages/cards`; every new route is classified.
11. Card spend reaches 09's history and notifications; F13 is claimed in the coverage map with
    passing tests.

---

## 11. Open questions for the plan

1. **Where the routes mount.** 05, 07 and 08 ride the combined `services/api` edge; a separate service
   buys nothing until card traffic needs its own scaling. Recommendation: mount in `services/api`.
2. **Where the expiry sweep runs.** `services/api` already runs a 5-second sweeper tick for 03/07/08.
3. **Authorization latency budget.** N3's p99 < 800 ms is the stated budget (networks allow ~2 s
   end to end). Measured, not asserted, in v1 — the existing N3 test already owns the posting path
   this reuses.
