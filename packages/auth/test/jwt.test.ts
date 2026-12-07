import { createHmac } from 'node:crypto';
import { disposeConfig, getConfig, initConfig } from '@app/config';
import { newId, UnauthenticatedError, ValidationError } from '@app/core';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AUTH_FAILURE_MESSAGE, signToken, verifyToken } from '../src/index.ts';

const ENV: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:55433/wallet',
  AUTH_JWT_SECRET: 'test-secret-that-is-at-least-32-chars',
  QR_SIGNING_SECRET: 'test-secret-that-is-at-least-32-chars',
  KYC_FINGERPRINT_KEY: 'test-secret-that-is-at-least-32-chars',
  RAIL_WEBHOOK_SECRET: 'test-secret-that-is-at-least-32-chars',
  CARD_ISSUING_WEBHOOK_SECRET: 'test-secret-that-is-at-least-32-chars',
  AUTH_ISSUER: 'wallet-test',
};

const USER = newId('usr');

beforeEach(async () => {
  await disposeConfig();
  await initConfig(ENV);
});

afterAll(async () => {
  await disposeConfig();
});

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');

/** Correctly signs whatever header/payload it is given. */
function craft(header: unknown, payload: unknown, secret = ENV.AUTH_JWT_SECRET ?? ''): string {
  const signingInput = `${b64(header)}.${b64(payload)}`;
  const sig = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${sig}`;
}

const nowSec = () => Math.floor(Date.now() / 1000);
const validClaims = (over: Record<string, unknown> = {}) => ({
  sub: USER,
  scope: 'wallet:read',
  iss: 'wallet-test',
  iat: nowSec(),
  exp: nowSec() + 3600,
  ...over,
});

describe('signToken / verifyToken round trip', () => {
  it('returns the Principal', () => {
    const token = signToken({ userId: USER, scopes: ['wallet:read', 'wallet:write'] });
    expect(verifyToken(token)).toEqual({ userId: USER, scopes: ['wallet:read', 'wallet:write'] });
  });

  it('produces three base64url segments with an HS256 header', () => {
    const parts = signToken({ userId: USER, scopes: [] }).split('.');
    expect(parts).toHaveLength(3);
    expect(JSON.parse(Buffer.from(parts[0] ?? '', 'base64url').toString())).toEqual({
      alg: 'HS256',
      typ: 'JWT',
    });
  });

  it('round-trips an empty scope list', () => {
    expect(verifyToken(signToken({ userId: USER, scopes: [] }))).toEqual({
      userId: USER,
      scopes: [],
    });
  });

  it('honours an explicit ttlSec', () => {
    const token = signToken({ userId: USER, scopes: [] }, { ttlSec: 60 });
    const claims = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString(),
    ) as { exp: number; iat: number };
    expect(claims.exp - claims.iat).toBe(60);
  });

  it('takes the issuer from config, and tracks a config change', async () => {
    await disposeConfig();
    await initConfig({ ...ENV, AUTH_ISSUER: 'other-issuer' });
    const token = signToken({ userId: USER, scopes: [] });
    // Config is read per call, not at module load — resetConfig must take effect.
    expect(verifyToken(token).userId).toBe(USER);
    expect(getConfig().auth.issuer).toBe('other-issuer');
  });
});

describe('signToken validates what it mints', () => {
  it('rejects a scope containing whitespace — the scope-injection footgun', () => {
    // 'wallet:read admin' would round-trip as TWO scopes, because the claim is
    // space-delimited. Split 03 will derive scopes from role data.
    expect(() => signToken({ userId: USER, scopes: ['wallet:read admin'] })).toThrow(
      ValidationError,
    );
    expect(() => signToken({ userId: USER, scopes: ['a\tb'] })).toThrow(ValidationError);
  });

  it('rejects an empty scope string', () => {
    expect(() => signToken({ userId: USER, scopes: [''] })).toThrow(ValidationError);
  });

  it('rejects a non-integer or oversized ttlSec', () => {
    // NaN would serialize exp as null and mint a token that ALWAYS 401s, silently.
    expect(() => signToken({ userId: USER, scopes: [] }, { ttlSec: Number.NaN })).toThrow(
      ValidationError,
    );
    expect(() => signToken({ userId: USER, scopes: [] }, { ttlSec: 1.5 })).toThrow(ValidationError);
    expect(() => signToken({ userId: USER, scopes: [] }, { ttlSec: 999_999_999 })).toThrow(
      ValidationError,
    );
  });

  it('sign → verify is faithful for every scope it accepts', () => {
    const scopes = ['wallet:read', 'wallet:write', 'recon:read'];
    expect(verifyToken(signToken({ userId: USER, scopes })).scopes).toEqual(scopes);
  });
});

describe('craft() positive control', () => {
  it('a fully valid crafted token VERIFIES', () => {
    // Without this, every crafted-rejection case below rests on the unverified assumption
    // that craft() reproduces the production signature. If craft ever drifts they would all
    // still pass — while actually failing at the signature step, leaving the iss/exp/sub
    // checks they are named for completely unexercised.
    expect(verifyToken(craft({ alg: 'HS256', typ: 'JWT' }, validClaims()))).toEqual({
      userId: USER,
      scopes: ['wallet:read'],
    });
  });
});

describe('verifyToken rejects', () => {
  const expectUnauthenticated = (fn: () => unknown): void => {
    try {
      fn();
      expect.unreachable('expected UnauthenticatedError');
    } catch (e) {
      expect(e).toBeInstanceOf(UnauthenticatedError);
      expect((e as UnauthenticatedError).httpStatus).toBe(401);
      expect((e as UnauthenticatedError).code).toBe('unauthenticated');
    }
  };

  it('an expired token (beyond the 30 s skew)', () => {
    expectUnauthenticated(() => verifyToken(signToken({ userId: USER, scopes: [] }, { ttlSec: -120 })));
  });

  it('accepts a token expired by LESS than the skew', () => {
    // exp + skew > now, so a token 10 s past expiry is still valid at a 30 s skew.
    expect(getConfig().auth.clockSkewSec).toBe(30);
    expect(verifyToken(signToken({ userId: USER, scopes: [] }, { ttlSec: -10 })).userId).toBe(USER);
  });

  it('a wrong issuer', () => {
    expectUnauthenticated(() =>
      verifyToken(craft({ alg: 'HS256', typ: 'JWT' }, validClaims({ iss: 'evil' }))),
    );
  });

  it('a tampered payload with the original signature', () => {
    const token = signToken({ userId: USER, scopes: ['wallet:read'] });
    const [h, , s] = token.split('.');
    const forged = b64(validClaims({ scope: 'wallet:read wallet:write support:write' }));
    expectUnauthenticated(() => verifyToken(`${h}.${forged}.${s}`));
  });

  it('alg: none with an empty signature', () => {
    const signingInput = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(validClaims())}`;
    expectUnauthenticated(() => verifyToken(`${signingInput}.`));
  });

  it('an RS256-shaped header over an HMAC body (alg confusion)', () => {
    // verifyToken never reads `alg` and always recomputes the HMAC over the PRESENTED
    // header.payload, so swapping the header invalidates the signature by construction.
    const token = signToken({ userId: USER, scopes: [] });
    const [, p, s] = token.split('.');
    expectUnauthenticated(() => verifyToken(`${b64({ alg: 'RS256', typ: 'JWT' })}.${p}.${s}`));
  });

  it('a token signed with a different secret', () => {
    expectUnauthenticated(() =>
      verifyToken(craft({ alg: 'HS256', typ: 'JWT' }, validClaims(), 'a-different-secret-32-chars-long!!')),
    );
  });

  it.each([
    ['an uppercase prefix', 'USR_abcdefghijklmnop'],
    ['a too-short body', 'usr_abc'],
    ['a too-long body', 'usr_abcdefghijklmnopq'],
    ['a # that would collide the idempotency pk namespace', 'usr_abcdefghijklmn#p'],
    ['a 4-char prefix', 'user_abcdefghijklmnop'],
    ['a 1-char prefix', 'u_abcdefghijklmnopqr'],
    ['no underscore', 'usrabcdefghijklmnopq'],
    ['an empty sub', ''],
  ])('a bad sub — %s (§12.16)', (_label, sub) => {
    expectUnauthenticated(() => verifyToken(craft({ alg: 'HS256', typ: 'JWT' }, validClaims({ sub }))));
  });

  it.each([
    ['not three segments', 'a.b'],
    ['four segments', 'a.b.c.d'],
    ['an empty string', ''],
    ['non-base64url garbage', '!!!.???.***'],
    ['a non-JSON payload', `${b64({ alg: 'HS256' })}.bm90LWpzb24.sig`],
    ['a JSON array payload', craft({ alg: 'HS256' }, [1, 2, 3])],
    ['a JSON string payload', craft({ alg: 'HS256' }, 'nope')],
    ['a null payload', craft({ alg: 'HS256' }, null)],
    ['a signature of the wrong length', `${b64({ alg: 'HS256' })}.${b64(validClaims())}.c2hvcnQ`],
  ])('malformed input — %s, never an uncaught SyntaxError', (_label, token) => {
    expectUnauthenticated(() => verifyToken(token));
  });

  it.each([
    ['a missing exp', validClaims({ exp: undefined })],
    ['a non-numeric exp', validClaims({ exp: 'soon' })],
    ['a missing iss', validClaims({ iss: undefined })],
    ['a missing sub', validClaims({ sub: undefined })],
    ['a non-string scope', validClaims({ scope: 42 })],
  ])('a bad claim — %s', (_label, claims) => {
    expectUnauthenticated(() => verifyToken(craft({ alg: 'HS256', typ: 'JWT' }, claims)));
  });

  it('a CORRECTLY SIGNED non-JSON payload — never an uncaught SyntaxError', () => {
    // The malformed cases above all die at the signature length guard, so JSON.parse never
    // actually throws in them. This one is signed properly and must still be a 401.
    const h = b64({ alg: 'HS256', typ: 'JWT' });
    const p = Buffer.from('not-json-at-all', 'utf8').toString('base64url');
    const sig = createHmac('sha256', ENV.AUTH_JWT_SECRET ?? '')
      .update(`${h}.${p}`)
      .digest('base64url');
    expectUnauthenticated(() => verifyToken(`${h}.${p}.${sig}`));
  });

  it('rejects EVERY final-character alias of a valid signature', () => {
    // The original spelling of this case mutated the last character to 'A' or 'B' and so
    // only exercised the alias when a signature happened to end in 'A' — about one run in
    // 64, which is why it read as flaky. It was not flaky; it was an intermittent probe of a
    // real hole (verifyToken compared decoded BYTES, and four spellings decode alike).
    //
    // Deterministic version: for the signature we actually have, try all three aliases of
    // its final character. 32 bytes is 43 base64url chars, so that character carries 4
    // significant bits and 2 padding bits — indices L..L+3 decode identically.
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const token = signToken({ userId: USER, scopes: [] });
    const [h, p, s] = token.split('.');
    const sig = s ?? '';
    const last = ALPHABET.indexOf(sig.slice(42));
    expect(last).toBeGreaterThanOrEqual(0);

    const canonical = last - (last % 4);
    let aliasesTried = 0;
    for (let i = canonical; i < canonical + 4; i += 1) {
      const alias = sig.slice(0, 42) + ALPHABET[i];
      if (alias === sig) continue;
      // Same bytes, different string. Byte comparison alone accepts all of these.
      expect(Buffer.from(alias, 'base64url').equals(Buffer.from(sig, 'base64url'))).toBe(true);
      expectUnauthenticated(() => verifyToken(`${h}.${p}.${alias}`));
      aliasesTried += 1;
    }
    expect(aliasesTried, 'no alias was exercised — the test proved nothing').toBe(3);
  });

  it.each([
    ['a padded signature', (s: string) => `${s}=`],
    ['a standard-alphabet signature', (s: string) => s.replaceAll('-', '+').replaceAll('_', '/')],
    ['a signature with embedded whitespace', (s: string) => `${s.slice(0, 20)} ${s.slice(20)}`],
  ])('a non-canonical signature spelling — %s', (_label, mutate) => {
    // base64url is NOT canonical: the 43rd character carries only 2 significant bits, and
    // Node's decoder also accepts padding, the +/ alphabet and whitespace. Accepting these
    // aliases would give one bearer token many spellings, defeating anything that keys on
    // the raw string (revocation list, replay cache, per-token rate limit).
    const token = signToken({ userId: USER, scopes: [] });
    const [h, p, s] = token.split('.');
    const mutated = mutate(s ?? '');
    if (mutated === s) return; // nothing to test for this token
    expectUnauthenticated(() => verifyToken(`${h}.${p}.${mutated}`));
  });

  it('a __proto__ payload does not pollute and does not authenticate', () => {
    const polluted = craft({ alg: 'HS256', typ: 'JWT' }, {
      __proto__: { sub: USER, iss: 'wallet-test', exp: nowSec() + 3600 },
    });
    expectUnauthenticated(() => verifyToken(polluted));
    expect(({} as Record<string, unknown>).sub).toBeUndefined();
  });

  it('a sub with a trailing newline (the classic anchor bug)', () => {
    expectUnauthenticated(() =>
      verifyToken(craft({ alg: 'HS256', typ: 'JWT' }, validClaims({ sub: `${USER}\n` }))),
    );
  });

  it('EVERY failure path uses the same constant message', () => {
    const paths: (() => unknown)[] = [
      () => verifyToken('not.a.token'),
      () => verifyToken(craft({ alg: 'HS256' }, validClaims({ iss: 'evil' }))),
      () => verifyToken(craft({ alg: 'HS256' }, validClaims({ sub: 'BAD' }))),
      () => verifyToken(craft({ alg: 'HS256' }, validClaims({ exp: 1 }))),
      () => verifyToken(signToken({ userId: USER, scopes: [] }, { ttlSec: -120 })),
    ];
    for (const p of paths) {
      try {
        p();
        expect.unreachable();
      } catch (e) {
        // A differing message would let a caller distinguish "bad signature" from "bad claim".
        expect((e as Error).message).toBe(AUTH_FAILURE_MESSAGE);
      }
    }
  });

  it('never echoes token contents into the client-visible message', () => {
    const secretish = 'usr_aaaaaaaaaaaaaaaa';
    try {
      verifyToken(craft({ alg: 'HS256', typ: 'JWT' }, validClaims({ iss: secretish })));
      expect.unreachable();
    } catch (e) {
      // An AppError message is client-visible by definition.
      expect((e as Error).message).not.toContain(secretish);
      expect((e as Error).message).not.toContain('wallet-test');
    }
  });
});
