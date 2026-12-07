import type { Money } from '@app/core';
import { containsLuhnValidPan } from '@app/rails';
import {
  FileTruncated,
  FileUnparsable,
  type NormalizedRecord,
  type ParsedFile,
  type SettlementFileParser,
} from './types.ts';

/** Mirror of 0011's contains_pan_like. Applied per raw field before normalization —
 * a PAN-like value is DROPPED, never stored (§9 "no PAN reaches any recon table"). */
const PAN_LIKE = /(^|[^0-9])([0-9][ -]?){12}[0-9]([ -]?[0-9]){0,6}([^0-9]|$)/;
/** Long digit runs that are legitimately references, not PANs. */
const REFERENCE_KEYS = new Set([
  'trace_number',
  'network_reference_id',
  'original_network_reference_id',
  'rail_op_id',
  'ref_id',
]);

function scrubbed(raw: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (REFERENCE_KEYS.has(k) || !PAN_LIKE.test(v)) out[k] = v;
  }
  return out;
}

const dropPanLike = (v: string): string | undefined => (PAN_LIKE.test(v) ? undefined : v);

function cents(v: string, field: string): Money {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new FileUnparsable(`${field} is not integer cents: ${v}`);
  return n as Money;
}

function csvRows(text: string, header: string, file: string): { rows: string[][]; trailer: string[] } {
  const lines = text.split('\n').filter((l) => l !== '');
  if (lines[0] !== header) throw new FileUnparsable(`${file}: unrecognized header`);
  const last = lines[lines.length - 1];
  if (last === undefined || !last.startsWith('T,')) throw new FileTruncated(`${file}: trailer missing`);
  return { rows: lines.slice(1, -1).map((l) => l.split(',')), trailer: last.split(',') };
}

// ── bank_ach ────────────────────────────────────────────────────────────────────────────────
// 04 ships two bank artifacts: ach_settlement.csv and the 94-char NACHA return file.
// One parser, sniffed by shape. Returned ops appear in BOTH files — the CSV row has no
// R-code and the NACHA entry does — so the CSV parser SKIPS status='returned' rows and
// returns come exclusively from the NACHA file, or the same return would ingest twice
// as two different normalized records.

const ACH_HEADER =
  'business_date,rail_op_id,trace_number,direction,sec_code,transaction_code,amount_cents,' +
  'effective_date,settlement_date,status,funding_source_id,account_last4,rdfi_routing,' +
  'company_entry_description,ref_id';

function parseAchCsv(text: string): ParsedFile {
  const { rows, trailer } = csvRows(text, ACH_HEADER, 'ach_settlement');
  if (Number(trailer[1]) !== rows.length) {
    throw new FileTruncated(`ach_settlement: trailer declares ${trailer[1]} rows, body has ${rows.length}`);
  }
  let debit = 0;
  let credit = 0;
  const records: NormalizedRecord[] = [];
  for (const [i, f] of rows.entries()) {
    if (f.length !== 15) throw new FileUnparsable(`ach_settlement row ${i}: ${f.length} fields`);
    const amount = cents(f[6] as string, 'amount_cents');
    if (f[3] === 'debit') debit += amount;
    else credit += amount;
    const status = f[9] as string;
    // 'open' = still in flight at the rail (matching it would settle prematurely);
    // 'returned' = the NACHA file's row, with its R-code, is the canonical one.
    if (status !== 'settled') continue;
    records.push({
      seqInFile: i,
      railReference: f[2] as string,
      direction: f[3] === 'debit' ? 'inbound' : 'outbound',
      grossAmountCents: amount,
      feeCents: 0 as Money,
      netAmountCents: amount,
      currency: 'USD',
      effectiveDate: (f[7] !== '' ? f[7] : f[0]) as string,
      recordType: 'settlement',
      counterpartyRef: dropPanLike(f[10] as string),
      raw: scrubbed({
        business_date: f[0] as string, rail_op_id: f[1] as string, trace_number: f[2] as string,
        sec_code: f[4] as string, transaction_code: f[5] as string, status,
        settlement_date: f[8] as string, ref_id: f[14] as string,
      }),
    });
  }
  if (debit !== Number(trailer[2]) || credit !== Number(trailer[3])) {
    throw new FileTruncated('ach_settlement: trailer totals disagree with the body');
  }
  return {
    businessDate: (rows[0]?.[0] ?? '') as string,
    declaredCount: Number(trailer[1]),
    declaredTotalCents: (debit + credit) as Money,
    records,
  };
}

