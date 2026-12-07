import { getConfig } from '@app/config';
import { newId, log, type Money } from '@app/core';
import { withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { closeIfFamilyClosed } from './expectations.ts';
import { ingestSettlementFile } from './ingest.ts';
import { listIssuerReports } from './issuing.ts';
import type { IngestResult, Rail } from './types.ts';

/** 04's registry rail vocabulary → 11's. */
const RAIL_OF = { bank: 'bank_ach', card: 'card_network' } as const;
/** The file each rail MUST produce for a business date; nacha_return is optional
 * (a day with no returns still reconciles). */
const REQUIRED_FILE = {
  bank_ach: 'ach_settlement', card_network: 'card_settlement', card_issuing: 'issuer_settlement',
} as const;

/**
 * §4.2 — nightly entry point. Discovery reads 04's settlement_files registry (plan D7:
 * the sim's own manifest beats re-listing the bucket by key convention) and ingests
 * every artifact for the date; a rail with no required file past its window alarms.
 */
export async function runNightlyIngest(
  args: { businessDate: string; rails?: Rail[] | undefined },
): Promise<{ results: IngestResult[]; missing: Array<{ rail: Rail; expectedBy: Date }> }> {
  const rails = args.rails ?? (['bank_ach', 'card_network', 'card_issuing'] as Rail[]);
  const { rows } = await withTransaction((tx) =>
    tx.query<{ rail: 'bank' | 'card'; file_type: string; s3_bucket: string; s3_key: string }>(
      `SELECT rail, file_type, s3_bucket, s3_key FROM settlement_files
        WHERE business_date = $1::date
        ORDER BY rail, file_type, sequence`,
      [args.businessDate],
    ),
  );
  const results: IngestResult[] = [];
  const missing: Array<{ rail: Rail; expectedBy: Date }> = [];
  for (const rail of rails) {
    // card_issuing is discovered by S3 prefix (split 15 plan D7); the other two by 04's registry.
    const files = rail === 'card_issuing'
      ? (await listIssuerReports(args.businessDate)).map((f) => ({ ...f, file_type: 'issuer_settlement' }))
      : rows.filter((r) => RAIL_OF[r.rail] === rail).map((r) => ({ ...r, s3Bucket: r.s3_bucket, s3Key: r.s3_key }));
    if (!files.some((f) => f.file_type === REQUIRED_FILE[rail])) {
      const expectedBy = new Date(`${args.businessDate}T06:00:00Z`);
      missing.push({ rail, expectedBy });
      await withTransaction(async (tx) => {
        await enqueueEvent(tx, {
          type: 'recon.file.missing',
          aggregateId: `${rail}:${args.businessDate}`,
          payload: { rail, businessDate: args.businessDate, expectedBy: expectedBy.toISOString() },
        });
      });
      continue;
    }
    for (const f of files) {
      try {
        results.push(await ingestSettlementFile({
          rail, s3Bucket: f.s3Bucket, s3Key: f.s3Key, trigger: 'schedule',
        }));
      } catch (e) {
        // One bad file must not strand the other rail's night (§8).
        log.error({ err: e, rail, s3Key: f.s3Key }, 'nightly ingest failed for a file');
      }
    }
  }
  return { results, missing };
}

/**
 * §4.2 — opens stale_pending breaks for expectations past expected_by that no file has
 * explained. Sweeper breaks carry no run id (plan D8). An expectation whose ledger
 * family 05 already settled/released is closed, not broken.
 */
export async function sweepStalePending(args: { asOf: Date }): Promise<{ breaksOpened: number }> {
  const cfg = getConfig().recon;
  const { rows: stale } = await withTransaction((tx) =>
    tx.query<{ id: string; ref_id: string; rail: string; amount_cents: string; expected_by: Date }>(
      `SELECT id, ref_id, rail, amount_cents::text AS amount_cents, expected_by
         FROM settlement_expectations WHERE state = 'open' AND expected_by <= $1`,
      [args.asOf],
    ),
  );
  let breaksOpened = 0;
  for (const e of stale) {
    await withTransaction(async (tx) => {
      if (await closeIfFamilyClosed(tx, { id: e.id, refId: e.ref_id })) return;
      const severity = Number(e.amount_cents) >= cfg.highSeverityCents ? 'high' : 'normal';
      const { rows: inserted } = await tx.query<{ id: string }>(
        `INSERT INTO recon_breaks (id, classification, rail, business_date, expectation_id,
                                   amount_cents, severity)
         VALUES ($1, 'stale_pending', $2, $3::date, $4, $5, $6)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [newId('brk'), e.rail, e.expected_by.toISOString().slice(0, 10), e.id,
         Number(e.amount_cents), severity],
      );
      if (inserted[0] === undefined) return;
      breaksOpened += 1;
      await enqueueEvent(tx, {
        type: 'recon.break.opened',
        aggregateId: inserted[0].id,
        payload: {
          breakId: inserted[0].id, classification: 'stale_pending', rail: e.rail,
          businessDate: e.expected_by.toISOString().slice(0, 10),
          amountCents: Number(e.amount_cents) as Money, deltaCents: null,
          severity, suspenseRefId: null,
        },
      });
    }, { isolation: 'serializable' });
  }
  return { breaksOpened };
}

/** §6.7 aging: emits recon.break.aged for anything past the SLA. Idempotence is the
 * consumer's dedupe on event_id per day — re-alarming a still-open break is a feature. */
export async function sweepAgedBreaks(args: { asOf: Date }): Promise<{ aged: number }> {
  const cfg = getConfig().recon;
  const { rows } = await withTransaction((tx) =>
    tx.query<{ id: string; classification: string; amount_cents: string; assignee_id: string | null; age_days: string }>(
      `SELECT id, classification, amount_cents::text AS amount_cents, assignee_id,
              EXTRACT(DAY FROM $1::timestamptz - business_date::timestamptz)::text AS age_days
         FROM recon_breaks
        WHERE state IN ('open', 'assigned', 'pending_approval')
          AND business_date < ($1::timestamptz - ($2 || ' days')::interval)::date`,
      [args.asOf, String(cfg.breakSlaDays)],
    ),
  );
  for (const b of rows) {
    await withTransaction(async (tx) => {
      await enqueueEvent(tx, {
        type: 'recon.break.aged',
        aggregateId: b.id,
        payload: {
          breakId: b.id, classification: b.classification, ageDays: Number(b.age_days),
          amountCents: Number(b.amount_cents), assigneeId: b.assignee_id,
        },
      });
    });
  }
  return { aged: rows.length };
}
