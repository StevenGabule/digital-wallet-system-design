import { createHmac, timingSafeEqual } from 'node:crypto';
import { getConfig } from '@app/config';
import { UnauthenticatedError, ValidationError } from '@app/core';

export interface Principal {
  userId: string;
  scopes: string[];
}

/**
 * §12.16, pinned byte-for-byte. Rejected here so a malformed subject can never reach an
 * idempotency `pk`, whose namespace is `"{userId}#{key}"` — a `#` in the sub would collide it.
 *
 * NOTE, deliberate divergence: this is LOOSER than `@app/core`'s id grammar, which is
 * Crockford base32 (no i, l, o, u) with a closed prefix list. The spec pins this regex, so a
 * consumer that needs the stricter check should call `isId('usr', principal.userId)` rather
 * than assume the two agree.
 */
const SUB_RE = /^[a-z]{2,3}_[0-9a-z]{16}$/;

/**
 * An HMAC-SHA256 signature is 32 bytes = exactly 43 base64url characters. Enforced BEFORE
 * decoding, because `Buffer.from(s, 'base64url')` accepts `=` padding, the `+`/`/` alphabet
 * and embedded whitespace.
 *
 * THIS REGEX ALONE IS NOT ENOUGH, and an earlier version of this comment claimed otherwise.
 * It constrains the alphabet and the length; it cannot constrain the *padding bits* in the
 * final character, so the four-spellings problem it describes survived it. See the canonical
 * re-encode check in `verifyToken`, which is what actually closes that hole.
 */
const SIGNATURE_RE = /^[A-Za-z0-9_-]{43}$/;

/** Unpinned by spec; short and sane. Split 03 sets its own when it owns issuance. */
const DEFAULT_TTL_SEC = 3600;
const MAX_TTL_SEC = 86_400;

const HEADER = { alg: 'HS256', typ: 'JWT' } as const;

/**
 * Every failure path throws THIS, with one constant message. An `AppError` message is
 * client-visible by definition — never echo token contents or which check failed, and never
 * let the message differ between "bad signature" and "bad claim".
 */
export const AUTH_FAILURE_MESSAGE = 'the request could not be authenticated';

function reject(): never {
  throw new UnauthenticatedError(AUTH_FAILURE_MESSAGE);
}

const encode = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');

/**
 * HS256 only, `node:crypto`, no JWT library.
 *
 * THE HEADER'S `alg` IS NEVER READ. The HMAC is always recomputed over the *presented*
 * `header.payload`, which closes `alg: none` and RS256 confusion by construction rather than
 * by a check that could be forgotten.
 *
 * Simplification, recorded: symmetric key, no JWKS. Upgrade trigger — the first real identity
 * provider; this swaps to `jose` behind the same signature.
 */
export function verifyToken(token: string): Principal {
  // One read, so the secret, issuer and skew used for a single token are provably from one
  // Config generation even if resetConfig runs concurrently.
  const { jwtSecret, issuer, clockSkewSec } = getConfig().auth;

  const parts = token.split('.');
  if (parts.length !== 3) reject();
  const [header, payload, signature] = parts;
  if (header === undefined || payload === undefined || signature === undefined) reject();

  if (!SIGNATURE_RE.test(signature)) reject();
  const expected = createHmac('sha256', jwtSecret).update(`${header}.${payload}`).digest();
  const presented = Buffer.from(signature, 'base64url');
  // timingSafeEqual throws on a length mismatch, and an unequal length is itself a 401.
  if (presented.length !== expected.length) reject();

  /**
   * CANONICAL SPELLING. 32 bytes is 43 base64url characters: 42 × 6 = 252 bits, so the final
   * character carries 4 significant bits and 2 PADDING bits. Node's decoder ignores the
   * padding, so the four strings whose final character sits at indices L, L+1, L+2, L+3
   * decode to byte-identical digests and every one of them passes `timingSafeEqual`.
   * `SIGNATURE_RE` constrains alphabet and length only, so all four sail through it.
   *
   * One bearer token with four spellings defeats anything keyed on the raw token string: a
   * revocation list, a replay cache, a per-token rate limit. Re-encoding the decoded bytes
   * and demanding an exact match pins the token to exactly one string.
   *
   * Found by `jwt.test.ts`'s non-canonical-spelling case, which mutated the final character
   * to 'A'/'B' and so only exposed this when a signature happened to end in 'A' — about one
   * run in 64. It read as flaky; it was an intermittent probe of a real hole.
   */
  if (presented.toString('base64url') !== signature) reject();

  if (!timingSafeEqual(presented, expected)) reject();

  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    // A correctly-signed but non-JSON payload must be a 401, never an uncaught SyntaxError
    // escaping as a 500.
    reject();
  }
  if (typeof claims !== 'object' || claims === null || Array.isArray(claims)) reject();
  const { sub, scope, iss, exp } = claims as Record<string, unknown>;

  if (typeof iss !== 'string' || iss !== issuer) reject();

  // Only `exp` and `iss` are verified per spec — no nbf/iat checks.
  if (typeof exp !== 'number' || !Number.isFinite(exp)) reject();
  if (exp + clockSkewSec <= Math.floor(Date.now() / 1000)) reject();

  if (typeof sub !== 'string' || !SUB_RE.test(sub)) reject();
  if (scope !== undefined && typeof scope !== 'string') reject();

  return { userId: sub, scopes: scope !== undefined && scope !== '' ? scope.split(' ') : [] };
}

/**
 * The system's ONLY token issuer (§12.1/R8). No `POST /v1/sessions` ships in 01: there is no
 * credential store until split 03, and an endpoint minting tokens for whoever asks is auth
 * theater. Split 03 decides the login flow on top of this primitive.
 *
 * Validates what it mints. The `scope` claim is space-delimited, so a scope string that
 * itself contains whitespace would round-trip as TWO scopes — scope injection through a
 * separator the issuer never checked. Split 03 will derive scopes from role data, so this
 * has to be closed at the mint, not discovered at the verify.
 */
export function signToken(p: Principal, opts?: { ttlSec?: number }): string {
  for (const s of p.scopes) {
    if (s === '' || /\s/.test(s)) {
      throw new ValidationError('a scope may not be empty or contain whitespace');
    }
  }
  const ttlSec = opts?.ttlSec ?? DEFAULT_TTL_SEC;
  // A NaN ttl would serialize `exp` as null and mint a token that ALWAYS 401s, with no
  // signal at issue time.
  if (!Number.isInteger(ttlSec) || ttlSec > MAX_TTL_SEC) {
    throw new ValidationError(`ttlSec must be an integer no greater than ${MAX_TTL_SEC}`);
  }

  const { jwtSecret, issuer } = getConfig().auth;
  const iat = Math.floor(Date.now() / 1000);
  const signingInput = `${encode(HEADER)}.${encode({
    sub: p.userId,
    scope: p.scopes.join(' '),
    iss: issuer,
    iat,
    exp: iat + ttlSec,
  })}`;
  const sig = createHmac('sha256', jwtSecret).update(signingInput).digest('base64url');
  return `${signingInput}.${sig}`;
}