function parseNachaReturns(text: string): ParsedFile {
  const lines = text.split('\n').filter((l) => l !== '');
  const filler = '9'.repeat(94);
  if (lines.some((l) => l.length !== 94)) throw new FileUnparsable('nacha: line not 94 chars');
  const batch = lines.find((l) => l.startsWith('5'));
  if (lines[0]?.startsWith('1') !== true || batch === undefined) {
    throw new FileUnparsable('nacha: missing file/batch header');
  }
  const yymmdd = batch.slice(69, 75);
  const businessDate = `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;

  const records: NormalizedRecord[] = [];
  let debit = 0;
  let credit = 0;
  for (const [i, line] of lines.entries()) {
    if (!line.startsWith('6')) continue;
    const addenda = lines[i + 1];
    if (addenda === undefined || !addenda.startsWith('7')) {
      throw new FileUnparsable(`nacha: entry at line ${i} has no addenda`);
    }
    const txCode = line.slice(1, 3);
    const amount = cents(line.slice(29, 39).replace(/^0+(?=\d)/, ''), 'nacha amount');
    const returnCode = addenda.slice(3, 6);
    if (!/^R\d{2}$/.test(returnCode)) throw new FileUnparsable(`nacha: bad return code ${returnCode}`);
    if (txCode === '27' || txCode === '37') debit += amount;
    else credit += amount;
    records.push({
      seqInFile: records.length,
      railReference: line.slice(79, 94),
      direction: txCode === '27' || txCode === '37' ? 'inbound' : 'outbound',
      grossAmountCents: amount,
      feeCents: 0 as Money,
      netAmountCents: amount,
      currency: 'USD',
      effectiveDate: businessDate,
      recordType: 'return',
      returnCode,
      raw: scrubbed({
        transaction_code: txCode,
        rail_op_id: line.slice(39, 54).trim(),
        trace_number: line.slice(79, 94),
      }),
    });
  }
  const control = lines.find((l) => l.startsWith('9') && l !== filler);
  if (control === undefined) throw new FileTruncated('nacha: file control record missing');
  if (Number(control.slice(13, 21)) !== records.length * 2) {
    throw new FileTruncated('nacha: control entry count disagrees with the body');
  }
  if (Number(control.slice(31, 43)) !== debit || Number(control.slice(43, 55)) !== credit) {
    throw new FileTruncated('nacha: control totals disagree with the body');
  }
  return { businessDate, declaredCount: records.length, declaredTotalCents: (debit + credit) as Money, records };
}

export const bankParser: SettlementFileParser = {
  rail: 'bank_ach',
  parse(bytes: Buffer): ParsedFile {
    const text = bytes.toString('utf8');
    if (text.startsWith(ACH_HEADER)) return parseAchCsv(text);
    if (text.startsWith('101')) return parseNachaReturns(text);
    throw new FileUnparsable('bank_ach: neither ach_settlement CSV nor a NACHA return file');
  },
};

// ── card_network ────────────────────────────────────────────────────────────────────────────

const CARD_HEADER =
  'business_date,rail_op_id,network_reference_id,funding_source_id,card_brand,last4,record_type,' +
  'amount_cents,currency,auth_code,captured_at,settled_at,interchange_fee_cents,network_fee_cents,' +
  'net_settlement_cents,chargeback_reason_code,original_network_reference_id,ref_id';

export const cardParser: SettlementFileParser = {
  rail: 'card_network',
  parse(bytes: Buffer): ParsedFile {
    const { rows, trailer } = csvRows(bytes.toString('utf8'), CARD_HEADER, 'card_settlement');
    if (Number(trailer[1]) !== rows.length) {
      throw new FileTruncated(`card_settlement: trailer declares ${trailer[1]} rows, body has ${rows.length}`);
    }
    let sales = 0;
    let refunds = 0;
    let chargebacks = 0;
    let fees = 0;
    const records: NormalizedRecord[] = [];
    for (const [i, f] of rows.entries()) {
      if (f.length !== 18) throw new FileUnparsable(`card_settlement row ${i}: ${f.length} fields`);
      const type = f[6] as string;
      const amount = cents(f[7] as string, 'amount_cents');
      const fee = type === 'sale'
        ? ((cents(f[12] as string, 'interchange') + cents(f[13] as string, 'network_fee')) as Money)
        : (0 as Money);
      const net = (amount - fee) as Money;
      if (type === 'sale' && net !== cents(f[14] as string, 'net_settlement')) {
        throw new FileUnparsable(`card_settlement row ${i}: net + fee !== gross`);
      }
      if (type === 'sale') { sales += amount; fees += fee; }
      else if (type === 'refund') refunds += amount;
      else if (type === 'chargeback') chargebacks += amount;
      else throw new FileUnparsable(`card_settlement row ${i}: unknown record_type ${type}`);
      records.push({
        seqInFile: i,
        railReference: f[2] as string,
        // A sale is money coming to us; a refund or chargeback is money leaving.
        direction: type === 'sale' ? 'inbound' : 'outbound',
        grossAmountCents: amount,
        feeCents: fee,
        netAmountCents: net,
        currency: 'USD',
        effectiveDate: ((f[11] as string) !== '' ? (f[11] as string).slice(0, 10) : f[0]) as string,
        recordType: type === 'chargeback' ? 'chargeback' : 'settlement',
        counterpartyRef: dropPanLike(f[3] as string),
        raw: scrubbed({
          business_date: f[0] as string, rail_op_id: f[1] as string,
          network_reference_id: f[2] as string, card_brand: f[4] as string,
          last4: f[5] as string, record_type: type, auth_code: f[9] as string,
          chargeback_reason_code: f[15] as string, ref_id: f[17] as string,
        }),
      });
    }
    if (
      sales !== Number(trailer[2]) || refunds !== Number(trailer[3]) ||
      chargebacks !== Number(trailer[4]) || fees !== Number(trailer[5])
    ) {
      throw new FileTruncated('card_settlement: trailer totals disagree with the body');
    }
    return {
      businessDate: (rows[0]?.[0] ?? '') as string,
      declaredCount: Number(trailer[1]),
      declaredTotalCents: (sales - refunds - chargebacks - fees) as Money,
      records,
    };
  },
};

// ── card_issuing (split 15) ─────────────────────────────────────────────────────────────────
// The network's daily report to the ISSUER: every purchase and refund it cleared against our
// cards, with the interchange on each. Unlike 04's acquiring CSV this one is the network's
// artifact, rendered by 14's simulator (`renderIssuerSettlementReport`). Strict on purpose:
// a report that breaks any rule is rejected whole, never half-ingested (split 15 §6.1).

export const ISSUER_HEADER =
  'business_date,network_txn_id,record_type,amount_cents,interchange_cents,currency,cleared_at';
const BUSINESS_DATE = /^\d{4}-\d{2}-\d{2}$/;
const NETWORK_ID = /^[A-Za-z0-9_-]{1,64}$/;
type IssuerLineType = 'purchase' | 'refund' | 'chargeback' | 'representment';
const ISSUER_LINE_TYPES: ReadonlySet<string> = new Set<IssuerLineType>(['purchase', 'refund', 'chargeback', 'representment']);

export const issuerParser: SettlementFileParser = {
  rail: 'card_issuing',
  parse(bytes: Buffer): ParsedFile {
    const { rows, trailer } = csvRows(bytes.toString('utf8'), ISSUER_HEADER, 'issuer_settlement');
    // T,<business_date>,<count>,<purchases>,<refunds>,<chargebacks>,<representments>,
    // <net interchange>,<declared net> (split 16 plan D14). The date rides the trailer so a
    // report with no lines still names its day.
    if (trailer.length !== 9) throw new FileUnparsable(`issuer_settlement: trailer has ${trailer.length} fields`);
    const businessDate = trailer[1] as string;
    if (!BUSINESS_DATE.test(businessDate)) throw new FileUnparsable(`issuer_settlement: bad business date ${businessDate}`);
    if (Number(trailer[2]) !== rows.length) {
      throw new FileTruncated(`issuer_settlement: trailer declares ${trailer[2]} rows, body has ${rows.length}`);
    }
    const totals = { purchase: 0, refund: 0, chargeback: 0, representment: 0 };
    let netInterchange = 0;
    const seen = new Set<string>();
    const records: NormalizedRecord[] = [];
    for (const [i, f] of rows.entries()) {
      if (f.length !== 7) throw new FileUnparsable(`issuer_settlement row ${i}: ${f.length} fields`);
      // A card number anywhere rejects the report: nothing from it is stored, not even
      // scrubbed. Luhn-checked, like 14's webhook guard over these SAME ids: a network id is a
      // reference that may be digit-heavy, and the plain digit-run pattern would refuse it.
      if (f.some((v) => containsLuhnValidPan(v))) {
        throw new FileUnparsable(`issuer_settlement row ${i}: a field looks like a card number`);
      }
      const [date, id, type, amountRaw, interchangeRaw, currency, clearedAt] = f as [
        string, string, string, string, string, string, string,
      ];
      if (date !== businessDate) throw new FileUnparsable(`issuer_settlement row ${i}: date ${date} is not ${businessDate}`);
      if (!NETWORK_ID.test(id)) throw new FileUnparsable(`issuer_settlement row ${i}: bad network_txn_id`);
      // One line per cleared transaction, by the network's own construction. A repeated id
      // would force a guess about whether cash moved twice; the report is malformed instead.
      if (seen.has(id)) throw new FileUnparsable(`issuer_settlement row ${i}: network_txn_id ${id} repeats`);
      seen.add(id);
      if (!ISSUER_LINE_TYPES.has(type)) {
        // Network fees and assessments are out of v1's scope (split 15 §2): loud, not ignored.
        throw new FileUnparsable(`issuer_settlement row ${i}: unsupported record_type ${type}`);
      }
      const kind = type as IssuerLineType;
      if (currency !== 'USD') throw new FileUnparsable(`issuer_settlement row ${i}: currency ${currency}`);
      const amount = cents(amountRaw, 'amount_cents');
      const interchange = cents(interchangeRaw, 'interchange_cents');
      if (amount <= 0 || interchange < 0 || interchange >= amount) {
        throw new FileUnparsable(`issuer_settlement row ${i}: needs 0 <= interchange < amount`);
      }
      if (Number.isNaN(Date.parse(clearedAt))) throw new FileUnparsable(`issuer_settlement row ${i}: bad cleared_at`);
      // Cash direction from the platform's side: a purchase or a representment is paid out to
      // the network; a refund or a chargeback comes back from it.
      const outbound = kind === 'purchase' || kind === 'representment';
      totals[kind] += amount;
      netInterchange += outbound ? interchange : -interchange;
      records.push({
        seqInFile: i,
        railReference: id,
        direction: outbound ? 'outbound' : 'inbound',
        grossAmountCents: amount,
        // The part of the gross the network nets out on the issuer's behalf: interchange.
        feeCents: interchange,
        netAmountCents: (amount - interchange) as Money,
        currency: 'USD',
        effectiveDate: businessDate,
        // Split 16 (plan D14): direction alone cannot tell a chargeback from a refund, so the
        // line's kind is (record_type, direction).
        recordType: kind === 'chargeback' || kind === 'representment' ? kind : 'settlement',
        // The id lives in rail_reference only. recon_records' raw CHECK runs 0011's digit-run
        // pattern, which a digit-heavy network id would trip.
        raw: { business_date: date, record_type: type, interchange_cents: interchange, cleared_at: clearedAt },
      });
    }
    const declaredNet =
      totals.purchase + totals.representment - totals.refund - totals.chargeback - netInterchange;
    if (
      totals.purchase !== Number(trailer[3]) || totals.refund !== Number(trailer[4])
      || totals.chargeback !== Number(trailer[5]) || totals.representment !== Number(trailer[6])
      || netInterchange !== Number(trailer[7]) || declaredNet !== Number(trailer[8])
    ) {
      throw new FileTruncated('issuer_settlement: trailer totals disagree with the body');
    }
    return {
      businessDate,
      declaredCount: rows.length,
      declaredTotalCents: declaredNet as Money,
      records,
    };
  },
};

export const PARSERS = { bank_ach: bankParser, card_network: cardParser, card_issuing: issuerParser } as const;
