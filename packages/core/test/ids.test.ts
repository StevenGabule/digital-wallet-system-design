import { describe, expect, it } from 'vitest';
import { ID_PREFIXES, type IdPrefix, isId, newId } from '../src/index.ts';

/**
 * Deliberately a hand-written duplicate of `ID_PREFIXES`, unlike the derived lists elsewhere
 * in this repo. The union is a cross-split contract — an id prefix is CHECK-enforced in SQL
 * in at least three splits — so this is a change detector: removing or renaming a prefix must
 * fail a test, not silently succeed. Deriving it would compare the source to itself and prove
 * nothing.
 *
 * `ref` and `led` are split 02's additions (its §3.1).
 */
const ALL: readonly IdPrefix[] = [
  'wal',
  'txn',
  'acc',
  'fs',
  'mer',
  'dsp',
  'hld',
  'sag',
  'req',
  'evt',
  'hw',
  'usr',
  'ref',
  'led',
  // Split 03: documents, reviews, screenings, AML cases, beneficial owners.
  'kyd',
  'kyr',
  'scr',
  'aml',
  'kyo',
  // Split 07.
  'pi',
  'rfd',
  'qrt',
  'pyo',
  // Split 08: bill splits.
  'spl',
  // Split 09.
  'stm',
  'rix',
  // Split 10.
  'rvr',
  'frz',
  'spn',
  'evd',
  'agt',
  // Split 11: recon files/runs/records, expectations, breaks, resolutions, drift.
  'rcf',
  'rcr',
  'rrd',
  'exp',
  'brk',
  'rrs',
  'drf',
  'dfn',
  // Split 14: cards, issuing authorizations, posted issuing card transactions.
  'crd',
  'iau',
  'ict',
  // Split 16: issuer chargebacks.
  'icb',
];

describe('newId / isId', () => {
  it('exports every prefix in the pinned union, including usr and hw', () => {
    expect([...ID_PREFIXES].sort()).toEqual([...ALL].sort());
  });

  it.each(ALL)('round-trips for prefix %s', (p) => {
    const id = newId(p);
    expect(id.startsWith(`${p}_`)).toBe(true);
    expect(isId(p, id)).toBe(true);
  });

  it('renders exactly 16 lowercase Crockford base32 characters after the underscore', () => {
    const id = newId('txn');
    const body = id.slice('txn_'.length);
    expect(body).toHaveLength(16);
    expect(body).toMatch(/^[0-9abcdefghjkmnpqrstvwxyz]{16}$/);
  });

  it('isId rejects the wrong prefix, wrong length, wrong alphabet and non-strings', () => {
    const id = newId('wal');
    expect(isId('txn', id)).toBe(false);
    expect(isId('wal', 'wal_short')).toBe(false);
    expect(isId('wal', `wal_${'x'.repeat(17)}`)).toBe(false);
    // i, l, o, u are excluded from the Crockford alphabet.
    expect(isId('wal', `wal_iiiiiiiiiiiiiiii`)).toBe(false);
    expect(isId('wal', `wal_AAAAAAAAAAAAAAAA`)).toBe(false);
    expect(isId('wal', 123)).toBe(false);
    expect(isId('wal', null)).toBe(false);
    expect(isId('wal', undefined)).toBe(false);
    expect(isId('wal', {})).toBe(false);
  });

  it('does not confuse a prefix with another prefix that shares a leading substring', () => {
    // 'hw' vs a hypothetical 'h' — the underscore is part of the match.
    expect(isId('hw', newId('hld'))).toBe(false);
  });

  it('generates 100k unique ids', () => {
    const n = 100_000;
    const seen = new Set<string>();
    for (let i = 0; i < n; i++) seen.add(newId('evt'));
    expect(seen.size).toBe(n);
  });
});
