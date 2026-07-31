/**
 * Split 04 — 26-character Crockford ids (`fs_…`, `fsv_…`, `rop_…`, `sfl_…`), pinned by the
 * schema CHECKs. 01's `newId` mints 16-char bodies, so this split mints its own; the
 * alphabet matches the CHECKs' `[0-9a-hjkmnp-tv-z]` exactly.
 */
import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const BODY_LENGTH = 26;

export type RailIdPrefix = 'fs' | 'fsv' | 'rop' | 'sfl' | 'evt';

export function railId(prefix: RailIdPrefix): string {
  const bytes = randomBytes(BODY_LENGTH);
  let body = '';
  for (let i = 0; i < BODY_LENGTH; i += 1) {
    body += ALPHABET.charAt((bytes[i] as number) % 32);
  }
  return `${prefix}_${body}`;
}

/** 15-digit NACHA trace: 8-digit ODFI prefix + 7 random digits; the unique index backstops. */
export function traceNumber(odfiRouting: string): string {
  const prefix = odfiRouting.slice(0, 8).padStart(8, '0');
  let digits = '';
  const bytes = randomBytes(7);
  for (let i = 0; i < 7; i += 1) digits += String((bytes[i] as number) % 10);
  return `${prefix}${digits}`;
}

export function networkReferenceId(): string {
  const bytes = randomBytes(12);
  let out = 'nri';
  for (let i = 0; i < 12; i += 1) out += ALPHABET.charAt((bytes[i] as number) % 32);
  return out;
}
