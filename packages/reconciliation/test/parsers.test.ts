/** §9 file handling — parsers over 04's REAL formats: all-or-nothing, trailer-checked, PAN-dropping. */
import { describe, expect, it } from 'vitest';
import { bankParser, cardParser } from '../src/parsers.ts';
import { FileTruncated, FileUnparsable } from '../src/types.ts';

const ACH_HEADER =
  'business_date,rail_op_id,trace_number,direction,sec_code,transaction_code,amount_cents,' +
  'effective_date,settlement_date,status,funding_source_id,account_last4,rdfi_routing,' +
  'company_entry_description,ref_id';
const CARD_HEADER =
  'business_date,rail_op_id,network_reference_id,funding_source_id,card_brand,last4,record_type,' +
  'amount_cents,currency,auth_code,captured_at,settled_at,interchange_fee_cents,network_fee_cents,' +
  'net_settlement_cents,chargeback_reason_code,original_network_reference_id,ref_id';

function achRow(over: Partial<Record<'trace' | 'direction' | 'code' | 'amount' | 'status' | 'fs', string>> = {}): string {
  return [
    '2026-07-31', 'rop_1', over.trace ?? '091000019000001', over.direction ?? 'debit', 'WEB',
    over.code ?? '27', over.amount ?? '10000', '2026-07-31', '2026-07-31',
    over.status ?? 'settled', over.fs ?? 'fs_abc123', '1234', '091000019', 'WALLET', 'ref_x',
  ].join(',');
}

function achFile(rows: string[], trailer?: string): Buffer {
  const debit = rows.filter((r) => r.split(',')[3] === 'debit')
    .reduce((a, r) => a + Number(r.split(',')[6]), 0);
  const credit = rows.filter((r) => r.split(',')[3] === 'credit')
    .reduce((a, r) => a + Number(r.split(',')[6]), 0);
  return Buffer.from(
    [ACH_HEADER, ...rows, trailer ?? `T,${rows.length},${debit},${credit}`].join('\n') + '\n',
  );
}

describe('ach_settlement CSV', () => {
  it('parses settled rows; open and returned rows never become records', () => {
    const parsed = bankParser.parse(achFile([
      achRow({ trace: '091000019000001' }),
      achRow({ trace: '091000019000002', status: 'open' }),
      achRow({ trace: '091000019000003', status: 'returned' }),
      achRow({ trace: '091000019000004', direction: 'credit', code: '22', amount: '5000' }),
    ]));
    expect(parsed.businessDate).toBe('2026-07-31');
    expect(parsed.declaredCount).toBe(4);
    expect(parsed.records.map((r) => [r.railReference, r.direction, r.recordType])).toEqual([
      ['091000019000001', 'inbound', 'settlement'],
      ['091000019000004', 'outbound', 'settlement'],
    ]);
    const r = parsed.records[0];
    expect(r).toMatchObject({
      grossAmountCents: 10_000, feeCents: 0, netAmountCents: 10_000,
      effectiveDate: '2026-07-31', counterpartyRef: 'fs_abc123',
    });
    expect(r?.raw.ref_id).toBe('ref_x');
  });

  it('a trailer count disagreeing with the body is FileTruncated', () => {
    expect(() => bankParser.parse(achFile([achRow()], 'T,2,10000,0'))).toThrow(FileTruncated);
  });

  it('trailer totals disagreeing with the body is FileTruncated', () => {
    expect(() => bankParser.parse(achFile([achRow()], 'T,1,9999,0'))).toThrow(FileTruncated);
  });

  it('garbage bytes are FileUnparsable', () => {
    expect(() => bankParser.parse(Buffer.from('not,a,settlement\nfile'))).toThrow(FileUnparsable);
  });

  it('a PAN-like field is dropped before normalization', () => {
    const parsed = bankParser.parse(achFile([achRow({ fs: '4111111111111111' })]));
    expect(parsed.records[0]?.counterpartyRef).toBeUndefined();
    expect(JSON.stringify(parsed.records[0]?.raw)).not.toContain('4111111111111111');
    // The legitimate 15-digit trace survives — it is a reference, not a PAN.
    expect(parsed.records[0]?.railReference).toBe('091000019000001');
  });
});

// ── NACHA return file: 94-char fixed width, entry+addenda pairs ────────────────────────────
const pad = (v: string | number, n: number): string => String(v).padStart(n, '0').slice(-n);
const padR = (v: string, n: number): string => v.padEnd(n, ' ').slice(0, n);

function nachaFile(entries: Array<{ trace: string; code: string; amount: number; rcode: string }>): Buffer {
  const lines: string[] = [];
  lines.push('1' + '01' + padR(' 091000019', 10) + padR(' 1234567890', 10) +
    '260731' + '0415' + 'A' + '094' + '10' + '1' + padR('ODFI', 23) + padR('WALLET', 23) + padR('', 8));
  lines.push('5' + '200' + padR('WALLET', 16) + padR('', 20) + padR('1234567890', 10) +
    'PPD' + padR('RETURN', 10) + padR('', 6) + '260731' + padR('', 3) + '1' + '09100001' + pad(1, 7));
  let debit = 0;
  let credit = 0;
  for (const e of entries) {
    if (e.code === '27' || e.code === '37') debit += e.amount;
    else credit += e.amount;
    lines.push('6' + e.code + '09100001' + '9' + padR('*'.repeat(13) + '1234', 17) +
      pad(e.amount, 10) + padR('rop_ret_1'.slice(-15), 15) + padR('USER x', 22) + '  ' + '1' + e.trace);
    lines.push('7' + '99' + e.rcode + e.trace + padR('', 6) + '09100001' + padR('insufficient funds', 44) + e.trace);
  }
  const hash = pad('9100001', 10);
  lines.push('8' + '200' + pad(entries.length * 2, 6) + hash + pad(debit, 12) + pad(credit, 12) +
    padR('1234567890', 10) + padR('', 19) + padR('', 6) + '09100001' + pad(1, 7));
  lines.push('9' + pad(1, 6) + pad(Math.ceil((lines.length + 1) / 10), 6) + pad(entries.length * 2, 8) +
    hash + pad(debit, 12) + pad(credit, 12) + padR('', 39));
  while (lines.length % 10 !== 0) lines.push('9'.repeat(94));
  return Buffer.from(lines.join('\n') + '\n');
}

