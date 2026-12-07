/**
 * Split 15 §6.1–§6.3, pure: the network's issuer settlement report (rendered by 14's simulator,
 * parsed by 11's pipeline), the line classifier, and the settle legs.
 */
import { renderIssuerSettlementReport, simulatedInterchange, type IssuerSettlementLine } from '@app/cards';
import { describe, expect, it } from 'vitest';
import { classifyIssuingLine, issuingSettleLegs } from '../src/issuing.ts';
import { ISSUER_HEADER, issuerParser } from '../src/parsers.ts';

const DAY = '2026-12-06';
const line = (over: Partial<IssuerSettlementLine> = {}): IssuerSettlementLine => ({
  networkTxnId: 'ncl_0000000000000001',
  type: 'purchase',
  amountCents: 2_500,
  interchangeCents: 37,
  clearedAt: '2026-12-06T14:02:11Z',
  ...over,
});
const text = (lines: IssuerSettlementLine[]): string => renderIssuerSettlementReport(DAY, lines).toString('utf8');
const parse = (t: string) => issuerParser.parse(Buffer.from(t, 'utf8'));
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
  return 'no error';
};

describe('issuer settlement report (§6.1)', () => {
  it('renders and parses round trip: one record per line, the trailer net as the declared total', () => {
    const parsed = issuerParser.parse(renderIssuerSettlementReport(DAY, [
      line(),
      line({ networkTxnId: 'nrf_0000000000000002', type: 'refund', amountCents: 1_000, interchangeCents: 15 }),
    ]));
    expect(parsed.businessDate).toBe(DAY);
    expect(parsed.declaredCount).toBe(2);
    // purchases − refunds − net interchange = 2500 − 1000 − (37 − 15)
    expect(parsed.declaredTotalCents).toBe(1_478);
    expect(parsed.records.map((r) => ({
      ref: r.railReference, direction: r.direction, gross: r.grossAmountCents, fee: r.feeCents,
      net: r.netAmountCents, type: r.recordType, date: r.effectiveDate,
    }))).toEqual([
      { ref: 'ncl_0000000000000001', direction: 'outbound', gross: 2_500, fee: 37, net: 2_463, type: 'settlement', date: DAY },
      { ref: 'nrf_0000000000000002', direction: 'inbound', gross: 1_000, fee: 15, net: 985, type: 'settlement', date: DAY },
    ]);
  });

  it('split 16: chargeback and representment lines round trip, with their own trailer totals', () => {
    const bytes = renderIssuerSettlementReport(DAY, [
      line(),
      line({ networkTxnId: 'nrf_0000000000000002', type: 'refund', amountCents: 1_000, interchangeCents: 15 }),
      line({ networkTxnId: 'cbtxn_aaaaaaaaaaaaaaaa', type: 'chargeback', amountCents: 800, interchangeCents: 12 }),
      line({ networkTxnId: 'nrp_0000000000000004', type: 'representment', amountCents: 300, interchangeCents: 4 }),
    ]);
    const trailer = bytes.toString('utf8').trim().split('\n').at(-1);
    // purchases, refunds, chargebacks, representments, net interchange (37 + 4 − 15 − 12),
    // declared net (2500 + 300 − 1000 − 800 − 14)
    expect(trailer).toBe(`T,${DAY},4,2500,1000,800,300,14,986`);
    const parsed = issuerParser.parse(bytes);
    expect(parsed.declaredTotalCents).toBe(986);
    expect(parsed.records.map((r) => [r.railReference, r.direction, r.recordType, r.feeCents])).toEqual([
      ['ncl_0000000000000001', 'outbound', 'settlement', 37],
      ['nrf_0000000000000002', 'inbound', 'settlement', 15],
      ['cbtxn_aaaaaaaaaaaaaaaa', 'inbound', 'chargeback', 12],
      ['nrp_0000000000000004', 'outbound', 'representment', 4],
    ]);
  });

  it("split 16: 15's 7-field trailer is refused", () => {
    const t = text([line()]);
    const seven = t.replace(`T,${DAY},1,2500,0,0,0,37,2463`, `T,${DAY},1,2500,0,37,2463`);
    expect(seven).not.toBe(t);
    expect(codeOf(() => parse(seven))).toBe('settlement_file_unparsable');
  });

  it('the header the simulator writes is the header the parser expects', () => {
    expect(text([]).split('\n')[0]).toBe(ISSUER_HEADER);
  });

  it('a report with no lines still names its business date, from the trailer', () => {
    const parsed = issuerParser.parse(renderIssuerSettlementReport(DAY, []));
    expect(parsed).toMatchObject({ businessDate: DAY, declaredCount: 0, declaredTotalCents: 0, records: [] });
  });

  it.each([
    ['an unknown header', (t: string) => t.replace('network_txn_id', 'txn'), 'settlement_file_unparsable'],
    ['a short row', (t: string) => t.replace(',USD,', ','), 'settlement_file_unparsable'],
    ['a fee line (network fees are out of v1)', (t: string) => t.replace(',purchase,', ',fee,'), 'settlement_file_unparsable'],
    ['a non-USD line', (t: string) => t.replace(',USD,', ',EUR,'), 'settlement_file_unparsable'],
    ['interchange equal to the amount', (t: string) => t.replace(',2500,37,', ',2500,2500,'), 'settlement_file_unparsable'],
    ['a zero amount', (t: string) => t.replace(',2500,37,', ',0,0,'), 'settlement_file_unparsable'],
    ['a line dated for another day', (t: string) => t.replace(`${DAY},ncl`, '2026-12-05,ncl'), 'settlement_file_unparsable'],
    ['an unparseable cleared_at', (t: string) => t.replace('2026-12-06T14:02:11Z', 'yesterday'), 'settlement_file_unparsable'],
    ['a Luhn-valid card number in any field', (t: string) => t.replace('ncl_0000000000000001', '4111111111111111'), 'settlement_file_unparsable'],
    ['a missing trailer', (t: string) => t.split('\n').filter((l) => !l.startsWith('T,')).join('\n'), 'settlement_file_truncated'],
    ['a trailer count that disagrees', (t: string) => t.replace(`T,${DAY},1,`, `T,${DAY},2,`), 'settlement_file_truncated'],
    ['a trailer total that disagrees', (t: string) => t.replace(`T,${DAY},1,2500,`, `T,${DAY},1,2501,`), 'settlement_file_truncated'],
    ['a trailer net that disagrees', (t: string) => t.replace(/,2463\n$/, ',2464\n'), 'settlement_file_truncated'],
  ])('rejects %s, whole', (_name, mutate, code) => {
    const original = text([line()]);
    const mutated = mutate(original);
    expect(mutated).not.toBe(original); // the mutation must actually bite
    expect(codeOf(() => parse(mutated))).toBe(code);
  });

  it('a digit-heavy network id that is not a card number is a reference, not a PAN', () => {
    const parsed = issuerParser.parse(renderIssuerSettlementReport(DAY, [line({ networkTxnId: '4111111111111112' })]));
    expect(parsed.records[0]?.railReference).toBe('4111111111111112');
    expect(Object.values(parsed.records[0]?.raw ?? {})).not.toContain('4111111111111112');
  });

  it('rejects a report that repeats a network_txn_id: whether cash moved twice is not a guess', () => {
    expect(codeOf(() => issuerParser.parse(renderIssuerSettlementReport(DAY, [line(), line()]))))
      .toBe('settlement_file_unparsable');
  });

  it('simulated interchange is 1.5% rounded down and always leaves a positive net', () => {
    expect(simulatedInterchange(10_000)).toBe(150);
    expect(simulatedInterchange(99)).toBe(1);
    expect(simulatedInterchange(1)).toBe(0);
  });
});

