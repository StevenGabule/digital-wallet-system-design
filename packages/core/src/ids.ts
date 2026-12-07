import { randomBytes } from 'node:crypto';

/**
 * `usr` is the §12.1 addition to the base spec's union; the `users` table lands in
 * section 05, the prefix lands here.
 *
 * `ref` and `led` are split 02's (its spec §3.1 names `ref_*` and `led_*` as ids "generated
 * by 01's ID helper", but the original union omitted both). `ref_` is the caller-chosen
 * causality key a posting is keyed on and `led_` is a ledger entry; both are CHECK-enforced
 * by `ledger_entries`, so the prefix has to exist here or every posting hand-rolls its ids
 * and the shared grammar stops being shared.
 */
export const ID_PREFIXES = [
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
  // Split 03 (spec §3): KYC documents, reviews, screenings, AML cases, beneficial owners.
  'kyd',
  'kyr',
  'scr',
  'aml',
  'kyo',
  // Split 07: payment intents, refunds (rfd — 02 owns ref_), wallet QR tokens, payouts.
  'pi',
  'rfd',
  'qrt',
  'pyo',
  // Split 08: bill splits ('req' for money requests was in the seed registry already).
  'spl',
  // Split 09: statement jobs, reindex jobs.
  'stm',
  'rix',
  // Split 10: reversal requests, freezes, suspense positions, evidence, agents.
  'rvr',
  'frz',
  'spn',
  'evd',
  'agt',
  // Split 11: recon files, runs, records, expectations, breaks, resolutions, drift
  // runs, drift findings. Settlement/suspense ledger refs are DERIVED 'rcn_<24hex>'
  // (spec §6.4), deliberately NOT newId-mintable.
  'rcf',
  'rcr',
  'rrd',
  'exp',
  'brk',
  'rrs',
  'drf',
  'dfn',
  // Split 14 (plan D2): cards, issuing authorizations, posted issuing card transactions.
  'crd',
  'iau',
  'ict',
  // Split 16 (plan D3): issuer chargebacks.
  'icb',
] as const;

export type IdPrefix = (typeof ID_PREFIXES)[number];

/** Crockford base32, lowercase: no i, l, o or u. */
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const ID_BYTES = 10; // 80 bits -> exactly 16 base32 characters, no padding
const ID_LENGTH = 16;
// Written out rather than interpolated from ALPHABET: a '-', '^' or ']' added to the
// alphabet later would silently change the character class instead of failing.
const BODY_RE = /^[0-9abcdefghjkmnpqrstvwxyz]{16}$/;

function encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET.charAt((value >>> bits) & 31);
    }
  }
  return out;
}

export function newId<P extends IdPrefix>(prefix: P): `${P}_${string}` {
  return `${prefix}_${encode(randomBytes(ID_BYTES))}`;
}

export function isId<P extends IdPrefix>(prefix: P, v: unknown): v is `${P}_${string}` {
  if (typeof v !== 'string') return false;
  const head = `${prefix}_`;
  if (!v.startsWith(head)) return false;
  return BODY_RE.test(v.slice(head.length));
}
