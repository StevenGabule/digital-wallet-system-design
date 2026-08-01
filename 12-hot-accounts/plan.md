# 12 — Implementation plan (reconciled against shipped 01–11)

## 1. Deltas / decisions

**D1 — migration numbering.** The spec reserves `12xx`; the shipped repo numbers migrations
sequentially (`0001`–`0017`). Convention wins: `0018_hot_accounts.sql`.

**D2 — Q1 (Redis factory) is already settled.** 01 shipped `redis()` in `@app/config` and 06
uses it. 12 owns only the `wal:bal:*` keys and their invalidation, exactly the spec's proposal.

**D3 — Q3 (`'hw'` prefix).** Added to 01's `ID_PREFIXES`. One token, batched with nothing —
nothing else needed one.

**D4 — queue isolation.** `wallet-hot-writes.fifo` carries `readSide.queueSuffix` like every
queue since 06, so parallel test workers stay isolated (`''` in production). Names become
`wallet-hot-writes<suffix>.fifo` — the `.fifo` suffix must stay terminal, so the worker suffix
is infixed. Created by `ensureHotWriteQueues()` in the package (09/10's pattern), called from
`infra/bootstrap.ts`.

**D5 — the transfer call site and 03's screening evidence.** `executeTransfer` persists
sanctions-screening evidence inside the posting transaction ("evidence and entries share a
fate", 03 §6.5). A queued posting commits in another process, so the evidence cannot join that
transaction without shipping a closure — exactly what §4 forbids. Resolution: on the routed
path the evidence commits **at accept time**, in its own transaction, before `postRouted`.
The failure direction is safe — evidence of a screening that ran, for a posting that later
failed, is over-recording, never under-recording; the direct path is unchanged. 13's
generalised completeness check ("every posted ref has evidence") still holds: the evidence
exists before the ledger rows ever can.

**D6 — the capture call site and 07's intent row.** A queued capture must flip
`payment_intents` inside the posting transaction, and the intent update is not expressible in
§4's `RoutedPosting`. Resolution: the stored posting envelope already carries `kind`
(§6.5 requires `kind = 'drain_marker'`); `RoutedPosting` gains an optional `kind`, and the
consumer accepts **finalizers registered at its composition root** — `(tx, posting, outcome)`
keyed on `kind`, fed only by the stored posting data (the declared event payload names the
intent). `@app/hot-accounts` imports nothing from 07; `services/hot-accounts` wires 07's
`finalizeQueuedCapture` in, the same composition-root move 13 mandates for instrumentation.
Only the single-shot (holdless) `POST /v1/payments` path routes; a hold-carrying capture does
in-tx hold release and is **ineligible** (§4's stated limit) — the viral-merchant shape is the
single-shot one.

**D7 — declared event `occurredAt` is accept time.** The consumer emits declared events
verbatim (§7); a payload computed at accept cannot know the consumer's commit clock. Accept
time is also the order the demotion test pins (`created_at` order matches accept order), so it
is the honest value. `hot_write.posted` carries `queueLatencyMs` for the delta.

**D8 — `GET /v1/wallets/me` swap.** `ledgerRoutes` reads `getBalance` directly; the swap point
the spec names (composition root) needs a seam, so `ledgerRoutes` gains an optional
`balanceReader` dep defaulting to today's behaviour. Not a `@app/ledger` write-path signature
change; the routes factory is 02's declared injection surface (riskGate arrived the same way).
`services/ledger` (which serves that route in this repo, not `services/api`) injects
`getBalanceCached`.

**D9 — routing flip inside `postRouted`.** The call sites check `routeFor` first (they have
path-specific accept work, D5/D6); `postRouted` re-reads the snapshot. If it flipped cold in
between, the generic direct path posts legs + header + declared events in one serializable
transaction and returns `'posted'` — correct, minus call-site extras that already committed
safely (evidence) or are recorded by the finalizer contract (capture finalizers run on the
direct path too, same tx).

**D10 — contention counters.** The wired call sites INCR `hot:contention:<acc>:<epochMinute>`
for every participating account when the posting transaction took `attempt > 1` or exhausted
retries — after the transaction, fire-and-forget, exactly §6.5.

**D11 — consumer topology.** `services/hot-accounts`: long-poll consumer loop, the 30 s
designation evaluator, the 5 s enqueue-recovery sweeper and the daily retention sweep, one
process, every tick under `runWithContext` (the obligation 02's docstring hands us).
`consumeHotWritesOnce()` is exported for tests, 10's `consumeChargebacksOnce` shape.

**D12 — `HotQueueUnavailableError` maps 503**; every other new error follows 01's AppError
codes. `hot_write_not_found` is 404 and covers the third-party probe (02 §5.2's oracle rule).

## 2. Build order

Stage A: `0018_hot_accounts.sql` + `hw` prefix + `hot` config section + package skeleton
(errors, bootstrap, designation, snapshot/routing) + schema/unit tests.
Stage B: accept/enqueue (`postRouted`), consumer + drain marker, balance cache (fence Lua),
evaluator, sweepers, metrics.
Stage C: HTTP routes, call-site wiring (02, 07), `services/hot-accounts`, integration suites,
DoD audit, verify.
