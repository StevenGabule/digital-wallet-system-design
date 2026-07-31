# 09 — Definition-of-Done audit

Audited against `spec.md` §10 with plan.md's deltas (D1–D10) applied.

| # | DoD item | Verdict | Evidence |
|---|---|---|---|
| 1 | F9 history: filtered, free-text, cursor-paginated list + strong single read | **PASS** | `query.int.test.ts` (§9.4 complete: every dimension + all-seven combined, magnitude semantics, stable cursors under writes, 50-doc same-millisecond tiebreak, 400/409 table, no cross-wallet leakage, 403-vs-404 split); `getTransaction` is a PG-only escape hatch (`pipeline.int.test.ts` proves it answers while the index lags). |
| 2 | F9 statements: async CSV from Postgres, notify, presign at download | **PASS** | `statements.int.test.ts`: opening + Σ = closing (self-check), integer cents (no dot in any amount), BOM + RFC 4180, empty month = header-only `ready`, `statement.ready` → notifier → `statement_ready`. Presigned URL minted at download, 15 min, never persisted (no column, no payload — asserted). |
| 3 | F10 notifications: exactly-one per (event,user,channel), prefs, quiet hours, urgent bypass | **PASS** | `notifier.int.test.ts` (§9.6): sequential + **Promise.all concurrent** duplicate delivery send once; both-parties fan-out; suppression stored and redelivery-proof; in_app undisableable; quiet hours defer + sweeper sends once; midnight wrap + NY/Tokyo same-instant proof (unit); urgent fires all channels; 5-attempt cap; data string-only/no-float/no-PAN. |
| 4 | N4: p50 < 50 ms, p99 < 150 ms, nothing added to the balance path | **PASS (bounded per D8)** | N4 smoke: 200 requests over a seeded index, half cached half filtered — asserts both budgets against the live container. Routing, index sort, `track_total_hits: false`, indexer-invalidated page-1 cache all in place. Nothing in 09 imports into 02's balance route (separate services; the money edge has zero OpenSearch deps — D9). |
| 5 | N6: strong balance/single-read, eventual list < 5 s, degraded flips | **PASS** | `pipeline.int.test.ts`: commit → searchable under 5 s through the REAL outbox→EventBridge→SQS→indexer path; the anti-support-ticket test (balance strong + `:txnId` strong while the list lags, then catches up); `degraded` flips on absent gauge (null ⇒ stopped consumer), high gauge, and back. |
| 6 | At-least-once by construction, proven concurrently | **PASS** | Indexer: external versioning — duplicate + **Promise.all** concurrent duplicate + out-of-order stale delivery (`completed` never regresses to `pending`) in `os-index.int.test.ts`; full-pipeline redelivery in `pipeline.int.test.ts`. Notifier: PK claim under Promise.all. Statements: conditional claim under Promise.all (one S3 object, ONE `statement.ready`). |
| 7 | Reindex end to end + runbook | **PASS (v1 scale per §6.7's own note)** | `reindex.int.test.ts`: backfill byte-identical to live (shared `projectEvent`), re-run = conflicts never duplicates, live event beats backfill (version 0 loses), atomic alias swap with reads answering throughout. `runbook-reindex.md` documents the 14 B-scale steps (dual-write, settle, verify) whose code path is the same. |
| 8 | The ledger is unreachable from here | **PASS** | `roles.int.test.ts` (§9.8, all four): `notifier_rw` privilege matrix all-false on 4 tables × 5 privs; `read_side_ro` SELECT-only; an ACTUAL `INSERT INTO ledger_entries` under `SET ROLE notifier_rw` → `42501`; the eslint `no-restricted-imports` fence exists and a source grep proves no `@app/ledger` import in the notifications tier. 13 re-runs this file. |
| 9 | No PAN, no float, no second Money | **PASS** | Amounts integer everywhere: index docs (500-case property sweep), CSV (regex per row), notification `data` (string-only, float-shape rejected). `fmtUsd` is integer arithmetic. |
| 10 | `AWS_ENDPOINT_URL` only; shards/replicas from config | **PASS** | Source grep: no `NODE_ENV`/`isLocal` in any 09 package or service. `OPENSEARCH_SHARDS`/`OPENSEARCH_REPLICAS`/`STATEMENTS_BUCKET`/`READ_SIDE_QUEUE_SUFFIX` in config; the mapping literal carries no shard count. |
| 11 | Every §9 test exists and passes | **PASS w/ recorded shape** | 9.1 ✔ 9.2 ✔ 9.3 ✔ (30-transfer bound per D8; canary folded in per D10) 9.4 ✔ 9.5 ✔ 9.6 ✔ 9.7 ✔ 9.8 ✔ 9.9 ✔ (subset: dual-write covered via the live-beats-backfill construction rather than a standing dual-writer). |

## Open questions resolved (spec §11)

1. **event_seq** — already published in 01's envelope. Resolved the strong way (D1).
2. **Merchant history reads** — indexed under payout wallets, no route in v1 (D6).
3. **Counterparty display** — indexer-side enrichment; names captured as-of index time (D2).
4. **hold.placed pending rows** — not indexed; 05's `.pending` saga events carry the
   pending visibility with a real `txnId` (D3).
5. **Cold-archive statements** — untouched; the windows do not collide in this build.
6. **N6 dual claim** — built to "02 owns strong, 09 owns eventual" as the header proposed.

## Findings fixed during the build

- **Spec's analyzer literal cannot pass its own §9.1 battery**: `q=splitting` must match
  "Split", which possessive-stripping alone cannot do. `porter2` added (verified
  `light_english` leaves 'splitting' untouched).
- **Keyset-cursor microsecond truncation**: round-tripping `created_at` through a JS Date
  re-qualifies the last row forever; the reindex cursor now travels as text.
- **`merchant.payout.paid` was unindexable** (no txn reference) — moved to notify-only;
  the money movement is 05's saga, whose `cashout.*` events carry the `txnId`.

## Deliberate simplifications (ponytail ledger)

- `balance_after_cents` is null in index documents (statements carry running balances from
  the ledger). Upgrade trigger: the list UI needing it server-side.
- Statement CSV is buffered, not streamed — v1 months are KB. Upgrade trigger: one that isn't.
- The §6.1 canary is the lag test, not a standing job; histograms are the metrics
  emitter's; per-service LOGIN credentials are deploy-time config over the NOLOGIN roles (D7).
- User `displayName` = handle (`users` has no display-name column); merchants use
  `merchants.display_name`.
