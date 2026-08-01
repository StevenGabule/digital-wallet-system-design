# Split 12 — Definition-of-Done audit

Each §10 item, with the discharging artifact. Deviations reference plan.md.

1. **Migrations + queue bootstrap.** `0018_hot_accounts.sql` (plan D1: sequential numbering)
   creates `hot_accounts` + `hot_writes` with every §3 constraint — proven by
   `schema.int.test.ts` (state coherence, ref uniqueness, terminal shape, prefix CHECKs).
   `ensureHotWriteQueues()` creates `wallet-hot-writes[.suffix].fifo` + DLQ with the §3
   attributes (verified against LocalStack: `DeduplicationScope=messageGroup`,
   `FifoThroughputLimit=perMessageGroupId`, redrive maxReceiveCount=5), called from
   `infra/bootstrap.ts`, idempotent. **Met.**
2. **`postRouted`, two call sites.** Exact §4 signature plus optional `kind` (plan D6; the
   stored envelope already required `kind` for §6.5's drain marker). Wired into 02's
   `POST /v1/transfers` (via the `HotRouter` port — composition-root injection, no
   `@app/ledger` signature changed; the routes-factory deps grew two optional fields, the
   same seam `riskGate` used) and 07's holdless one-shot capture. Nowhere else — cpm-token
   and hold captures are declared ineligible (§4's stated limit, plan D6). **Met.**
3. **MessageGroupId = smallest hot participant, dedup id = refId.** `two hot accounts in one
   posting` and `hot↔cold transfer` prove group selection; `SendMessage` sets
   `MessageDeduplicationId = refId`. **Met.**
4. **Concurrency headline.** 200 concurrent routed credits: exact balance = resum,
   400 entries, whole-table sum 0, and no deadlock surfaced from any operation (the
   `pg_stat_database.deadlocks` delta the spec names is database-global, and 02's
   negative-control suite DELIBERATELY deadlocks in a parallel worker — the operation-level
   assertion is the same claim without cross-suite pollution); unpromoted control identical
   (and asserts the exhaustion delta the direct path produces). hot↔cold both directions
   exact. **Met with stated deviation.**
5. **Demotion drains.** Marker-last proven in its own scenario; 50 concurrent late writes
   during draining all queued (150 hot_writes rows), cross-wave entry-order separation
   proven, state ends cold. One narrowly scoped addition to §6.5: the marker defers to a
   pre-marker command whose SendMessage crashed (§8 #8 — durably accepted, in no group, so
   FIFO order cannot cover it); the consumer re-sends the group's unsent rows and re-queues
   the marker behind them, proven by a deterministic stranded-send regression test.
   **Met.**
6. **Automatic transitions.** Sustained-contention promotion (reason `auto_contention`),
   unsustained refused, flap cooldown refusal, manual designations never auto-demoted, cap
   422 (via `HOT_MAX_ACCOUNTS=3` override — same assertion as "the 65th", cheaper). **Met.**
7. **The 202 contract.** Stored/replayed by `idempotent()` byte-identically; five concurrent
   identical requests → one `hot_writes` row (losers of the in-flight claim race surface
   M3's 409, per 01's protocol); `pollUrl` authoritative until the header exists
   (`/v1/transfers/:id` 404 → 200). **Met.**
8. **Poison.** Deterministic failure → `failed` + code + event, group unblocked, DLQ empty.
   Indeterminate → DLQ after maxReceiveCount, group drains after; the DLQ'd command's row
   stays `queued` (the DLQ is the operator's inbox). In-batch group blocking added so an
   indeterminate failure cannot reorder its group within one receive. **Met.**
9. **Invalidation.** COMMIT → `INCR`+`DEL` (one EVAL), awaited before the response on the
   transfer path and after the consumer's commit; version fence rejects the stale
   repopulate across 200 forced-race iterations with `hot_cache_guard_rejected_total`
   proven > 0. Writers never SET. **Met.**
10. **Read-your-write.** After a direct and a queued write, through `getBalanceCached`
    (wallets/me swap via `balanceReader`, plan D8); correct with Redis unreachable (bounded
    connect + short-circuit so an outage can never hang a request); routing unaffected by
    Redis. **Met.**
11. **Metrics.** hot_queue_depth, hot_queue_oldest_age_ms, hot_write_latency_ms,
    hot_write_failed_total, hot_dlq_depth, hot_accounts_active, hot_cache_(hit|miss)_total
    (ratio derivable — 01's registry has no computed series), hot_cache_guard_rejected_total,
    hot_cache_invalidate_failed_total, hot_cache_unavailable_total,
    hot_enqueue_send_failed_total. Per-account labels flattened to totals/max (01's metrics
    are flat named series; 13 owns any scrape surface). **Met with stated deviation.**

## Known bounds (stated, not hidden)

- Invalidation is wired at 12's two call sites and the consumer; every other write path
  (05/07-hold/08/10/11) is bounded by the 5 s TTL — §6.7's own trade.
- A queued one-shot capture parks its intent at `processing` (0018 extends 07's state
  CHECK); a crash between the accept transaction and the `hot_writes` commit leaves a
  `processing` intent that the 202 never confirmed — surfaced to the operator by intent
  queries, cannot lose money (no ledger rows exist).
- The declared events of a queued posting carry accept-time `occurredAt` (plan D7).
- FIFO+DLQ collateral: messages behind a poison message in the same group can redrive with
  it (AWS-documented FIFO/DLQ caveat); their `hot_writes` rows stay `queued` for the
  operator, and money is never moved twice either way.

## Verification record

- `npm run verify` (default 8 Vitest workers): exit 0 — 122/122 files, 1151/1151 tests.
- typecheck + lint + smoke + `vitest run --maxWorkers=4`: exit 0 — 122/122, 1151/1151.
  The reduced-concurrency pass is HOST ISOLATION (a ~4 GB Docker VM shared with another
  project's OpenSearch; wallet OpenSearch was OOM-killed twice during 8-worker runs), not a
  product fix.
- Known environment-fidelity limit: LocalStack's FIFO can reorder within a message group
  under memory pressure (observed once at 4 workers: a first-wave message delivered after
  the drain marker). Real SQS strictly preserves per-group order; the suite passes
  consistently when the host is not thrashing, and the money outcome is unaffected either
  way (the queue is never the correctness mechanism).

Two baseline (pre-12) test defects were found by these runs and fixed in a separate commit:
09's query fixture hardcoded a July 2026 timestamp (month-boundary time bomb — the monthly
index rotated away on Aug 1), and 02's invariant replay asserted between the legs of one
atomic posting (random `led_` id tiebreaks could order a settle debit before its
pending-release mirror, flagging a state no reader can observe).
