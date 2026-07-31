/**
 * Split 04 §4.6/§6.7 — settlement file generation. Deterministic under the rail clock,
 * sealed forever: regeneration with the same digest returns the existing row; new content
 * writes `sequence + 1` and never touches a sealed object.
 */
import { createHash } from 'node:crypto';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getConfig, s3 } from '@app/config';
import { newId, runWithContext } from '@app/core';
import { query, withTransaction } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { railId } from './ids.ts';
import type { RailClock } from './clock.ts';
import { NACHA_RETURN_CODES, type NachaReturnCode, type SettlementFileRef } from './types.ts';

// ── shared plumbing ───────────────────────────────────────────────────────────────────────

function s3Key(rail: string, fileType: string, businessDate: string, seq: number, ext: string): string {
  const [y, m, d] = businessDate.split('-');
  return `rails/${rail}/${fileType}/${y}/${m}/${d}/${fileType}-${y}${m}${d}-${seq}.${ext}`;
}

async function sealFile(args: {
  rail: 'bank' | 'card';
  fileType: 'nacha_return' | 'ach_settlement' | 'card_settlement';
  businessDate: string;
  render: (sequence: number) => string;
  recordCount: number;
  totalDebit: number;
  totalCredit: number;
  clock: RailClock;
  ext: 'txt' | 'csv';
}): Promise<SettlementFileRef> {
  const bucket = getConfig().rails.settlementBucket;
  const sealedAt = await args.clock.now();

  return runWithContext({ correlationId: newId('req'), requestId: newId('req') }, () =>
    withTransaction(async (tx) => {
      // Serialize per (rail, fileType, date): the newest sequence decides idempotency.
      const { rows: existing } = await tx.query<{ sequence: number; sha256: string; id: string; s3_bucket: string; s3_key: string; record_count: number; sealed_at: Date }>(
        `SELECT sequence, sha256, id, s3_bucket, s3_key, record_count, sealed_at
           FROM settlement_files
          WHERE rail = $1 AND file_type = $2 AND business_date = $3
          ORDER BY sequence DESC LIMIT 1 FOR UPDATE`,
        [args.rail, args.fileType, args.businessDate],
      );
      const nextSeq = (existing[0]?.sequence ?? 0) + 1;
      const content = args.render(nextSeq);
      // Digest over sequence-independent content? No — the file ID modifier bakes the
      // sequence in, so compare against a render AT THE EXISTING sequence for idempotency.
      const currentContent = existing[0] !== undefined ? args.render(existing[0].sequence) : content;
      const currentSha = createHash('sha256').update(currentContent).digest('hex');
      if (existing[0] !== undefined && currentSha === existing[0].sha256) {
        // Unchanged data: same row, same digest, no second S3 object (§6.7 step 4).
        return {
          id: existing[0].id,
          rail: args.rail,
          fileType: args.fileType,
          businessDate: args.businessDate,
          sequence: existing[0].sequence,
          bucket: existing[0].s3_bucket,
          key: existing[0].s3_key,
          recordCount: existing[0].record_count,
          sha256: existing[0].sha256,
          sealedAt: existing[0].sealed_at,
        };
      }

      const sha256 = createHash('sha256').update(content).digest('hex');
      const key = s3Key(args.rail, args.fileType, args.businessDate, nextSeq, args.ext);
      const id = railId('sfl');
      await s3().send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: content, ContentType: 'text/plain' }),
      );
      await s3().send(
        new PutObjectCommand({ Bucket: bucket, Key: `${key}.sha256`, Body: sha256, ContentType: 'text/plain' }),
      );
      await tx.query(
        `INSERT INTO settlement_files
           (id, rail, file_type, business_date, sequence, s3_bucket, s3_key, record_count,
            total_debit_cents, total_credit_cents, sha256, sealed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          id, args.rail, args.fileType, args.businessDate, nextSeq, bucket, key,
          args.recordCount, args.totalDebit, args.totalCredit, sha256, sealedAt,
        ],
      );
      await enqueueEvent(tx, {
        type: 'settlement_file.generated',
        aggregateId: id,
        payload: {
          fileId: id, rail: args.rail, fileType: args.fileType,
          businessDate: args.businessDate, sequence: nextSeq, bucket, key, sha256,
          recordCount: args.recordCount,
        },
      });
      return {
        id, rail: args.rail, fileType: args.fileType, businessDate: args.businessDate,
        sequence: nextSeq, bucket, key, recordCount: args.recordCount, sha256, sealedAt,
      };
    }, { isolation: 'serializable' }),
  );
}

// ── NACHA return file (§4.6.1): 94-char fixed width, blocking factor 10 ────────────────────

const pad = (v: string | number, n: number): string => String(v).padStart(n, '0').slice(-n);
const padR = (v: string, n: number): string => v.padEnd(n, ' ').slice(0, n);

interface ReturnRow {
  id: string;
  trace_number: string;
  transaction_code: string;
  rdfi_routing: string;
  amount_cents: string;
  last4: string;
  return_code: NachaReturnCode;
  user_id: string;
}

export async function generateBankReturnFile(
  businessDate: string,
  clock: RailClock,
): Promise<SettlementFileRef> {
  const cfg = getConfig().rails;
  const { rows } = await query<ReturnRow>(
    `SELECT id, trace_number, transaction_code, rdfi_routing, amount_cents::text AS amount_cents,
            last4, return_code, user_id
       FROM rail_operations
      WHERE rail = 'bank' AND status = 'returned'
        AND terminal_at < ($1::date + interval '1 day')
        AND terminal_at >= $1::date
      ORDER BY trace_number`,
    [businessDate],
  );
  const now = await clock.now();
  const yymmdd = `${businessDate.slice(2, 4)}${businessDate.slice(5, 7)}${businessDate.slice(8, 10)}`;
  const hhmm = `${pad(now.getUTCHours(), 2)}${pad(now.getUTCMinutes(), 2)}`;

  const totalDebit = rows
    .filter((r) => r.transaction_code === '27' || r.transaction_code === '37')
    .reduce((a, r) => a + Number(r.amount_cents), 0);
  const totalCredit = rows
    .filter((r) => r.transaction_code === '22' || r.transaction_code === '32')
    .reduce((a, r) => a + Number(r.amount_cents), 0);
  const entryHash = pad(
    String(rows.reduce((a, r) => a + Number(r.rdfi_routing.slice(0, 8)), 0)).slice(-10),
    10,
  );

  const render = (sequence: number): string => {
    const modifier = String.fromCharCode(65 + ((sequence - 1) % 26)); // A + seq-1
    const lines: string[] = [];
    lines.push(
      '1' + '01' + padR(` ${cfg.odfiRouting}`, 10) + padR(` ${cfg.companyId}`, 10) +
      yymmdd + hhmm + modifier + '094' + '10' + '1' +
      padR(cfg.odfiName, 23) + padR(cfg.companyName, 23) + padR('', 8),
    );
    lines.push(
      '5' + '200' + padR(cfg.companyName, 16) + padR('', 20) + padR(cfg.companyId, 10) +
      'PPD' + padR('RETURN', 10) + padR('', 6) + yymmdd + padR('', 3) + '1' +
      cfg.odfiRouting.slice(0, 8) + pad(1, 7),
    );
    for (const row of rows) {
      lines.push(
        '6' + row.transaction_code + row.rdfi_routing.slice(0, 8) + row.rdfi_routing.slice(8, 9) +
        padR('*'.repeat(13) + row.last4, 17) + pad(row.amount_cents, 10) +
        padR(row.id.slice(-15), 15) + padR(`USER ${row.user_id.slice(4, 16)}`, 22) + '  ' + '1' +
        row.trace_number,
      );
      lines.push(
        '7' + '99' + row.return_code + row.trace_number + padR('', 6) +
        row.rdfi_routing.slice(0, 8) + padR(NACHA_RETURN_CODES[row.return_code].reason, 44) +
        row.trace_number,
      );
    }
    const entryAddendaCount = rows.length * 2;
    lines.push(
      '8' + '200' + pad(entryAddendaCount, 6) + entryHash + pad(totalDebit, 12) +
      pad(totalCredit, 12) + padR(cfg.companyId, 10) + padR('', 19) + padR('', 6) +
      cfg.odfiRouting.slice(0, 8) + pad(1, 7),
    );
    const preBlock = lines.length + 1;
    const blockCount = Math.ceil(preBlock / 10);
    lines.push(
      '9' + pad(1, 6) + pad(blockCount, 6) + pad(entryAddendaCount, 8) + entryHash +
      pad(totalDebit, 12) + pad(totalCredit, 12) + padR('', 39),
    );
    while (lines.length % 10 !== 0) lines.push('9'.repeat(94));
    for (const [i, line] of lines.entries()) {
      if (line.length !== 94) throw new Error(`nacha line ${i} is ${line.length} chars`);
    }
    return lines.join('\n') + '\n';
  };

  return sealFile({
    rail: 'bank', fileType: 'nacha_return', businessDate, render,
    recordCount: rows.length, totalDebit, totalCredit, clock, ext: 'txt',
  });
}

// ── ach_settlement CSV (§4.6.2) ─────────────────────────────────────────────────────────────

interface AchReportRow {
  business_date: string;
  id: string;
  trace_number: string;
  kind: string;
  sec_code: string;
  transaction_code: string;
  amount_cents: string;
  effective_date: string | null;
  settled_date: string | null;
  status: string;
  funding_source_id: string;
  last4: string;
  rdfi_routing: string;
  ref_id: string | null;
}

export async function generateBankSettlementReport(
  businessDate: string,
  clock: RailClock,
): Promise<SettlementFileRef> {
  const { rows } = await query<AchReportRow>(
    `SELECT $1::text AS business_date, id, trace_number, kind, sec_code, transaction_code,
            amount_cents::text AS amount_cents, effective_date::text AS effective_date,
            settled_at::date::text AS settled_date,
            CASE WHEN status = 'settled' THEN 'settled'
                 WHEN status = 'returned' THEN 'returned'
                 ELSE 'open' END AS status,
            funding_source_id, last4, rdfi_routing, ref_id
       FROM rail_operations
      WHERE rail = 'bank' AND kind <> 'micro_deposit'
        AND effective_date <= $1::date
        AND status IN ('submitted', 'submitted_unknown', 'settled', 'returned')
      ORDER BY effective_date, trace_number`,
    [businessDate],
  );
  const debits = rows.filter((r) => r.transaction_code === '27' || r.transaction_code === '37');
  const credits = rows.filter((r) => r.transaction_code === '22' || r.transaction_code === '32');
  const totalDebit = debits.reduce((a, r) => a + Number(r.amount_cents), 0);
  const totalCredit = credits.reduce((a, r) => a + Number(r.amount_cents), 0);

  const render = (): string => {
    const header =
      'business_date,rail_op_id,trace_number,direction,sec_code,transaction_code,amount_cents,' +
      'effective_date,settlement_date,status,funding_source_id,account_last4,rdfi_routing,' +
      'company_entry_description,ref_id';
    const body = rows.map((r) =>
      [
        r.business_date, r.id, r.trace_number,
        r.transaction_code === '27' || r.transaction_code === '37' ? 'debit' : 'credit',
        r.sec_code, r.transaction_code, r.amount_cents, r.effective_date ?? '',
        r.status === 'settled' ? (r.settled_date ?? '') : '',
        r.status, r.funding_source_id, r.last4, r.rdfi_routing, 'WALLET', r.ref_id ?? '',
      ].join(','),
    );
    const trailer = `T,${rows.length},${totalDebit},${totalCredit}`;
    return [header, ...body, trailer].join('\n') + '\n';
  };
  return sealFile({
    rail: 'bank', fileType: 'ach_settlement', businessDate, render,
    recordCount: rows.length, totalDebit, totalCredit, clock, ext: 'csv',
  });
}

// ── card_settlement CSV (§4.6.3) ────────────────────────────────────────────────────────────

interface CardReportRow {
  id: string;
  network_reference_id: string;
  funding_source_id: string;
  last4: string;
  kind: string;
  status: string;
  amount_cents: string;
  auth_code: string | null;
  submitted_at: Date | null;
  settled_at: Date | null;
  terminal_at: Date | null;
  chargeback_reason_code: string | null;
  ref_id: string | null;
  card_brand: string | null;
}

export async function generateCardSettlementReport(
  businessDate: string,
  clock: RailClock,
): Promise<SettlementFileRef> {
  const { rows: feeRows } = await query<{ interchange_bps: number; network_fee_cents: number }>(
    `SELECT interchange_bps, network_fee_cents FROM sim_clock WHERE id`,
  );
  const feeSchedule = feeRows[0] ?? { interchange_bps: 0, network_fee_cents: 0 };
  const { rows } = await query<CardReportRow>(
    `SELECT o.id, o.network_reference_id, o.funding_source_id, o.last4, o.kind, o.status,
            o.amount_cents::text AS amount_cents, o.auth_code, o.submitted_at, o.settled_at,
            o.terminal_at, o.chargeback_reason_code, o.ref_id, f.card_brand
       FROM rail_operations o JOIN funding_sources f ON f.id = o.funding_source_id
      WHERE o.rail = 'card'
        AND ((o.status = 'settled' AND o.settled_at::date = $1::date)
          OR (o.status = 'charged_back' AND o.terminal_at::date = $1::date))
      ORDER BY o.kind, o.network_reference_id`,
    [businessDate],
  );

  const recordType = (r: CardReportRow): string =>
    r.status === 'charged_back' ? 'chargeback' : r.kind === 'card_refund' ? 'refund' : 'sale';

  const interchange = (amount: number): number =>
    Math.round((amount * feeSchedule.interchange_bps) / 10_000);

  let grossSales = 0;
  let grossRefunds = 0;
  let chargebacks = 0;
  let fees = 0;

  const lines = rows.map((r) => {
    const amount = Number(r.amount_cents);
    const type = recordType(r);
    const ic = type === 'sale' ? interchange(amount) : 0;
    const nf = type === 'sale' ? feeSchedule.network_fee_cents : 0;
    const net = type === 'sale' ? amount - ic - nf : -amount;
    if (type === 'sale') grossSales += amount;
    if (type === 'refund') grossRefunds += amount;
    if (type === 'chargeback') chargebacks += amount;
    fees += ic + nf;
    return [
      businessDate, r.id, r.network_reference_id, r.funding_source_id, r.card_brand ?? '',
      r.last4, type, String(amount), 'USD', r.auth_code ?? '',
      r.submitted_at?.toISOString() ?? '', r.settled_at?.toISOString() ?? '',
      String(ic), String(nf), String(net), r.chargeback_reason_code ?? '', '', r.ref_id ?? '',
    ].join(',');
  });

  const render = (): string => {
    const header =
      'business_date,rail_op_id,network_reference_id,funding_source_id,card_brand,last4,record_type,' +
      'amount_cents,currency,auth_code,captured_at,settled_at,interchange_fee_cents,network_fee_cents,' +
      'net_settlement_cents,chargeback_reason_code,original_network_reference_id,ref_id';
    const netDeposit = grossSales - grossRefunds - chargebacks - fees;
    const trailer = `T,${rows.length},${grossSales},${grossRefunds},${chargebacks},${fees},${netDeposit}`;
    return [header, ...lines, trailer].join('\n') + '\n';
  };
  return sealFile({
    rail: 'card', fileType: 'card_settlement', businessDate, render,
    recordCount: rows.length, totalDebit: grossRefunds + chargebacks, totalCredit: grossSales,
    clock, ext: 'csv',
  });
}
