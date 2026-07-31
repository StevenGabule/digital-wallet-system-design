/**
 * Split 09 §6.5 — statements. Generated from POSTGRES, never the index: a statement is a
 * financial document; the index is a UI affordance. Async because a heavy month is seconds
 * of work; idempotent on (user, period, format); the presigned URL is minted at DOWNLOAD
 * time and lives 15 minutes — never stored, never in an event payload.
 */
import { createHash } from 'node:crypto';
import {
  BucketAlreadyOwnedByYou,
  CreateBucketCommand,
  GetObjectCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  PutPublicAccessBlockCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getConfig, s3 } from '@app/config';
import { AppError, ConflictError, log, newId } from '@app/core';
import { query, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';

const RETENTION_YEARS = 7;
const PRESIGN_TTL_S = 900;
const MAX_GENERATE_ATTEMPTS = 3;

export interface StatementJob {
  readonly id: string;
  readonly userId: string;
  readonly walletId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly format: 'csv';
  readonly status: 'queued' | 'generating' | 'ready' | 'failed';
  readonly rowCount: number | null;
  readonly byteSize: number | null;
  readonly sha256: string | null;
  readonly errorCode: string | null;
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly expiresAt: string;
}

interface JobRow {
  id: string; user_id: string; wallet_id: string; period_start: string; period_end: string;
  format: 'csv'; status: StatementJob['status']; s3_key: string | null; byte_size: string | null;
  row_count: number | null; sha256: string | null; error_code: string | null;
  requested_at: Date; completed_at: Date | null; expires_at: Date;
}

const dateStr = (v: string | Date): string =>
  typeof v === 'string' ? v : `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;

function mapJob(row: JobRow): StatementJob {
  return {
    id: row.id,
    userId: row.user_id,
    walletId: row.wallet_id,
    periodStart: dateStr(row.period_start),
    periodEnd: dateStr(row.period_end),
    format: row.format,
    status: row.status,
    rowCount: row.row_count,
    byteSize: row.byte_size !== null ? Number(row.byte_size) : null,
    sha256: row.sha256,
    errorCode: row.error_code,
    requestedAt: row.requested_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
    expiresAt: row.expires_at.toISOString(),
  };
}

const badPeriod = (code: string, message: string): AppError =>
  new AppError({ code, httpStatus: 400, message });

/** Validates "YYYY-MM" into a first-of-month date string. */
export function parsePeriod(period: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    throw badPeriod('invalid_period', 'period must be YYYY-MM');
  }
  return `${period}-01`;
}

export async function requestStatement(args: {
  userId: string;
  period: string;
  format: 'csv';
}): Promise<{ job: StatementJob; created: boolean }> {
  const periodStart = parsePeriod(args.period);
  const monthStartUtc = Date.parse(`${periodStart}T00:00:00Z`);
  const currentMonth = new Date();
  const currentMonthStart = Date.UTC(currentMonth.getUTCFullYear(), currentMonth.getUTCMonth(), 1);
  if (monthStartUtc > currentMonthStart) {
    throw badPeriod('period_in_future', 'that month has not happened yet');
  }
  if (args.format !== 'csv') {
    throw badPeriod('unsupported_format', 'only csv is supported');
  }
  const { rows: wallets } = await query<{ id: string; created_at: Date }>(
    `SELECT id, created_at FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
    [args.userId],
  );
  const wallet = wallets[0];
  if (wallet === undefined) {
    throw new AppError({ code: 'wallet_not_found', httpStatus: 404, message: 'no wallet for this user' });
  }
  const periodEndUtc = Date.UTC(
    Number(periodStart.slice(0, 4)),
    Number(periodStart.slice(5, 7)), // next month, 1-based rolls over
    1,
  );
  if (periodEndUtc <= wallet.created_at.getTime() - 86_400_000 * 31) {
    // The period ended well before the wallet existed (§5.2's 409).
    throw new ConflictError('period_before_account_open', 'the wallet did not exist in that period');
  }

  const id = newId('stm');
  const { rows } = await query<JobRow>(
    `INSERT INTO statement_jobs (id, user_id, wallet_id, period_start, period_end, format, expires_at)
     VALUES ($1, $2, $3, $4::date, ($4::date + INTERVAL '1 month')::date, 'csv',
             now() + make_interval(years => $5))
     ON CONFLICT (user_id, period_start, format) DO NOTHING
     RETURNING *`,
    [id, args.userId, wallet.id, periodStart, RETENTION_YEARS],
  );
  if (rows[0] !== undefined) {
    await withTransaction((tx) =>
      enqueueEvent(tx, {
        type: 'statement.requested',
        aggregateId: rows[0]?.id ?? id,
        payload: { statementId: rows[0]?.id, userId: args.userId, period: args.period },
      }),
    );
    return { job: mapJob(rows[0]), created: true };
  }
  const { rows: existing } = await query<JobRow>(
    `SELECT * FROM statement_jobs WHERE user_id = $1 AND period_start = $2::date AND format = 'csv'`,
    [args.userId, periodStart],
  );
  return { job: mapJob(existing[0] as JobRow), created: false };
}