describe('line classification (§6.2)', () => {
  const purchase = { direction: 'outbound' as const, recordType: 'settlement', grossCents: 2_500, interchangeCents: 37 };
  const capture = { id: 'ict_a', kind: 'capture' as const, amountCents: 2_500 };

  it.each([
    ['no movement with that id', purchase, undefined, false, { kind: 'unexplained', reason: 'no_movement' }],
    ['a refund line naming a capture', { ...purchase, direction: 'inbound' as const }, capture, false,
      { kind: 'unexplained', reason: 'kind_mismatch' }],
    ['a purchase line naming a refund', purchase, { ...capture, kind: 'refund' as const }, false,
      { kind: 'unexplained', reason: 'kind_mismatch' }],
    ['a movement the network already settled', purchase, capture, true, { kind: 'unexplained', reason: 'already_settled' }],
    ['equal amounts', purchase, capture, false, { kind: 'matched', movement: capture }],
    ['a force capture', purchase, { ...capture, kind: 'force_capture' as const }, false,
      { kind: 'matched', movement: { ...capture, kind: 'force_capture' } }],
    ['the network taking more', { ...purchase, grossCents: 2_600 }, capture, false,
      { kind: 'mismatch', movement: capture, deltaCents: 100 }],
    ['the network taking less', { ...purchase, grossCents: 2_400 }, capture, false,
      { kind: 'mismatch', movement: capture, deltaCents: -100 }],
    ['a ledger amount at or under the interchange', { ...purchase, grossCents: 5_000, interchangeCents: 75 },
      { ...capture, amountCents: 75 }, false, { kind: 'unexplained', reason: 'mismatch_below_interchange' }],
  ])('%s', (_name, l, movement, settled, expected) => {
    expect(classifyIssuingLine(l, movement, settled)).toEqual(expected);
  });

  // Split 16 (plan D14): the kind is (record_type, direction), since a chargeback is inbound too.
  const chargebackLine = { direction: 'inbound' as const, recordType: 'chargeback', grossCents: 800, interchangeCents: 12 };
  const representmentLine = { direction: 'outbound' as const, recordType: 'representment', grossCents: 300, interchangeCents: 4 };
  const chargeback = { id: 'ict_c', kind: 'chargeback' as const, amountCents: 800 };
  const representment = { id: 'ict_r', kind: 'representment' as const, amountCents: 300 };
  it.each([
    ['a chargeback line naming its chargeback', chargebackLine, chargeback, { kind: 'matched', movement: chargeback }],
    ['a chargeback line naming a refund', chargebackLine, { ...chargeback, kind: 'refund' as const },
      { kind: 'unexplained', reason: 'kind_mismatch' }],
    ['a refund line naming a chargeback', { ...chargebackLine, recordType: 'settlement' }, chargeback,
      { kind: 'unexplained', reason: 'kind_mismatch' }],
    ['a representment line naming its representment', representmentLine, representment,
      { kind: 'matched', movement: representment }],
    ['a representment line naming a capture', representmentLine, { ...representment, kind: 'capture' as const },
      { kind: 'unexplained', reason: 'kind_mismatch' }],
    ['a purchase line naming a representment', { ...representmentLine, recordType: 'settlement' }, representment,
      { kind: 'unexplained', reason: 'kind_mismatch' }],
    ['a chargeback line sent outbound', { ...chargebackLine, direction: 'outbound' as const }, chargeback,
      { kind: 'unexplained', reason: 'kind_mismatch' }],
  ])('split 16: %s', (_name, l, movement, expected) => {
    expect(classifyIssuingLine(l, movement, false)).toEqual(expected);
  });
});

