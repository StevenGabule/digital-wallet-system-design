# 09 — Implementation plan (reconciled against shipped 01–08)

Spec authoritative except where a shipped contract wins. Open questions §11.1–.6 are all
resolved below; deltas are the complete list.

## 1. Deltas from the spec

**D1 — §11.1 resolved the strong way, already.** 01's published envelope carries `eventSeq`
(the outbox row's monotonic `seq`) plus `eventId`, `type`, `occurredAt` (stamped by
`enqueueEvent` inside the write tx). External versioning works as §6.3 designed it.
The bus is **EventBridge**, not SNS — consumers are EventBridge rules → SQS targets,
exactly 06's shipped `ensureRiskQueues` shape, copied for `read-side-index` and
`read-side-notify` (each with a DLQ).

**D2 — §7.2's emitter obligation (`parties[]`, `counterparty_display[]`) is replaced by
indexer-side enrichment from the ledger.** The emitters are shipped; retro-obligating five
splits to denormalize display data into their payloads is a cross-split rewrite. Instead:
every indexed event carries a `txnId`, and the indexer — running as `read_side_ro`, which
holds `SELECT` on `transactions`, `ledger_entries`, `accounts`, `users` (0003) — loads the
header + legs + account owners + handles in one batched round trip and builds the §7.2
envelope itself. `projectEvent` stays pure over that normalized shape. Query-time reads
still touch only `_source` (the N4 rule); the join happens once, at index time. Display
names: `users` has no display-name column — a user's `displayName` is their handle (or a
shortened id); merchants use `merchants.display_name` (SELECT granted in 0015).
Open Q3's answer: names are captured as-of index time; history keeps the old name.

**D3 — consumed events re-pinned to shipped names.**

| Spec §7.1 said | Shipped reality (what 09 consumes) |
|---|---|
| `transfer.completed` | same — two docs, notify both parties |
| `transfer.failed` | does not exist (a failed transfer commits nothing) — dropped |
| `hold.placed/settled/released` | **not indexed** in v1: 07's auth holds become visible at capture; 05's in-flight money is visible via its own `.pending` events |
| `topup.* / withdrawal.*` | `topup.pending/settled/failed/returned`, `cashout.pending/settled/failed/returned` (05's real names); `.pending` indexes the pending row, `.settled/.failed/.returned` flip status, notify on settle/fail/return |
| `payment.completed` | `merchant.payment.captured` — payer doc + merchant doc, fee leg dropped |
| `payment.refunded` | `merchant.refund.created` |
| `merchant_payout.completed` | `merchant.payout.paid` (merchant-side doc + notification) |
| `request.accepted` indexed | **not indexed** — acceptance runs `executeP2PTransferInTx`, whose `transfer.completed` already documents the transaction. `request.*` are notify-only |
| `dispute.* / reversal.posted / account.frozen` | 10 is unbuilt; `risk.account_frozen` (06) notifies today; dispute/reversal kinds + routing ship now and light up when 10 lands |

**D4 — two additive payload amendments** (the notifier is ledger-blind by role, so its
subjects must ride the event): 05's `.failed` saga event gains `txnId` (the doc to flip);
07's `merchant.payment.captured` gains `merchantOwnerUserId` and `merchant.refund.created`
gains `payerUserId`. Emitting suites re-pinned.

**D5 — no OpenSearch client dependency.** The REST API is JSON over HTTP; a ~40-line
fetch-based client (with the §8.1 circuit breaker) covers index/bulk/search. v1 topology
from config: 1 shard, 0 replicas, single node. `@aws-sdk/s3-request-presigner` IS added —
presigned GET is signing crypto that must not be hand-rolled; it completes the installed
SDK family.

**D6 — merchant-side documents** index under `wallet_id = merchant payout account`,
`user_id = mer_*`. Open Q2's v1 answer: no merchant history route exists;
`GET /v1/wallets/me/transactions` resolves the principal's own user wallet only. The index
shape supports a future 07-owned endpoint calling `searchHistory`.

**D7 — roles are NOLOGIN (0003's shipped shape).** The §9.8 proofs run as
`has_table_privilege(...)` for the whole matrix plus an actual `SET ROLE notifier_rw` +
`INSERT INTO ledger_entries` → `42501`. Per-service LOGIN credentials are deploy-time
config; the grant matrix is what the repo can prove, and 13 re-runs it.

**D8 — bounded perf proofs.** N4 is a seeded-index smoke (assert p50/p99 over ~200
requests), §9.3's lag contract runs ~30 transfers through the REAL pipeline (outbox →
EventBridge → SQS → indexer → refresh) asserting < 5 s each. Executable contracts, not load
rigs.

**D9 — services.** Three real processes as specced (`read-api`, `read-indexer`,
`notifier`) — the role separation is the §9.8 claim, and OpenSearch deps must stay out of
the money edge (§8.1 blast radius). Routes do NOT mount in `services/api`.

**D10 — §6.1's lag gauge** is `readside:lag:p99` in Redis exactly as specced; the §6.1
canary is folded into the §9.3 lag test rather than a standing job (v1; upgrade trigger:
production deploy).

## 2. Stages

- **A** — migration 0015 (three 09 tables + grants: ledger SELECTs to `read_side_ro`,
  merchants SELECT, notifications tables to both roles, explicit REVOKE from
  `notifier_rw`); `stm`/`rix` prefixes (registry re-pin #5); `@app/history` pure core
  (mapping/settings literals, `monthlyIndexName`, cursor codec, `projectEvent` over the
  normalized envelope); `@app/notifications` pure core (`recipientsFor`, `routeNotification`
  table, `nextDeliveryTime` with IANA zones and midnight wrap, kind templates);
  §9.2 + routing/quiet-hours unit batteries.
- **B** — OS fetch client + breaker + `ensureMonthlyIndices`; `indexBatch` (NDJSON bulk,
  external versioning); ledger enrichment; indexer loop + queue/rule bootstrap; D4 payload
  amendments; `searchHistory` (+page-1 cache, lag gauge, degraded/stale meta) +
  `getTransaction` + history routes; §9.1/§9.4/§9.5 + lag-contract + N4 smoke suites.
- **C** — notifier (`handleEvent`, sweeper, `LogNotificationProvider`, prefs + inbox
  routes); statements (request/worker/CSV/S3/presign/list + `statement.ready|failed`);
  reindex (backfill job over the shared `projectEvent`, alias swap, runbook); three
  services; §9.6/§9.7/§9.8/§9.9 suites; DoD audit.
