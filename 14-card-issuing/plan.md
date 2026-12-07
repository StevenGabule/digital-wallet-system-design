# 14 — Implementation plan (reconciled against shipped 01–13)

## 1. Deltas / decisions

**D1 — four migrations.** `0025_card_issuing_enums` adds `account_kind 'card_settlement'` and
`transaction_type 'card_purchase'`; `0026_card_issuing` re-creates `chk_accounts_owner` `NOT VALID`,
seeds `acc_card_settlement_usd` and builds the four tables; `0027_card_issuing_validate` runs the
`VALIDATE`. The first split is forced: the runner wraps each file in one transaction, and Postgres
refuses to use an enum value in the transaction that added it. The second keeps the full-table
validation out of the transaction holding 0026's `ACCESS EXCLUSIVE` lock on `accounts` — the
`NOT VALID` + `VALIDATE` pattern only avoids blocking writes when the two run in separate
transactions. `0028_coverage_split_shape` was added while building (V7).

**D2 — ID prefixes.** `crd` (card), `iau` (issuing authorization), `ict` (issuing card transaction)
join 01's `ID_PREFIXES`, one comment line, like every split since 03.

**D3 — the seventh account kind.** 02's partition proof (`_EveryKindIsListed`) forces the kind into
`SINGLETON_KINDS`; `CHART_OF_ACCOUNTS` gains the row, so `ensureChartOfAccounts` re-seeds it after
every test truncate and 02's chart-of-accounts guard compares against the migration's seed unchanged.
`chk_accounts_owner` is dropped and re-added `NOT VALID` + `VALIDATE` (no write-blocking lock on a
large `accounts`). 11's fee decision (no seventh kind for network fees) does not bind here: the
network settlement liability is a balance finance must see on its own, and parking it in
`payout_clearing` would mix it with ACH payouts in flight.

**D4 — 06's seam.** `RiskContext.action` gains `'card_authorization'` — the change 02's seam notice
says belongs on the interface itself. 06's evaluator already falls back to the global ceiling for an
action with no per-action entry; nothing in `@app/risk` changes. Principal is the cardholder with no
scopes; the idempotency key is the provider event id, so a redelivery does not double-count velocity.

**D5 — scopes.** Card routes reuse `wallet:read` / `wallet:write` (05, 07 and 08 did the same); the
registry text for `wallet:write` names cards. No new scope, so no token-issuance change.

