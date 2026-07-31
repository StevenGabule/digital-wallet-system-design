/**
 * Split 04 §6.6 — `X-Rail-Signature: t=<unixSeconds>,v1=<hex>`,
 * hex = HMAC-SHA256(secret, `${t}.${rawBody}`). Tolerance 300 s measured on the RAIL clock,
 * not wall time — a test that advances 60 days must still produce a valid signature.
 * 05 imports this instead of writing its own; that is the entire reason it is exported.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { RailClock } from './clock.ts';

export const RAIL_SIGNATURE_TOLERANCE_SEC = 300;

export async function verifyRailSignature(
  rawBody: Buffer,
  header: string,
  secret: string,
  clock: RailClock,
): Promise<{ ok: true } | { ok: false; reason: 'malformed' | 'stale' | 'mismatch' }> {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  if (match === null) return { ok: false, reason: 'malformed' };
  const t = Number(match[1]);
  const provided = Buffer.from(match[2] as string, 'hex');

  const nowSec = Math.floor((await clock.now()).getTime() / 1000);
  if (Math.abs(nowSec - t) > RAIL_SIGNATURE_TOLERANCE_SEC) return { ok: false, reason: 'stale' };

  const expected = createHmac('sha256', secret)
    .update(`${t}.`)
    .update(rawBody)
    .digest();
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true };
}
