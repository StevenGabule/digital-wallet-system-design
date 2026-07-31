# Runbook — reindexing `wallet_txn` (09 §6.7)

The mapping will change. This procedure rebuilds every document with the old index serving
throughout. Total downtime: none. What it costs is disk — both versions coexist until step 7.

1. **Create** the `v2` monthly indices: `ensureMonthlyIndices(month, 'v2')` per retention
   month. For a large rebuild set `refresh_interval: -1`, `number_of_replicas: 0` first and
   restore them in step 4 (v1-scale data doesn't need this; 14 B documents do).
2. **Dual-write.** Run the indexer with the additional version (`projectEvent(e, at, 'v2')`
   alongside `v1`) so no event after this moment can be missed by `v2`. This is what makes
   the backfill's cutoff safe.
3. **Backfill**: `backfillReindex('v2')`. Keyset over `(created_at, id)` — the cursor
   travels as microsecond-precision TEXT (a JS Date truncates and loops; see the code
   comment). Interrupted? `backfillReindex('v2', { resumeJobId })` resumes from the
   persisted cursor. Backfilled docs carry external version **0**, so any live event
   (seq ≥ 1) wins and the two writers cannot fight — proven in `reindex.int.test.ts`.
4. **Settle**: restore `refresh_interval: 1s`, replicas, `_forcemerge` old months.
5. **Verify**: per-month `_count` v1 vs v2 (`v2 ≥ v1`); sample `_id`s field-by-field —
   the byte-identity test in §9.9 is the automated form. A mismatch ABORTS (mark the
   `reindex_jobs` row `aborted`).
6. **Swap**: `swapReadAlias('v1', 'v2')` — one atomic `_aliases` call; no request ever
   sees a half-swapped alias (§9.9 proves reads answer through the flip).
7. **Drain and drop**: keep v1 + dual-write for 7 days. Rollback = `swapReadAlias('v2',
   'v1')`, seconds. Then stop dual-writing and `DELETE /wallet_txn-v1-*`.

Storage alarm note: both versions on disk for a week is the deliberate trade of step 7.
