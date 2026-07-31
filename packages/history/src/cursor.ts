/**
 * Split 09 §6.4 — the search_after cursor. Unsigned by design: it carries no secret, and
 * every request re-authorizes against the principal's own wallet. Upgrade trigger: the day
 * it carries a wallet_id or any field the server does not re-derive, it must be signed.
 */
import { createHash } from 'node:crypto';
import { AppError } from '@app/core';
import type { HistoryFilters } from './types.ts';

export interface CursorPayload {
  readonly v: 1;
  readonly t: string;
  readonly i: string;
  readonly f: string;
}

export class InvalidCursorError extends AppError {
  constructor() {
    super({ code: 'invalid_cursor', httpStatus: 400, message: 'the cursor is not valid' });
  }
}

/** Stable stringify: sorted keys, undefined dropped — the fingerprint's whole contract. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function filterFingerprint(filters: HistoryFilters): string {
  return createHash('sha256').update(canonicalJson(filters)).digest('hex').slice(0, 16);
}

export function encodeCursor(p: CursorPayload): string {
  return Buffer.from(JSON.stringify(p), 'utf8').toString('base64url');
}

export function decodeCursor(s: string): CursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError();
  }
  const p = parsed as Partial<CursorPayload>;
  if (
    p === null ||
    typeof p !== 'object' ||
    p.v !== 1 ||
    typeof p.t !== 'string' ||
    Number.isNaN(Date.parse(p.t)) ||
    typeof p.i !== 'string' ||
    typeof p.f !== 'string'
  ) {
    throw new InvalidCursorError();
  }
  return { v: 1, t: p.t, i: p.i, f: p.f };
}