describe('NACHA return file', () => {
  it('parses entry+addenda pairs into return records with their R-codes', () => {
    const trace = '091000010000042';
    const parsed = bankParser.parse(nachaFile([{ trace, code: '27', amount: 2_500, rcode: 'R01' }]));
    expect(parsed.businessDate).toBe('2026-07-31');
    expect(parsed.records).toEqual([expect.objectContaining({
      railReference: trace, recordType: 'return', returnCode: 'R01',
      direction: 'inbound', grossAmountCents: 2_500, netAmountCents: 2_500,
    })]);
  });

  it('a control record disagreeing with the body is FileTruncated', () => {
    const good = nachaFile([{ trace: '091000010000042', code: '27', amount: 2_500, rcode: 'R01' }]);
    const tampered = Buffer.from(
      good.toString('utf8').split('\n')
        .filter((l) => !l.startsWith('6') && !l.startsWith('7')).join('\n'),
    );
    expect(() => bankParser.parse(tampered)).toThrow(FileTruncated);
  });
});

// ── card_settlement CSV ─────────────────────────────────────────────────────────────────────
function cardRow(over: Partial<Record<'nref' | 'type' | 'amount' | 'ic' | 'nf' | 'net' | 'fs', string>> = {}): string {
  const amount = over.amount ?? '10000';
  const ic = over.ic ?? '290';
  const nf = over.nf ?? '25';
  const type = over.type ?? 'sale';
  const net = over.net ?? (type === 'sale' ? String(Number(amount) - Number(ic) - Number(nf)) : String(-Number(amount)));
  return [
    '2026-07-31', 'rop_c1', over.nref ?? 'net_00000001', over.fs ?? 'fs_card1', 'visa', '4242',
    type, amount, 'USD', 'AUTH01', '2026-07-29T10:00:00.000Z', '2026-07-31T02:00:00.000Z',
    type === 'sale' ? ic : '0', type === 'sale' ? nf : '0', net, type === 'chargeback' ? '10.4' : '', '', 'ref_c',
  ].join(',');
}

function cardFile(rows: string[], trailer?: string): Buffer {
  let sales = 0; let refunds = 0; let cbs = 0; let fees = 0;
  for (const r of rows) {
    const f = r.split(',');
    const amount = Number(f[7]);
    if (f[6] === 'sale') { sales += amount; fees += Number(f[12]) + Number(f[13]); }
    if (f[6] === 'refund') refunds += amount;
    if (f[6] === 'chargeback') cbs += amount;
  }
  const t = trailer ?? `T,${rows.length},${sales},${refunds},${cbs},${fees},${sales - refunds - cbs - fees}`;
  return Buffer.from([CARD_HEADER, ...rows, t].join('\n') + '\n');
}

describe('card_settlement CSV', () => {
  it('sales are P2-shaped: gross with real fees and net; refunds and chargebacks are outbound', () => {
    const parsed = cardParser.parse(cardFile([
      cardRow(),
      cardRow({ nref: 'net_00000002', type: 'refund', amount: '3000' }),
      cardRow({ nref: 'net_00000003', type: 'chargeback', amount: '2000' }),
    ]));
    expect(parsed.records).toEqual([
      expect.objectContaining({
        railReference: 'net_00000001', direction: 'inbound', recordType: 'settlement',
        grossAmountCents: 10_000, feeCents: 315, netAmountCents: 9_685,
        effectiveDate: '2026-07-31', counterpartyRef: 'fs_card1',
      }),
      expect.objectContaining({ direction: 'outbound', recordType: 'settlement', grossAmountCents: 3_000, feeCents: 0 }),
      expect.objectContaining({ direction: 'outbound', recordType: 'chargeback', grossAmountCents: 2_000 }),
    ]);
  });

  it('a sale whose net + fee ≠ gross is FileUnparsable — never a silently adjusted record', () => {
    expect(() => cardParser.parse(cardFile([cardRow({ net: '9999' })]))).toThrow(FileUnparsable);
  });

  it('trailer disagreement is FileTruncated', () => {
    expect(() => cardParser.parse(cardFile([cardRow()], 'T,1,10000,0,0,0,10000'))).toThrow(FileTruncated);
    expect(() => cardParser.parse(cardFile([cardRow()], 'T,2,10000,0,0,315,9685'))).toThrow(FileTruncated);
  });

  it('a PAN-like funding source is dropped from record and raw', () => {
    const parsed = cardParser.parse(cardFile([cardRow({ fs: '4242 4242 4242 4242' })]));
    expect(parsed.records[0]?.counterpartyRef).toBeUndefined();
    expect(JSON.stringify(parsed.records[0]?.raw)).not.toContain('4242 4242');
  });
});
