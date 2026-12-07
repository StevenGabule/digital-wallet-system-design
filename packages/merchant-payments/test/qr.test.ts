/** §9 items 46–49 — the codec: tamper, unknown kid, the ±30 s skew window, payload hygiene. */
import { beforeAll, describe, expect, it } from 'vitest';
import { disposeConfig, initConfig } from '@app/config';
import {
  mintCustomerToken,
  mintMerchantDynamic,
  mintMerchantStatic,
  verifyQr,
} from '../src/qr.ts';

beforeAll(async () => {
  await disposeConfig();
  await initConfig({
    DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:55433/wallet',
    AUTH_JWT_SECRET: 'x'.repeat(32),
    QR_SIGNING_SECRET: 'qr-test-secret-0123456789abcdefgh',
    KYC_FINGERPRINT_KEY: 'x'.repeat(32),
    RAIL_WEBHOOK_SECRET: 'x'.repeat(32),
    CARD_ISSUING_WEBHOOK_SECRET: 'x'.repeat(32),
  });
});

describe('the QR codec (§6.4)', () => {
  it('round-trips all three payload types', () => {
    const mps = verifyQr(mintMerchantStatic('mer_abc', 500));
    expect(mps).toMatchObject({ t: 'mps', mid: 'mer_abc', amt: 500 });

    const exp = new Date(Date.now() + 300_000);
    const mpd = verifyQr(
      mintMerchantDynamic({ merchantId: 'mer_abc', intentId: 'pi_x', amountCents: 700, expiresAt: exp }),
    );
    expect(mpd).toMatchObject({ t: 'mpd', mid: 'mer_abc', pi: 'pi_x', amt: 700 });

    const cpm = verifyQr(
      mintCustomerToken({ jti: 'qrt_x', maxAmountCents: 2_000, expiresAt: exp }),
    );
    expect(cpm).toMatchObject({ t: 'cpm', jti: 'qrt_x', max: 2_000 });
  });

  it('a tampered mid fails signature verification', () => {
    const token = mintMerchantStatic('mer_abc');
    const [prefix, body, sig] = token.split('.') as [string, string, string];
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { mid: string };
    payload.mid = 'mer_evil';
    const forged = `${prefix}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
    expect(() => verifyQr(forged)).toThrow(/not accepted/);
    try {
      verifyQr(forged);
    } catch (e) {
      expect((e as { code: string }).code).toBe('qr_bad_signature');
    }
  });

  it('an unknown kid returns qr_unknown_key_id, not a generic bad-signature', () => {
    const token = mintMerchantStatic('mer_abc');
    const [prefix, body] = token.split('.') as [string, string];
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { kid: string };
    payload.kid = 'k9';
    const rebodied = Buffer.from(JSON.stringify(payload)).toString('base64url');
    try {
      verifyQr(`${prefix}.${rebodied}.AAAA`);
      expect.unreachable();
    } catch (e) {
      expect((e as { code: string }).code).toBe('qr_unknown_key_id');
    }
  });

  it('the ±30 s skew window: accepted at exp+29s, rejected at exp+31s', () => {
    const exp = new Date('2026-08-04T12:00:00Z');
    const token = mintMerchantDynamic({
      merchantId: 'mer_abc',
      intentId: 'pi_x',
      amountCents: 100,
      expiresAt: exp,
    });
    expect(() => verifyQr(token, new Date(exp.getTime() + 29_000))).not.toThrow();
    try {
      verifyQr(token, new Date(exp.getTime() + 31_000));
      expect.unreachable();
    } catch (e) {
      expect((e as { code: string }).code).toBe('qr_expired');
    }
  });

  it('a cpm payload contains no user id, no wallet id, and no handle', () => {
    const token = mintCustomerToken({
      jti: 'qrt_x',
      maxAmountCents: 1_000,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const body = token.split('.')[1] as string;
    const keys = Object.keys(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as object);
    expect(keys.sort()).toEqual(['cur', 'exp', 'jti', 'kid', 'max', 't', 'v']);
  });

  it('garbage and wrong-prefix tokens are qr_malformed', () => {
    for (const bad of ['nope', 'DWP2.a.b', 'DWP1.!!!.sig', 'DWP1.only-two-parts']) {
      try {
        verifyQr(bad);
        expect.unreachable();
      } catch (e) {
        expect((e as { code: string }).code).toBe('qr_malformed');
      }
    }
  });
});
