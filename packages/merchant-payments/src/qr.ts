/**
 * Split 07 §6.4 — the QR payload codec. There is no scanner (X8): what ships is the
 * contract, the signature, and the consumption semantics.
 *
 *   DWP1.<base64url(JSON payload)>.<base64url(HMAC-SHA256(key[kid], "DWP1." + b64(payload)))>
 *
 * The signature proves integrity. It cannot prove single use — that is `wallet_qr_tokens`'
 * conditional UPDATE, inside the payment transaction.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getConfig } from '@app/config';
import { AppError, newId } from '@app/core';
import type { Tx } from '@app/db';

export type QrPayload =
  | { v: 1; t: 'mps'; mid: string; amt?: number; cur: 'USD'; kid: string }
  | { v: 1; t: 'mpd'; mid: string; pi: string; amt: number; cur: 'USD'; exp: number; kid: string }
  | { v: 1; t: 'cpm'; jti: string; max: number; cur: 'USD'; exp: number; kid: string };

const PREFIX = 'DWP1';
const SKEW_SEC = 30;
const ACTIVE_KID = 'k1';

/** Key rotation = adding entries here; verification selects by kid (plan §2, recorded). */
function keyFor(kid: string): Buffer | undefined {
  if (kid === ACTIVE_KID) return Buffer.from(getConfig().qr.signingSecret, 'utf8');
  return undefined;
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function sign(payloadB64: string, key: Buffer): string {
  return b64url(createHmac('sha256', key).update(`${PREFIX}.${payloadB64}`).digest());
}

export function mintQr(payload: QrPayload): string {
  const key = keyFor(payload.kid);
  if (key === undefined) throw new Error(`no signing key for kid ${payload.kid}`);
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `${PREFIX}.${body}.${sign(body, key)}`;
}

export function mintMerchantStatic(merchantId: string, amountCents?: number): string {
  return mintQr({
    v: 1,
    t: 'mps',
    mid: merchantId,
    ...(amountCents !== undefined ? { amt: amountCents } : {}),
    cur: 'USD',
    kid: ACTIVE_KID,
  });
}

export function mintMerchantDynamic(args: {
  merchantId: string;
  intentId: string;
  amountCents: number;
  expiresAt: Date;
}): string {
  return mintQr({
    v: 1,
    t: 'mpd',
    mid: args.merchantId,
    pi: args.intentId,
    amt: args.amountCents,
    cur: 'USD',
    exp: Math.floor(args.expiresAt.getTime() / 1000),
    kid: ACTIVE_KID,
  });
}

export function mintCustomerToken(args: {
  jti: string;
  maxAmountCents: number;
  expiresAt: Date;
}): string {
  // No user handle, no wallet id, no PII: a payload can be photographed.
  return mintQr({
    v: 1,
    t: 'cpm',
    jti: args.jti,
    max: args.maxAmountCents,
    cur: 'USD',
    exp: Math.floor(args.expiresAt.getTime() / 1000),
    kid: ACTIVE_KID,
  });
}

function qrError(code: string, httpStatus: number): AppError {
  return new AppError({ code, httpStatus, message: 'the QR payload was not accepted' });
}

/** Verifies prefix, kid, HMAC, version, and exp (±30 s skew). Does NOT check single use. */
export function verifyQr(token: string, now: Date = new Date()): QrPayload {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) throw qrError('qr_malformed', 400);
  const [, body, providedSig] = parts as [string, string, string];

  let payload: QrPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as QrPayload;
  } catch {
    throw qrError('qr_malformed', 400);
  }
  if (payload.v !== 1 || !['mps', 'mpd', 'cpm'].includes(payload.t)) {
    throw qrError('qr_malformed', 400);
  }
  const key = keyFor(payload.kid);
  if (key === undefined) throw qrError('qr_unknown_key_id', 400);

  const expected = Buffer.from(sign(body, key), 'utf8');
  const provided = Buffer.from(providedSig, 'utf8');
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    throw qrError('qr_bad_signature', 400);
  }
  if ('exp' in payload) {
    const nowSec = Math.floor(now.getTime() / 1000);
    if (nowSec > payload.exp + SKEW_SEC) throw qrError('qr_expired', 410);
  }
  return payload;
}

// ── cpm single-use consumption ────────────────────────────────────────────────────────────

export interface WalletQrToken {
  id: string;
  userId: string;
  walletAccountId: string;
  maxAmountCents: number;
}

/** Conditional UPDATE inside the caller's tx: 0 rows means the payment aborts. */
export async function consumeCustomerToken(
  tx: Tx,
  jti: string,
  intentId: string,
): Promise<WalletQrToken> {
  const { rows } = await tx.query<{
    id: string;
    user_id: string;
    wallet_account_id: string;
    max_amount_cents: string;
  }>(
    `UPDATE wallet_qr_tokens
        SET state = 'consumed', consumed_by_intent_id = $2
      WHERE id = $1 AND state = 'active' AND expires_at > now()
      RETURNING id, user_id, wallet_account_id, max_amount_cents::text AS max_amount_cents`,
    [jti, intentId],
  );
  const row = rows[0];
  if (row === undefined) {
    // Distinguish the three refusals for the caller's error table.
    const { rows: existing } = await tx.query<{ state: string; expires_at: Date }>(
      `SELECT state, expires_at FROM wallet_qr_tokens WHERE id = $1`,
      [jti],
    );
    const found = existing[0];
    if (found === undefined) throw qrError('qr_malformed', 400);
    if (found.state === 'consumed') throw qrError('qr_token_consumed', 409);
    if (found.state === 'revoked') throw qrError('qr_token_consumed', 409);
    throw qrError('qr_token_expired', 410);
  }
  return {
    id: row.id,
    userId: row.user_id,
    walletAccountId: row.wallet_account_id,
    maxAmountCents: Number(row.max_amount_cents),
  };
}

export function newQrTokenId(): string {
  return newId('qrt');
}
