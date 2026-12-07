/**
 * 04's PAN filter as a pure function. The card webhook scans its raw bytes AND its parsed
 * values (14 plan V8); these pin why both are needed, and that a reported path never carries
 * the PAN it reports.
 */
import { describe, expect, it } from 'vitest';
import { containsLuhnValidPan, findPanPath } from '../src/pan-guard.ts';

const PAN = '4111111111111111'; // the classic Luhn-valid test number

describe('findPanPath', () => {
  it('reports the path of a PAN in a nested value, never the value itself', () => {
    expect(findPanPath({ merchant: { name: `SHOP ${PAN}` } })).toBe('merchant.name');
    expect(findPanPath({ lines: [{ memo: 'ok' }, { memo: PAN }] }, 'body')).toBe('body.lines[1].memo');
  });

  it('catches a PAN the raw bytes hide behind a JSON escape', () => {
    // "\u0034" is "4": the raw text holds the run 0034111…, which fails Luhn; JSON.parse
    // hands back the PAN itself.
    const raw = `{"merchantName":"\\u0034${PAN.slice(1)}"}`;
    expect(containsLuhnValidPan(raw)).toBe(false);
    expect(findPanPath(JSON.parse(raw))).toBe('merchantName');
  });

  it('catches a PAN written as a JSON number in exponent form', () => {
    const raw = '{"amount":4.111111111111111e15}';
    expect(containsLuhnValidPan(raw)).toBe(false);
    expect(findPanPath(JSON.parse(raw))).toBe('amount');
  });

  it('scans object keys, and a PAN-bearing key never becomes part of the reported path', () => {
    expect(findPanPath({ meta: { [PAN]: 'x' } })).toBe('meta.(key)');
    // The key is checked before its value is walked: the value's path would be the key itself.
    expect(findPanPath({ [PAN]: PAN }, 'body')).toBe('body.(key)');
  });

  it('passes ids, timestamps, cents, MCCs and tokens', () => {
    expect(
      findPanPath({
        eventId: 'nev_p00000001',
        at: '2026-12-07T01:18:35.123Z',
        amountCents: 150_000,
        mcc: '5411',
        token: 'ictok_abcdefgh12345678',
      }),
    ).toBeUndefined();
  });
});