describe('settle legs (§6.3)', () => {
  const sum = (legs: ReturnType<typeof issuingSettleLegs>, d: 'debit' | 'credit') =>
    legs.filter((x) => x.direction === d).reduce((a, x) => a + x.amountCents, 0);

  it('a purchase pays down card_settlement, earns interchange, and records L − I of cash leaving', () => {
    const legs = issuingSettleLegs('outbound', 2_500, 37);
    expect(legs).toEqual([
      { accountId: 'acc_card_settlement_usd', direction: 'debit', amountCents: 2_500 },
      { accountId: 'acc_interchange_revenue_usd', direction: 'credit', amountCents: 37 },
      { accountId: 'acc_payout_clearing_usd', direction: 'credit', amountCents: 2_463 },
    ]);
    expect(sum(legs, 'debit')).toBe(sum(legs, 'credit'));
  });

  it('a refund is the mirror', () => {
    const legs = issuingSettleLegs('inbound', 1_000, 15);
    expect(legs).toEqual([
      { accountId: 'acc_card_settlement_usd', direction: 'credit', amountCents: 1_000 },
      { accountId: 'acc_interchange_revenue_usd', direction: 'debit', amountCents: 15 },
      { accountId: 'acc_payout_clearing_usd', direction: 'debit', amountCents: 985 },
    ]);
    expect(sum(legs, 'debit')).toBe(sum(legs, 'credit'));
  });

  it('zero interchange omits the interchange leg (postEntries refuses a zero leg)', () => {
    expect(issuingSettleLegs('outbound', 1, 0).map((x) => x.accountId))
      .toEqual(['acc_card_settlement_usd', 'acc_payout_clearing_usd']);
  });
});
