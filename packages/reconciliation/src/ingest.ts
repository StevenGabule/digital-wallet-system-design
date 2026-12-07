import { createHash } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getConfig, s3 } from '@app/config';
import { AppError, newId, type Money } from '@app/core';
import { withTransaction, type Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { applyIssuingRecords, ISSUER_REPORT_SIGNATURE_META, verifyIssuerReport } from './issuing.ts';
import { matchRecords } from './match.ts';
import { PARSERS } from './parsers.ts';
import { deriveReconRef, recordSha256 } from './refs.ts';
import { closeIfFamilyClosed, refStillPending } from './expectations.ts';
import {
  FUNDING_CLEARING, PAYOUT_CLEARING, postSuspense, settleExpectation, type ExpectationRow,
} from './settle.ts';
import {
  FileTruncated, FileUnauthenticated, FileUnparsable, RunInProgress,
  type IngestResult, type MatchInputRecord, type NormalizedRecord, type OpenExpectation,
  type Rail,
} from './types.ts';

/** A run older than this with no finish is a crash, not a colleague (§6.4 resume). */
const ABANDONED_AFTER_MS = 5 * 60_000;

const serializable = { isolation: 'serializable' as const };

interface FileRow {
  id: string;
  state: string;
  business_date: string;
}

interface RecordRow {
  id: string;
  record_sha256: string;
  rail_reference: string | null;
  batch_reference: string | null;
  direction: 'inbound' | 'outbound';
  gross_amount_cents: string;
  net_amount_cents: string;
  record_type: NormalizedRecord['recordType'];
  counterparty_ref: string | null;
  effective_date: string;
  match_state: string;
  raw: Record<string, string | number>;
}

/** Test seam for §9's crash-resume: throws after N applied units kill the run mid-file. */
export interface IngestFaults {
  afterApplyUnit?: ((unitsApplied: number) => void) | undefined;
}

export async function ingestSettlementFile(
  args: {
    rail: Rail;
    s3Bucket: string;
    s3Key: string;
    trigger: 'schedule' | 'manual' | 'resume';
    actorId?: string | undefined;
  },
  faults: IngestFaults = {},
): Promise<IngestResult> {
  // §6.4 layer 1 — hash the bytes before anything else.
  const object = await s3().send(new GetObjectCommand({ Bucket: args.s3Bucket, Key: args.s3Key }));
  const bytes = Buffer.from(await object.Body!.transformToByteArray());
  const contentSha = createHash('sha256').update(bytes).digest('hex');

  // Parse OUTSIDE any transaction: pure CPU, and a reject still needs a file row.
  let parsed: ReturnType<typeof PARSERS.bank_ach.parse> | undefined;
  let parseError: AppError | undefined;
  // Split 15 plan V5: the issuer report is not listed by a trusted registry, so its bytes must
  // carry the network's signature. An unsigned or tampered report is rejected unparsed; the same
  // bytes, delivered again with a valid signature, ingest normally.
  if (args.rail === 'card_issuing'
    && !verifyIssuerReport(bytes, object.Metadata?.[ISSUER_REPORT_SIGNATURE_META])) {
    parseError = new FileUnauthenticated(`issuer report ${args.s3Key} has no valid signature`);
  } else {
    try {
      parsed = PARSERS[args.rail].parse(bytes);
    } catch (e) {
      if (e instanceof FileUnparsable || e instanceof FileTruncated) parseError = e;
      else throw e;
    }
  }

  // Register file + claim the run. One small transaction; the active_uq partial index
  // arbitrates concurrent triggers.
  const businessDate = parsed?.businessDate !== undefined && parsed.businessDate !== ''
    ? parsed.businessDate
    : new Date().toISOString().slice(0, 10);
  let claim: { file: FileRow; runId: string; attemptNo: number; resume: boolean } | undefined;
  let noOp: IngestResult | undefined;
  try {
    await withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO recon_files (id, rail, business_date, s3_key, content_sha256, byte_size,
                                  declared_count, declared_total_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (content_sha256) DO NOTHING`,
        [
          newId('rcf'), args.rail, businessDate, args.s3Key, contentSha, bytes.length,
          parsed?.declaredCount ?? null, parsed?.declaredTotalCents ?? null,
        ],
      );
      const { rows: files } = await tx.query<FileRow>(
        `SELECT id, state, business_date::text AS business_date
           FROM recon_files WHERE content_sha256 = $1`,
        [contentSha],
      );
      const file = files[0] as FileRow;
      const { rows: prior } = await tx.query<{ n: string }>(
        `SELECT COALESCE(MAX(attempt_no), 0)::text AS n FROM recon_file_runs WHERE file_id = $1`,
        [file.id],
      );
      const attemptNo = Number(prior[0]?.n ?? '0') + 1;

      if (file.state === 'completed') {
        // Same bytes, forever: a new attempt records the redelivery and returns the
        // prior effect. This is THE headline contract (§6.4 layer 1).
        const runId = newId('rcr');
        const { rows: last } = await tx.query<{
          records_parsed: number; records_matched: number; breaks_opened: number;
        }>(
          `SELECT records_parsed, records_matched, breaks_opened FROM recon_file_runs
            WHERE file_id = $1 AND outcome = 'completed'
            ORDER BY attempt_no DESC LIMIT 1`,
          [file.id],
        );
        await tx.query(
          `INSERT INTO recon_file_runs (id, file_id, attempt_no, trigger, actor_id, finished_at,
                                        outcome, records_parsed, records_matched, breaks_opened, postings_made)
           VALUES ($1, $2, $3, $4, $5, now(), 'no_op', $6, $7, $8, 0)`,
          [runId, file.id, attemptNo, args.trigger, args.actorId ?? null,
           last[0]?.records_parsed ?? 0, last[0]?.records_matched ?? 0, last[0]?.breaks_opened ?? 0],
        );
        noOp = {
          fileId: file.id, runId, outcome: 'no_op',
          recordsParsed: last[0]?.records_parsed ?? 0,
          recordsMatched: last[0]?.records_matched ?? 0,
          breaksOpened: last[0]?.breaks_opened ?? 0,
          postingsMade: 0,
        };
        await emitRunCompleted(tx, file.id, args.rail, file.business_date, attemptNo, noOp);
        return;
      }

      // Crash-resume (§6.4): a stale unfinished run is marked failed, then this attempt
      // proceeds as 'resume'. A FRESH unfinished run is a live colleague — 409.
      const { rowCount: abandoned } = await tx.query(
        `UPDATE recon_file_runs
            SET finished_at = now(), outcome = 'failed', error_detail = 'abandoned (crash-resume)'
          WHERE file_id = $1 AND finished_at IS NULL AND started_at < now() - $2::interval`,
        [file.id, `${ABANDONED_AFTER_MS} milliseconds`],
      );
      const runId = newId('rcr');
      await tx.query(
        `INSERT INTO recon_file_runs (id, file_id, attempt_no, trigger, actor_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [runId, file.id, attemptNo,
         (abandoned ?? 0) > 0 || attemptNo > 1 ? 'resume' : args.trigger,
         args.actorId ?? null],
      );
      await tx.query(`UPDATE recon_files SET state = 'parsing' WHERE id = $1`, [file.id]);
      claim = { file, runId, attemptNo, resume: attemptNo > 1 };
    }, serializable);
  } catch (e) {
    // withTransaction wraps raw pg errors (TxRolledBack, cause = the pg error); the
    // unique violation from recon_file_runs_active_uq is the concurrency contract.
    const codes = [
      (e as { code?: string }).code,
      (e as { cause?: { code?: string } }).cause?.code,
    ];
    if (codes.includes('23505')) throw new RunInProgress(contentSha.slice(0, 12));
    throw e;
  }
  if (noOp !== undefined) return noOp;
  const { file, runId, attemptNo } = claim as NonNullable<typeof claim>;

  // Rejected files write nothing and say so loudly (§9 file handling).
  if (parseError !== undefined || parsed === undefined) {
    const reason = parseError?.code ?? 'settlement_file_unparsable';
    const result: IngestResult = {
      fileId: file.id, runId, outcome: 'failed',
      recordsParsed: 0, recordsMatched: 0, breaksOpened: 0, postingsMade: 0,
    };
    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE recon_files SET state = 'rejected', reject_reason = $2 WHERE id = $1`,
        [file.id, reason],
      );
      await tx.query(
        `UPDATE recon_file_runs SET finished_at = now(), outcome = 'failed', error_detail = $2
          WHERE id = $1`,
        [runId, parseError?.message ?? 'unparsable'],
      );
      await enqueueEvent(tx, {
        type: 'recon.file.rejected',
        aggregateId: file.id,
        payload: { fileId: file.id, rail: args.rail, s3Key: args.s3Key, reason },
      });
      await emitRunCompleted(tx, file.id, args.rail, file.business_date, attemptNo, result);
    }, serializable);
    return result;
  }

  // §6.4 layer 2 — normalized-content dedupe, global per rail. Every parsed record maps
  // to exactly one row id, new or pre-existing.
  const withShas = parsed.records.map((r) => ({ r, sha: recordSha256(r) }));
  await withTransaction(async (tx) => {
    for (const { r, sha } of withShas) {
      await tx.query(
        `INSERT INTO recon_records
           (id, rail, first_file_id, record_sha256, seq_in_file, rail_reference, batch_reference,
            direction, gross_amount_cents, fee_cents, net_amount_cents, currency, effective_date,
            record_type, return_code, counterparty_ref, raw)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'USD', $12, $13, $14, $15, $16)
         ON CONFLICT (rail, record_sha256) DO NOTHING`,
        [
          newId('rrd'), args.rail, file.id, sha, r.seqInFile, r.railReference ?? null,
          r.batchReference ?? null, r.direction, r.grossAmountCents, r.feeCents,
          r.netAmountCents, r.effectiveDate, r.recordType, r.returnCode ?? null,
          r.counterpartyRef ?? null, JSON.stringify(r.raw),
        ],
      );
    }
    await tx.query(
      `UPDATE recon_files
          SET state = 'matching', record_count = $2, business_date = $3,
              declared_count = $4, declared_total_cents = $5
        WHERE id = $1`,
      [file.id, parsed.records.length, businessDate,
       parsed.declaredCount ?? null, parsed.declaredTotalCents ?? null],
    );
  }, serializable);

  // Load both sides and decide. Rows already matched/broken/superseded by an earlier
  // file or attempt stay out of the matcher — their effect already exists.
  const shas = [...new Set(withShas.map((x) => x.sha))];
  const { rows: rowsBySha } = await withTransaction(
    (tx) => tx.query<RecordRow>(
      `SELECT id, record_sha256, rail_reference, batch_reference, direction,
              gross_amount_cents::text AS gross_amount_cents, net_amount_cents::text AS net_amount_cents,
              record_type, counterparty_ref, effective_date::text AS effective_date, match_state, raw
         FROM recon_records WHERE rail = $1 AND record_sha256 = ANY($2)`,
      [args.rail, shas],
    ),
    serializable,
  );
  const bySha = new Map(rowsBySha.map((row) => [row.record_sha256.trim(), row]));
  const inputs: MatchInputRecord[] = [];
  for (const { sha } of withShas) {
    const row = bySha.get(sha);
    if (row === undefined || row.match_state !== 'unmatched') continue;
    inputs.push({
      id: row.id,
      recordSha256: sha,
      railReference: row.rail_reference,
      batchReference: row.batch_reference,
      direction: row.direction,
      grossAmountCents: Number(row.gross_amount_cents) as Money,
      netAmountCents: Number(row.net_amount_cents) as Money,
      recordType: row.record_type,
      counterpartyRef: row.counterparty_ref,
      effectiveDate: row.effective_date,
    });
  }
  // Split 15 (plan D2): the card_issuing rail has no expectations. Its lines settle 14's posted
  // card movements in applyIssuingRecords below, so the expectation matcher never sees them.
  const issuing = args.rail === 'card_issuing';
  const { rows: expRows } = issuing ? { rows: [] } : await withTransaction(
    (tx) => tx.query<ExpectationRow & {
      rail_reference: string | null; batch_reference: string | null;
      counterparty_ref: string | null; initiated_at: Date; expected_by: Date;
    }>(
      `SELECT id, ref_id, clearing_account_id, rail, rail_reference, batch_reference, direction,
              amount_cents::text AS amount_cents, counterparty_ref, initiated_at, expected_by
         FROM settlement_expectations WHERE rail = $1 AND state = 'open'`,
      [args.rail],
    ),
    serializable,
  );
  const expById = new Map(expRows.map((e) => [e.id, e]));
  const openExpectations: OpenExpectation[] = expRows.map((e) => ({
    id: e.id,
    refId: e.ref_id,
    railReference: e.rail_reference,
    batchReference: e.batch_reference,
    direction: e.direction,
    amountCents: Number(e.amount_cents) as Money,
    counterpartyRef: e.counterparty_ref,
    initiatedAt: e.initiated_at,
    expectedBy: e.expected_by,
  }));
  const recById = new Map(rowsBySha.map((r) => [r.id, r]));
  const cfg = getConfig().recon;
  const outcome = issuing ? { matched: [], breaks: [] } : matchRecords(inputs, openExpectations, {
    compositeWindowDays: cfg.compositeWindowDays,
    asOf: new Date(),
  });

  // Apply, one unit per transaction (§6.5: batch matches settle per-expectation, and a
  // 400-account FOR UPDATE at 02:15 is a lock-duration problem with no upside).
  let recordsMatched = 0;
  let breaksOpened = 0;
  let units = 0;
  const tick = (): void => {
    units += 1;
    faults.afterApplyUnit?.(units);
  };
  // §6.4: postings_made is incremented IN the posting's own transaction, so a crashed
  // attempt keeps the count it earned and Σ across attempts equals distinct postings. It is
  // ONLY counted there: a JS counter bumped inside a withTransaction closure counts again on
  // every serialization retry (split 15 plan V1), so the result reads the run row back.
  // recordsMatched and breaksOpened below are added after their unit commits, for the same reason.
  const countPosting = async (tx: Tx): Promise<void> => {
    await tx.query(
      `UPDATE recon_file_runs SET postings_made = postings_made + 1 WHERE id = $1`,
      [runId],
    );
  };

  if (issuing) {
    // Still-unmatched lines, once each, in file order — a resumed attempt starts at the first
    // line an earlier one did not finish.
    const lines: RecordRow[] = [];
    const seen = new Set<string>();
    for (const i of inputs) {
      if (seen.has(i.id)) continue;
      seen.add(i.id);
      lines.push(recById.get(i.id) as RecordRow);
    }
    const applied = await applyIssuingRecords({
      fileId: file.id, runId, businessDate, records: lines, countPosting, tick,
    });
    recordsMatched += applied.recordsMatched;
    breaksOpened += applied.breaksOpened;
  }

  for (const m of outcome.matched) {
    const feeRecords = m.recordIds.map((id) => recById.get(id) as RecordRow);
    for (const expectationId of m.expectationIds) {
      const exp = expById.get(expectationId) as ExpectationRow;
      await withTransaction(async (tx) => {
        if (await settleExpectation(tx, exp, { fileId: file.id, recordIds: m.recordIds, pass: m.pass })) {
          await countPosting(tx);
        }
      }, serializable);
      tick();
    }
    recordsMatched += await withTransaction(async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE recon_records SET match_state = 'matched', matched_pass = $2
          WHERE id = ANY($1) AND match_state = 'unmatched'`,
        [m.recordIds, m.pass],
      );
      if (m.pass === 'P2') {
        // The fee the network kept is real money with no expectation of its own (§6.3).
        const gross = feeRecords.reduce((a, r) => a + Number(r.gross_amount_cents), 0);
        const net = feeRecords.reduce((a, r) => a + Number(r.net_amount_cents), 0);
        const exp = expById.get(m.expectationIds[0] as string) as ExpectationRow;
        const first = feeRecords[0] as RecordRow;
        const posted = await postSuspense(tx, {
          guardRef: deriveReconRef('suspense', `${first.record_sha256.trim()}:fee`),
          amountCents: (gross - net) as Money,
          cashDirection: 'outbound',
          clearingAccountId: exp.clearing_account_id,
          fileId: file.id,
          recordId: first.id,
          expectationId: exp.id,
        });
        if (posted) await countPosting(tx);
      }
      return rowCount ?? 0;
    }, serializable);
    tick();
  }

  const runBusinessDate = businessDate;
  for (const b of outcome.breaks) {
    const opened = await withTransaction(async (tx): Promise<boolean> => {
      const rec = b.recordId !== undefined ? recById.get(b.recordId) : undefined;

      if (b.classification === 'unmatched_in_ledger' && b.expectationId !== undefined) {
        // The webhook path may have settled or released this family already — that is
        // an EXPLAINED expectation, not a break.
        const exp = expById.get(b.expectationId) as ExpectationRow;
        if (await closeIfFamilyClosed(tx, { id: exp.id, refId: exp.ref_id })) return false;
      }

      if (b.classification === 'unmatched_in_file' && rec !== undefined
          && (rec.record_type === 'return' || rec.record_type === 'chargeback')) {
        // §6.3 auto-resolution: the webhook normally beats the file. A return 05 already
        // compensated (or a chargeback 10 already reversed) closes silently — no break,
        // no posting, no noise.
        if (await railEventAlreadyHandled(tx, args.rail, rec)) {
          await tx.query(
            `UPDATE recon_records SET match_state = 'superseded' WHERE id = $1 AND match_state = 'unmatched'`,
            [rec.id],
          );
          return false;
        }
      }

      const severity =
        b.amountCents >= cfg.highSeverityCents
        || (rec !== undefined && (rec.record_type === 'return' || rec.record_type === 'chargeback'))
          ? 'high' : 'normal';

      const breakId = newId('brk');
      const { rows: inserted } = await tx.query<{ id: string }>(
        `INSERT INTO recon_breaks (id, classification, rail, business_date, detected_by_run_id,
                                   record_id, expectation_id, amount_cents, delta_cents, severity)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [breakId, b.classification, args.rail, runBusinessDate, runId,
         b.recordId ?? null, b.expectationId ?? null, b.amountCents, b.deltaCents ?? null, severity],
      );
      if (inserted[0] === undefined) return false; // an earlier attempt already opened it

      let suspenseRefId: string | null = null;
      if (b.classification === 'unmatched_in_file' && rec !== undefined) {
        // Money moved that we have no entry for. For a return/chargeback the CASH moved
        // opposite to the original attempt.
        const cashDirection = rec.record_type === 'settlement'
          ? rec.direction
          : rec.direction === 'inbound' ? 'outbound' : 'inbound';
        suspenseRefId = deriveReconRef('suspense', `${rec.record_sha256.trim()}:unmatched`);
        const posted = await postSuspense(tx, {
          guardRef: suspenseRefId,
          amountCents: Number(rec.gross_amount_cents) as Money,
          cashDirection,
          clearingAccountId: cashDirection === 'inbound' ? FUNDING_CLEARING : PAYOUT_CLEARING,
          fileId: file.id,
          recordId: rec.id,
          breakId: inserted[0].id,
        });
        if (posted) await countPosting(tx);
      }
      if (b.classification === 'amount_mismatch' && b.expectationId !== undefined && rec !== undefined) {
        // §6.3: settle the known part, park the delta. (A batch-shaped mismatch has no
        // single expectation to settle — it stays queue-only for a human.)
        const exp = expById.get(b.expectationId) as ExpectationRow;
        if (await settleExpectation(tx, exp, { fileId: file.id, recordIds: [rec.id], pass: 'P3' })) {
          await countPosting(tx);
        }
        const delta = b.deltaCents ?? (0 as Money);
        suspenseRefId = deriveReconRef('suspense', `${rec.record_sha256.trim()}:delta`);
        const posted = await postSuspense(tx, {
          guardRef: suspenseRefId,
          amountCents: Math.abs(delta) as Money,
          cashDirection: delta > 0 ? 'inbound' : 'outbound',
          clearingAccountId: exp.clearing_account_id,
          fileId: file.id,
          recordId: rec.id,
          expectationId: exp.id,
          breakId: inserted[0].id,
        });
        if (posted) await countPosting(tx);
      }
      if (rec !== undefined && b.classification !== 'duplicate_in_file') {
        await tx.query(
          `UPDATE recon_records SET match_state = 'broken' WHERE id = $1 AND match_state = 'unmatched'`,
          [rec.id],
        );
      }
      if (suspenseRefId !== null) {
        await tx.query(`UPDATE recon_breaks SET suspense_ref_id = $2 WHERE id = $1`,
          [inserted[0].id, suspenseRefId]);
      }
      await enqueueEvent(tx, {
        type: 'recon.break.opened',
        aggregateId: inserted[0].id,
        payload: {
          breakId: inserted[0].id, classification: b.classification, rail: args.rail,
          businessDate: runBusinessDate, amountCents: b.amountCents,
          deltaCents: b.deltaCents ?? null, severity, suspenseRefId,
        },
      });
      return true;
    }, serializable);
    if (opened) breaksOpened += 1;
    tick();
  }

  const result: IngestResult = {
    fileId: file.id, runId, outcome: 'completed',
    recordsParsed: parsed.records.length, recordsMatched, breaksOpened, postingsMade: 0,
  };
  await withTransaction(async (tx) => {
    await tx.query(
      `UPDATE recon_files SET state = 'completed', completed_at = now() WHERE id = $1`,
      [file.id],
    );
    // postings_made is NOT written here — it was incremented in each posting's own
    // transaction, so a crash cannot lose what this attempt already posted.
    const { rows: made } = await tx.query<{ postings_made: number }>(
      `UPDATE recon_file_runs
          SET finished_at = now(), outcome = 'completed', records_parsed = $2,
              records_matched = $3, breaks_opened = $4
        WHERE id = $1
        RETURNING postings_made`,
      [runId, result.recordsParsed, recordsMatched, breaksOpened],
    );
    result.postingsMade = made[0]?.postings_made ?? 0;
    await emitRunCompleted(tx, file.id, args.rail, runBusinessDate, attemptNo, result);
  }, serializable);
  return result;
}

async function emitRunCompleted(
  tx: Tx, fileId: string, rail: Rail, businessDate: string, attemptNo: number, r: IngestResult,
): Promise<void> {
  await enqueueEvent(tx, {
    type: 'recon.run.completed',
    aggregateId: fileId,
    payload: {
      fileId, runId: r.runId, rail, businessDate, attemptNo, outcome: r.outcome,
      recordsParsed: r.recordsParsed, recordsMatched: r.recordsMatched,
      breaksOpened: r.breaksOpened, postingsMade: r.postingsMade,
    },
  });
}

/**
 * Did 05 (returns) or 10-over-05 (chargebacks) already process this record's event?
 * Resolution chain: file reference → rail_operations row → saga by rail_reference.
 * Handled means the saga reached 'returned'/'failed', or a reversal group already
 * references its ledger ref.
 */
async function railEventAlreadyHandled(tx: Tx, rail: Rail, rec: RecordRow): Promise<boolean> {
  if (rec.rail_reference === null) return false;
  const refColumn = rail === 'bank_ach' ? 'trace_number' : 'network_reference_id';
  const { rows } = await tx.query<{ saga_status: string | null; ref_id: string | null }>(
    `SELECT s.status AS saga_status, s.ref_id
       FROM rail_operations o
       LEFT JOIN money_sagas s ON s.rail_reference = o.id
      WHERE o.${refColumn} = $1
      ORDER BY o.created_at DESC LIMIT 1`,
    [rec.rail_reference],
  );
  const hit = rows[0];
  if (hit === undefined) return false;
  if (hit.saga_status === 'returned' || hit.saga_status === 'failed') return true;
  if (hit.ref_id === null) return false;
  const { rows: reversed } = await tx.query<{ yes: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ledger_entries WHERE reverses_ref_id = $1) AS yes`,
    [hit.ref_id],
  );
  if (reversed[0]?.yes === true) return true;
  // Released pre-settlement: the family nets to zero pending — nothing left to claw.
  return !(await refStillPending(tx, hit.ref_id));
}