// ── the worker ────────────────────────────────────────────────────────────────────────────

interface StatementRowOut {
  date: string; txn_id: string; ref_id: string; type: string; status: string;
  direction: string; amount_cents: number; currency: string; balance_after_cents: number;
  counterparty_kind: string; counterparty_handle: string; counterparty_name: string; note: string;
}

/** RFC 4180: quote when needed, CRLF rows, UTF-8 BOM so Excel behaves. */
function csvField(v: string | number): string {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export const statementKey = (userId: string, period: string, statementId: string): string =>
  `statements/${userId}/${period}/${statementId}.csv`;

export async function generateStatement(jobId: string): Promise<void> {
  // The claim: queued always; generating only when stale (a crashed worker's leftovers).
  const { rows: claimed } = await query<JobRow>(
    `UPDATE statement_jobs
        SET status = 'generating', attempts = attempts + 1
      WHERE id = $1
        AND (status = 'queued'
             OR (status = 'generating' AND requested_at <= now() - INTERVAL '15 minutes'))
        AND attempts < $2
      RETURNING *`,
    [jobId, MAX_GENERATE_ATTEMPTS],
  );
  const job = claimed[0];
  if (job === undefined) return; // already ready/failed/claimed — §8.3's no-op

  try {
    const periodStart = dateStr(job.period_start);
    const periodEnd = dateStr(job.period_end);
    // Opening balance: everything the wallet netted before the period began.
    const { rows: opening } = await query<{ cents: string }>(
      `SELECT coalesce(sum(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0)::text AS cents
         FROM ledger_entries
        WHERE account_id = $1 AND state <> 'released' AND created_at < $2::date`,
      [job.wallet_id, periodStart],
    );
    const openingCents = Number(opening[0]?.cents ?? 0);

    // One row per transaction touching this wallet in the period, from the LEDGER.
    const { rows } = await query<{
      txn_id: string; ref_id: string; type: string; status: string; note: string | null;
      created_at: Date; net_cents: string;
      cp_kind: string | null; cp_handle: string | null; cp_name: string | null;
    }>(
      `WITH mine AS (
         SELECT t.id AS txn_id, t.ref_id, t.type, t.status, t.note, t.created_at,
                sum(CASE WHEN e.direction = 'credit' THEN e.amount_cents ELSE -e.amount_cents END) AS net_cents
           FROM transactions t
           JOIN ledger_entries e
             ON e.ref_id IN (t.ref_id, t.ref_id || '_settle', t.ref_id || '_release')
            AND e.state <> 'released' AND e.account_id = $1
          WHERE t.created_at >= $2::date AND t.created_at < $3::date
          GROUP BY t.id, t.ref_id, t.type, t.status, t.note, t.created_at
         HAVING sum(CASE WHEN e.direction = 'credit' THEN e.amount_cents ELSE -e.amount_cents END) <> 0)
       SELECT m.txn_id, m.ref_id, m.type, m.status, m.note, m.created_at, m.net_cents::text AS net_cents,
              CASE WHEN a.kind = 'merchant_payout' THEN 'merchant'
                   WHEN a.kind = 'user_wallet' THEN 'user' END AS cp_kind,
              u.handle AS cp_handle,
              coalesce(mer.display_name, u.handle) AS cp_name
         FROM mine m
         LEFT JOIN LATERAL (
           SELECT a2.kind, a2.owner_id FROM ledger_entries e2 JOIN accounts a2 ON a2.id = e2.account_id
            WHERE e2.ref_id IN (m.ref_id, m.ref_id || '_settle', m.ref_id || '_release')
              AND e2.state <> 'released' AND e2.account_id <> $1
              AND a2.kind IN ('user_wallet','merchant_payout')
            LIMIT 1) a ON true
         LEFT JOIN users u ON u.id = a.owner_id
         LEFT JOIN merchants mer ON mer.id = a.owner_id
        ORDER BY m.created_at, m.txn_id`,
      [job.wallet_id, periodStart, periodEnd],
    );

    let running = openingCents;
    const out: StatementRowOut[] = rows.map((r) => {
      const net = Number(r.net_cents);
      running += net;
      const bankish = r.type === 'topup' || r.type === 'withdrawal';
      return {
        date: r.created_at.toISOString(),
        txn_id: r.txn_id,
        ref_id: r.ref_id,
        type: r.type,
        status: r.status,
        direction: net > 0 ? 'in' : 'out',
        amount_cents: net,
        currency: 'USD',
        balance_after_cents: running,
        counterparty_kind: r.cp_kind ?? (bankish ? 'bank' : 'system'),
        counterparty_handle: r.cp_handle ?? '',
        counterparty_name: r.cp_name ?? (bankish ? 'Bank transfer' : 'System'),
        note: r.note ?? '',
      };
    });
    const closingCents = running;

    const header =
      'date,txn_id,ref_id,type,status,direction,amount_cents,currency,balance_after_cents,counterparty_kind,counterparty_handle,counterparty_name,note';
    const bodyLines = out.map((r) =>
      [
        r.date, r.txn_id, r.ref_id, r.type, r.status, r.direction, r.amount_cents, r.currency,
        r.balance_after_cents, r.counterparty_kind, r.counterparty_handle, r.counterparty_name, r.note,
      ]
        .map(csvField)
        .join(','),
    );
    // ponytail: buffered, not streamed — v1 months are KB. Upgrade trigger: a month that isn't.
    const csv = `\uFEFF${[header, ...bodyLines].join('\r\n')}\r\n`; // BOM: Excel behaves
    const bytes = Buffer.from(csv, 'utf8');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const period = periodStart.slice(0, 7);
    const key = statementKey(job.user_id, period, job.id);

    await s3().send(
      new PutObjectCommand({
        Bucket: getConfig().readSide.statementsBucket,
        Key: key,
        Body: bytes,
        ContentType: 'text/csv; charset=utf-8',
      }),
    );

    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE statement_jobs
            SET status = 'ready', s3_key = $2, sha256 = $3, row_count = $4, byte_size = $5,
                opening_balance_cents = $6, closing_balance_cents = $7, completed_at = now()
          WHERE id = $1 AND status = 'generating'`,
        [job.id, key, sha256, out.length, bytes.length, openingCents, closingCents],
      );
      await enqueueEvent(tx, {
        type: 'statement.ready',
        aggregateId: job.id,
        payload: {
          statementId: job.id,
          userId: job.user_id,
          period,
          format: 'csv',
          status: 'ready',
        },
      });
    });
  } catch (e) {
    log.error({ err: e, jobId }, 'statement generation failed');
    const { rows: failed } = await query<{ attempts: number }>(
      `UPDATE statement_jobs
          SET status = CASE WHEN attempts >= $2 THEN 'failed' ELSE 'queued' END,
              error_code = CASE WHEN attempts >= $2 THEN 'storage_unavailable' ELSE error_code END
        WHERE id = $1 AND status = 'generating'
        RETURNING attempts`,
      [jobId, MAX_GENERATE_ATTEMPTS],
    );
    if ((failed[0]?.attempts ?? 0) >= MAX_GENERATE_ATTEMPTS) {
      await withTransaction((tx) =>
        enqueueEvent(tx, {
          type: 'statement.failed',
          aggregateId: jobId,
          payload: { statementId: jobId, userId: claimed[0]?.user_id, status: 'failed', errorCode: 'storage_unavailable' },
        }),
      );
    }
  }
}

/** The worker tick: claim and generate every runnable job. */
export async function runStatementJobs(limit = 10): Promise<{ generated: number }> {
  const { rows } = await query<{ id: string }>(
    `SELECT id FROM statement_jobs
      WHERE status = 'queued'
         OR (status = 'generating' AND requested_at <= now() - INTERVAL '15 minutes')
      ORDER BY requested_at LIMIT $1`,
    [limit],
  );
  for (const { id } of rows) await generateStatement(id);
  return { generated: rows.length };
}

// ── reads + presign ───────────────────────────────────────────────────────────────────────

export async function getStatementJob(id: string): Promise<StatementJob | null> {
  const { rows } = await query<JobRow>(`SELECT * FROM statement_jobs WHERE id = $1`, [id]);
  return rows[0] !== undefined ? mapJob(rows[0]) : null;
}

export async function listStatements(
  userId: string,
  cursor: string | undefined,
  limit: number,
): Promise<{ items: StatementJob[]; nextCursor: string | null }> {
  let before: string | null = null;
  if (cursor !== undefined) {
    try {
      before = Buffer.from(cursor, 'base64url').toString('utf8');
      if (Number.isNaN(Date.parse(before))) throw new Error('bad');
    } catch {
      throw new AppError({ code: 'invalid_cursor', httpStatus: 400, message: 'the cursor is not valid' });
    }
  }
  const { rows } = await query<JobRow>(
    `SELECT * FROM statement_jobs
      WHERE user_id = $1 AND ($2::date IS NULL OR period_start < $2)
      ORDER BY period_start DESC LIMIT $3`,
    [userId, before, limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(mapJob),
    nextCursor:
      rows.length > limit && last !== undefined
        ? Buffer.from(dateStr(last.period_start)).toString('base64url')
        : null,
  };
}

export async function presignStatement(jobId: string): Promise<{ url: string; expiresAt: string }> {
  const { rows } = await query<{ s3_key: string | null }>(
    `SELECT s3_key FROM statement_jobs WHERE id = $1`,
    [jobId],
  );
  const key = rows[0]?.s3_key;
  if (key == null) throw new Error('presign called on a job without an object'); // CHECK-guarded
  const url = await getSignedUrl(
    s3(),
    new GetObjectCommand({ Bucket: getConfig().readSide.statementsBucket, Key: key }),
    { expiresIn: PRESIGN_TTL_S },
  );
  return { url, expiresAt: new Date(Date.now() + PRESIGN_TTL_S * 1000).toISOString() };
}

/** Idempotent bucket bootstrap — 03's shape: versioned, public access blocked. */
export async function ensureStatementsBucket(): Promise<void> {
  const bucket = getConfig().readSide.statementsBucket;
  try {
    await s3().send(new CreateBucketCommand({ Bucket: bucket }));
  } catch (e) {
    if (!(e instanceof BucketAlreadyOwnedByYou) && (e as { name?: string }).name !== 'BucketAlreadyOwnedByYou') {
      throw e;
    }
  }
  await s3().send(
    new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } }),
  );
  await s3().send(
    new PutPublicAccessBlockCommand({
      Bucket: bucket,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
      },
    }),
  );
}