**D6 — config.** `cardIssuing: { processor: 'log' | 'simulated', webhookSecret }` from
`CARD_ISSUING_PROCESSOR` and `CARD_ISSUING_WEBHOOK_SECRET` (a `secretsmanager:` reference resolves
like 04's rail secret; required with no default since V8). A separate secret, not 04's: a leaked ACH-partner secret must not be able to
forge a card clearing.

**D7 — decline by rollback.** §6.2 is implemented with a thrown `CardDecline`: `withTransaction` rolls
everything back, then a second transaction records the decline. 02's `InsufficientFundsError` and
`AccountNotActiveError` are thrown before any failing SQL, so catching them would have been possible
in place — but only for the first write; an increment's release would survive. One rule for every
decline is the simpler correct thing.

**D8 — where it runs.** Routes mount in `services/api` (05/07/08's edge). `expireCardAuthorizations`
rides the existing api sweeper tick. No new service, no new AWS resource, no bootstrap change.

**D9 — 09.** `card.purchase.captured` and `card.refund.posted` join `INDEXED_TYPES`;
`card.authorization.approved`, `card.authorization.declined` and `card.refund.posted` join
`NOTIFIED_TYPES`; `TYPE_MAP` maps `card_purchase`; two notification kinds (`card_authorized`,
`card_declined`) join the routing table, and a card refund reuses `refund_received`.
No enrichment change: each card header's `ref_id` carries only the settled posting (the hold lives
under 02's own refs), so 09's family sum is exact by construction.

**D10 — 13.** `/v1/cards` joins `ROUTE_CLASSES` as `mutation_nonfinancial`; the route-enumeration test
registers `cardRoutes`; `packages/cards` joins the by-construction import allow-list (it is a posting
package by definition); the panGuard assertion names the card routes; the coverage map claims F13 and
narrows X3.

**D11 — 04's no-PAN walk.** Every new text column is either prefix-CHECKed, `token_ref`, short `char`,
enum-style, or listed in `pan-allowlist.ts` with its guard (the webhook Luhn scan for processor ids
and merchant names). `card_network_events.outcome` carries a `contains_pan_like` CHECK.

**D12 — scope documents.** `requirements.md` gains F13 (v2) and narrows X3; the manifest lists split
14, its edges and its place in the order.

**D13 — latency.** No new latency assertion (spec §11 Q3): the decision is 02's posting path plus one
indexed card read; N3's test owns that path.

## 2. Build order

Stage A: migrations + 01/02/04/06 seams (D1–D6, D11) + `@app/cards` core (types, processor, issuing,
decisions, lifecycle, webhook receive) with its tests.
Stage B: routes + api wiring + 09/13 integration (D8–D10) + property test.
Stage C: scope documents (D12), DoD audit, full `npm run verify`.

## 3. Deviations found while building

**V1 — card and authorization rows lock `FOR NO KEY UPDATE`.** The first concurrency test deadlocked:
the deciding transaction's first write (the event row) takes `FOR KEY SHARE` on the card through its
foreign key, and `FOR UPDATE` on the same card conflicts with every other message's share. `NO KEY
UPDATE` still excludes every other card locker and is compatible with foreign-key checks. Spec §6.2
records it.

**V2 — a burst on one card can return 503.** A message that waited for the card lock wakes with an
older snapshot, so its wallet lock raises 40001 and it retries. Five retries can run out under an
adversarial burst; the answer is then 503 with nothing kept, and the processor redelivers the same
event. The burst tests deliver the way the processor does (redeliver on 503) and assert exactly one
decision per event.

**V3 — reversals defer in read-only mode too.** Releasing a hold writes ledger legs, which 13's guard
refuses outside `full`. A reversal of an open authorization therefore answers 503 like a clearing;
one with nothing to release is still answered `ignored`.

**V4 — re-reserving never fails an obligation.** After a reversal or a clearing, a remainder the
wallet can no longer reserve (frozen since the purchase, or below zero after a correction) goes
unreserved and the authorization closes, instead of failing the message.

**V5 — the 24-hour sum counts what is still owed or taken.** Open authorizations count their approved
amount; every other non-declined one counts its captured amount. A reversed or expired authorization
stops counting against the limit.

**V6 — a cross-suite isolation bug in 13's audit tests, fixed in passing.** The first full verify run
failed three of 12's queue tests. None of 14's code runs in that suite. The cause, traced through the
global audit store: 13's chain-collision test switched `ledger_mutations_chain` off with `ALTER TABLE
… DISABLE TRIGGER`. That trigger lives on the one GLOBAL audit table every parallel suite writes to.
For the ~50 ms it was off, every other suite's postings appended at chain_seq 0, collided with their
own second append, and exhausted all five retries. 12's drain then left a message in flight for the
30 s visibility timeout, and its next two tests inherited it. 14 did not create the bug; its added
load made the window land on a drain. The fix is test-only:

- `asReplicaSession` (`@app/test-support`) bypasses triggers for one transaction on one connection
  (`SET LOCAL session_replication_role = replica`).
- 13's two tamper/collision tests and 10's tamper test use it.
- 13's collision test now really collides: each attempt's blocker is committed after that attempt's
  snapshot is taken. Previously only the disabled trigger made it fail.
- Its cleanup works: the no-delete guard used to swallow it, so every run leaked blockers.
- A by-construction scan fails the build on any `ALTER TABLE audit.… DISABLE|ENABLE TRIGGER` under
  `packages/` or `services/`. It has a negative control.

**V7 — `0028_coverage_split_shape`.** 13's coverage tables are global, and `0022` pinned
`requirement_claims.split` to `01`–`13` with a CHECK. The coverage audit crashed recording F13's claim
by `14-card-issuing`. 0028 replaces the pin with a shape check (`NN-name`). Membership stays where the
manifest is: `KNOWN_SPLITS` and the coverage test that fails a claim naming an unknown split. Like
0022, it takes the global-DDL advisory lock and is a no-op for every per-schema runner after the first.

**V8 — three fixes from the security review of the merged split (PR #3).** All three were real; the
new tests reproduced each before the fix.

- **The webhook secrets had defaults.** `CARD_ISSUING_WEBHOOK_SECRET` fell back to a constant in the
  source tree, copied from 04's `RAIL_WEBHOOK_SECRET`. A deploy that forgot the variable would
  accept forged clearings and refunds signed with a public string. Both are now required, with no
  default and the 32-character floor, the posture 02 set for `QR_SIGNING_SECRET`. 04's spec
  (§6.11) never listed a default, so the code now matches it. `.env.example` carries both, and an
  existing `.env` must add them by hand.
- **The PAN scan read bytes, not values.** A JSON escape (`\u0034…`) or an exponent-form number
  hides a digit run from the raw-bytes scan, and `JSON.parse` hands back a PAN that would be stored
  in `merchant_name`. The webhook now also scans every parsed value and key, using 04's walker,
  exported as `findPanPath`. That walker now scans object keys too, before a key can join the path
  it logs.
- **The stand-in processors derived the token from the card id.** The id is public, so anyone could
  compute the token. It is now an HMAC under the card-issuing secret, behind its own label. It is
  still deterministic per card id, so a retried provision returns the same card.

A `contains_pan_like` CHECK on `merchant_name` was considered and not added. Unlike the app scan, the
SQL function has no Luhn test, so it would refuse a legitimate descriptor with a long digit run.
That would break "a clearing always posts" (§6.5).
