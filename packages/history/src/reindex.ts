/**
 * Split 09 §6.7 — rebuild from Postgres with the old index serving throughout. Backfilled
 * documents ride the SAME projectEvent as live indexing (byte-identity is a §9.9 test) at
 * external version 0, so any live event — every real seq is ≥ 1 — beats the backfill and
 * the two writers cannot fight. Keyset cursor persisted per batch; an interrupted run
 * resumes rather than restarts.
 */
import { newId } from '@app/core';
import { query } from '@app/db';
import { enrichEvents } from './enrich.ts';
import { indexBatch } from './indexer.ts';
import { ensureMonthlyIndices } from './bootstrap.ts';
import { monthlyIndexName, READ_ALIAS } from './mapping.ts';
import { osRequest } from './os-client.ts';
import { projectEvent } from './project.ts';

const BATCH = 200;

export interface BackfillResult {
  readonly jobId: string;
  readonly docsWritten: number;
  readonly versionConflicts: number;
}

export async function backfillReindex(
  targetVersion: string,
  opts: { resumeJobId?: string } = {},
): Promise<BackfillResult> {
  let jobId = opts.resumeJobId;
  // The cursor timestamp travels as TEXT end to end: a JS Date truncates Postgres's
  // microseconds, and a truncated cursor re-qualifies the last row forever.
  let cursor: { createdAt: string; txnId: string } | null = null;
  if (jobId !== undefined) {
    const { rows } = await query<{ cursor_created_at: string | null; cursor_txn_id: string | null }>(
      `SELECT cursor_created_at::text AS cursor_created_at, cursor_txn_id
         FROM reindex_jobs WHERE id = $1 AND status = 'running'`,
      [jobId],
    );
    const row = rows[0];
    if (row === undefined) throw new Error(`reindex job ${jobId} is not resumable`);
    if (row.cursor_created_at !== null && row.cursor_txn_id !== null) {
      cursor = { createdAt: row.cursor_created_at, txnId: row.cursor_txn_id };
    }
  } else {
    jobId = newId('rix');
    await query(`INSERT INTO reindex_jobs (id, target_version) VALUES ($1, $2)`, [jobId, targetVersion]);
  }

  let docsWritten = 0;
  let versionConflicts = 0;
  const ensuredMonths = new Set<string>();
  for (;;) {
    const { rows } = await query<{ id: string; created_at: Date; created_at_text: string }>(
      `SELECT id, created_at, created_at::text AS created_at_text FROM transactions
        WHERE $1::timestamptz IS NULL OR (created_at, id) > ($1::timestamptz, $2)
        ORDER BY created_at, id LIMIT $3`,
      [cursor?.createdAt ?? null, cursor?.txnId ?? null, BATCH],
    );
    if (rows.length === 0) break;

    // Fabricated envelopes keyed by txnId; enrichment resolves everything else, exactly as
    // it would for a live event — the shared-code-path property §9.9 asserts.
    const fake = rows.map((r) => ({
      eventId: `backfill:${r.id}`,
      eventSeq: 0, // every live seq ≥ 1 wins
      type: 'backfill',
      occurredAt: r.created_at.toISOString(),
      payload: { txnId: r.id },
    }));
    const enriched = await enrichEvents(fake);
    const indexedAt = new Date().toISOString();
    const docs = fake.flatMap((f) => {
      const normalized = enriched.get(f.eventId);
      return normalized == null ? [] : [...projectEvent(normalized, indexedAt, targetVersion)];
    });
    for (const d of docs) {
      const month = d.index;
      if (!ensuredMonths.has(month)) {
        await ensureMonthlyIndicesFor(month, targetVersion);
        ensuredMonths.add(month);
      }
    }
    const res = await indexBatch(docs);
    if (res.failed.length > 0) {
      throw new Error(`backfill bulk failures: ${JSON.stringify(res.failed.slice(0, 3))}`);
    }
    docsWritten += res.indexed;
    versionConflicts += res.versionConflicts;

    const last = rows[rows.length - 1] as { id: string; created_at_text: string };
    cursor = { createdAt: last.created_at_text, txnId: last.id };
    await query(
      `UPDATE reindex_jobs SET cursor_created_at = $2::timestamptz, cursor_txn_id = $3,
              docs_written = docs_written + $4, updated_at = now() WHERE id = $1`,
      [jobId, cursor.createdAt, cursor.txnId, res.indexed],
    );
  }

  await query(
    `UPDATE reindex_jobs SET status = 'caught_up', finished_at = now(), updated_at = now() WHERE id = $1`,
    [jobId],
  );
  return { jobId, docsWritten, versionConflicts };
}

async function ensureMonthlyIndicesFor(concreteIndex: string, version: string): Promise<void> {
  // Derive the month from the concrete name and reuse the standard creator (idempotent).
  const m = /-(\d{4})\.(\d{2})$/.exec(concreteIndex);
  if (m === null) throw new Error(`unparseable index name ${concreteIndex}`);
  await ensureMonthlyIndices(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)), version);
}

/** §6.7 step 6 — one atomic alias move. Rollback is the same call reversed. */
export async function swapReadAlias(fromVersion: string, toVersion: string): Promise<void> {
  const res = await osRequest('POST', '/_aliases', {
    actions: [
      { remove: { index: `wallet_txn-${fromVersion}-*`, alias: READ_ALIAS } },
      { add: { index: `wallet_txn-${toVersion}-*`, alias: READ_ALIAS } },
    ],
  });
  if (res.status !== 200) throw new Error(`alias swap failed: ${JSON.stringify(res.json)}`);
  await query(`UPDATE reindex_jobs SET status = 'swapped', updated_at = now() WHERE target_version = $1 AND status = 'caught_up'`, [toVersion]);
}

export { monthlyIndexName };
