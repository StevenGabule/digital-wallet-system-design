import { createHmac, timingSafeEqual } from 'node:crypto';
import { getConfig } from '@app/config';
import { InvalidQrPayloadError } from './errors.ts';

/**
 * §6.8. A payload CONTRACT, not a scanner (X8). 02 defines and verifies it; `mintP2pQr` ships
 * for tests and for whatever client exists later.
 *
 *   wlt1.<base64url(payload)>.<base64url(HMAC-SHA256(secret, "wlt1." + base64url(payload)))>
 *
 * Signing is not decoration. An unsigned QR is a text field the caller fills in, and
 * "scan this code to pay @jane" becomes "scan this code to pay whoever typed the code".
 */
const PREFIX = 'wlt1.';

export interface P2pQrPayload {
  v: 1;
  t: 'p2p';
  h: string;
  a?: number;
  exp?: number;
  n?: string;
}

function sign(signingInput: string): string {
  return createHmac('sha256', getConfig().qr.signingSecret).update(signingInput).digest('base64url');
}

export function mintP2pQr(payload: P2pQrPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${PREFIX}${body}.${sign(`${PREFIX}${body}`)}`;
}

/**
 * Verification order is §6.8's, and every failure is the SAME error with no detail in the
 * body: which check failed is an oracle. `nowSeconds` comes from the caller so the expiry
 * check can use the database clock (§3.1) rather than this process's.
 */
export function verifyP2pQr(token: string, nowSeconds: number): P2pQrPayload {
  if (!token.startsWith(PREFIX)) throw new InvalidQrPayloadError();

  const rest = token.slice(PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot < 0) throw new InvalidQrPayloadError();
  const body = rest.slice(0, dot);
  const signature = rest.slice(dot + 1);

  const expected = Buffer.from(sign(`${PREFIX}${body}`), 'base64url');
  const presented = Buffer.from(signature, 'base64url');
  // Constant time, and length-checked first because timingSafeEqual throws on a mismatch.
  // Canonical-spelling check for the same reason @app/auth's verifyToken has one: base64url
  // padding bits let several strings decode alike.
  if (presented.length !== expected.length) throw new InvalidQrPayloadError();
  if (presented.toString('base64url') !== signature) throw new InvalidQrPayloadError();
  if (!timingSafeEqual(presented, expected)) throw new InvalidQrPayloadError();

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidQrPayloadError();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InvalidQrPayloadError();
  }

  const { v, t, h, a, exp, n } = parsed as Record<string, unknown>;
  if (v !== 1) throw new InvalidQrPayloadError();
  // `t === 'mch'` belongs to 07. 02 REJECTS it rather than guessing what a merchant QR means.
  if (t !== 'p2p') throw new InvalidQrPayloadError();
  if (typeof h !== 'string' || h.length === 0) throw new InvalidQrPayloadError();
  if (a !== undefined && (!Number.isSafeInteger(a) || (a as number) <= 0)) {
    throw new InvalidQrPayloadError();
  }
  if (exp !== undefined) {
    if (!Number.isSafeInteger(exp)) throw new InvalidQrPayloadError();
    if ((exp as number) <= nowSeconds) throw new InvalidQrPayloadError();
  }
  if (n !== undefined && typeof n !== 'string') throw new InvalidQrPayloadError();

  return {
    v: 1,
    t: 'p2p',
    h,
    ...(a !== undefined ? { a: a as number } : {}),
    ...(exp !== undefined ? { exp: exp as number } : {}),
    ...(n !== undefined ? { n: n as string } : {}),
  };
}
