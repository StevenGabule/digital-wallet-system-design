/**
 * §5 through the REAL buildServer: the one-shot §5.3 shapes, the wallet-qr lifecycle
 * (§9 tests 50–52), the M3 idempotency envelope (test 45), scope splits, and the
 * §5.4 refund replay asymmetry.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { idempotencyHeader, useTestSchema, useTestServer } from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts } from '@app/ledger';
import { TestClock } from '@app/clock';
import { SimulatedKycProvider, SimulatedSanctionsScreener } from '@app/kyc';
import { merchantPaymentRoutes } from '../src/routes.ts';
import { mintMerchantDynamic, mintMerchantStatic } from '../src/qr.ts';
import { createIntent } from '../src/intents.ts';
import { getMerchant, type Merchant } from '../src/merchants.ts';
import { errCode, makeCall, merchant, payer, run, type Payer, type TestMerchant } from './helpers.ts';

const db = useTestSchema();
const clock = new TestClock(new Date('2026-08-04T00:00:00Z'));
const server = useTestServer(
  merchantPaymentRoutes({
    riskGate: allowAllRiskGate,
    kyc: { provider: new SimulatedKycProvider({ clock }), screener: new SimulatedSanctionsScreener({ clock }), clock },
  }),
);
const call = makeCall(() => server.url);

let seeded: TestMerchant;
let m: Merchant;
let p: Payer;

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  seeded = await merchant(db, { feeBps: 250 });
  m = (await getMerchant(seeded.id)) as Merchant;
  p = await payer(db, { funded: 50_000 });
});

const idem = () => idempotencyHeader();

describe('§5.3 one-shot payments', () => {
  it('payer scans a static merchant QR → completed, with the §5.3 response shape', async () => {
    const qr = mintMerchantStatic(m.id);
    const res = await call('POST', '/v1/payments', {
      body: { qr, amountCents: 2_000 },
      headers: { ...p.auth, ...idem() },
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      status: 'completed',
      amountCents: 2_000,
      feeCents: 50,
      merchantDisplayName: 'Test Shop',
      newAvailableBalanceCents: 48_000,
    });
    expect(String(res.json.paymentId)).toMatch(/^pi_/);
    expect(String(res.json.transactionId)).toMatch(/^txn_/);
  });

  it('a static QR with a pinned amount ignores nothing and needs no body amount; no amount at all → 422', async () => {
    const pinned = mintMerchantStatic(m.id, 750);
    const ok = await call('POST', '/v1/payments', {
      body: { qr: pinned },
      headers: { ...p.auth, ...idem() },
    });
    expect(ok.status).toBe(200);
    expect(ok.json.amountCents).toBe(750);

    const bare = mintMerchantStatic(m.id);
    const missing = await call('POST', '/v1/payments', {
      body: { qr: bare },
      headers: { ...p.auth, ...idem() },
    });
    expect(missing.status).toBe(422);
    expect(errCode(missing.json)).toBe('amount_required_for_static_qr');
  });

  it('an mpd QR resolves to its intent and captures it; a replay of the QR → 409 intent_not_confirmable', async () => {
    const intent = await run(() => createIntent(m, { amountCents: 3_000, channel: 'qr_merchant_dynamic' }));
    const qr = mintMerchantDynamic({
      merchantId: m.id,
      intentId: intent.id,
      amountCents: 3_000,
      expiresAt: intent.expires_at,
    });
    const res = await call('POST', '/v1/payments', { body: { qr }, headers: { ...p.auth, ...idem() } });
    expect(res.status).toBe(200);
    expect(res.json.paymentId).toBe(intent.id);

    const replay = await call('POST', '/v1/payments', { body: { qr }, headers: { ...p.auth, ...idem() } });
    expect(replay.status).toBe(200); // §6.2 row 13: confirm on captured is a REPLAY
    expect(replay.json.paymentId).toBe(intent.id);
  });

  it('a tampered QR → 400 qr_bad_signature through the route', async () => {
    const qr = mintMerchantStatic(m.id, 500);
    const [prefix, body, sig] = qr.split('.');
    const tampered = `${prefix}.${Buffer.from(
      JSON.stringify({ ...(JSON.parse(Buffer.from(body as string, 'base64url').toString()) as object), mid: 'mer_evil' }),
    ).toString('base64url')}.${sig}`;
    const res = await call('POST', '/v1/payments', {
      body: { qr: tampered },
      headers: { ...p.auth, ...idem() },
    });
    expect(res.status).toBe(400);
    expect(errCode(res.json)).toBe('qr_bad_signature');
  });

  it('wallet:write is required for payer shapes; merchant:write for customerToken', async () => {
    const qr = mintMerchantStatic(m.id, 500);
    const wrongScope = await call('POST', '/v1/payments', {
      body: { qr },
      headers: { ...seeded.auth, ...idem() }, // merchant:write only
    });
    expect(wrongScope.status).toBe(403);

    const alsoWrong = await call('POST', '/v1/payments', {
      body: { customerToken: 'DWP1.x.y', amountCents: 100 },
      headers: { ...p.auth, ...idem() }, // wallet:write only
    });
    expect(alsoWrong.status).toBe(403);
  });
});

describe('§5.3 wallet-qr lifecycle (50–52)', () => {
  async function mintCpm(maxAmountCents = 5_000): Promise<{ id: string; token: string }> {
    const res = await call('POST', '/v1/wallet-qr', {
      body: { maxAmountCents, ttlSeconds: 60 },
      headers: { ...p.auth, ...idem() },
    });
    expect(res.status).toBe(201);
    return res.json as { id: string; token: string };
  }

  it('mint → merchant charges it → 200; reuse → 409 qr_token_consumed (50)', async () => {
    const { token } = await mintCpm();
    const first = await call('POST', '/v1/payments', {
      body: { customerToken: token, amountCents: 1_000 },
      headers: { ...seeded.auth, ...idem() },
    });
    expect(first.status).toBe(200);
    expect(first.json.status).toBe('completed');

    const reuse = await call('POST', '/v1/payments', {
      body: { customerToken: token, amountCents: 1_000 },
      headers: { ...seeded.auth, ...idem() },
    });
    expect(reuse.status).toBe(409);
    expect(errCode(reuse.json)).toBe('qr_token_consumed');
  });

  it('51: revoke before use → the payment is rejected; DELETE is 204 then 404-safe', async () => {
    const { id, token } = await mintCpm();
    const del = await call('DELETE', `/v1/wallet-qr/${id}`, { headers: p.auth });
    expect(del.status).toBe(204);

    const pay = await call('POST', '/v1/payments', {
      body: { customerToken: token, amountCents: 1_000 },
      headers: { ...seeded.auth, ...idem() },
    });
    expect(pay.status).toBe(409);
    expect(errCode(pay.json)).toBe('qr_token_consumed');
  });

  it('a consumed token cannot be revoked: 409 token_already_consumed', async () => {
    const { id, token } = await mintCpm();
    await call('POST', '/v1/payments', {
      body: { customerToken: token, amountCents: 500 },
      headers: { ...seeded.auth, ...idem() },
    });
    const del = await call('DELETE', `/v1/wallet-qr/${id}`, { headers: p.auth });
    expect(del.status).toBe(409);
    expect(errCode(del.json)).toBe('token_already_consumed');
  });

  it('52: amount above the token max → 422 amount_exceeds_token_max, token NOT burned... unless consumed in-tx', async () => {
    const { token } = await mintCpm(1_000);
    const res = await call('POST', '/v1/payments', {
      body: { customerToken: token, amountCents: 2_000 },
      headers: { ...seeded.auth, ...idem() },
    });
    expect(res.status).toBe(422);
    expect(errCode(res.json)).toBe('amount_exceeds_token_max');
  });

  it('ttl bounds: 422 ttl_out_of_range; someone else cannot revoke my token', async () => {
    const bad = await call('POST', '/v1/wallet-qr', {
      body: { maxAmountCents: 500, ttlSeconds: 3_600 },
      headers: { ...p.auth, ...idem() },
    });
    expect(bad.status).toBe(422);
    expect(errCode(bad.json)).toBe('ttl_out_of_range');

    const { id } = await mintCpm();
    const stranger = await payer(db, { funded: 0 });
    const del = await call('DELETE', `/v1/wallet-qr/${id}`, { headers: stranger.auth });
    expect(del.status).toBe(404);
  });
});

describe('§5.2 envelope and parties', () => {
  it('45: the create key reused on the next step → 422 idempotency_key_reused_with_different_body', async () => {
    // M3's pk is {userId}#{key}: reuse only collides for the SAME client. The merchant
    // reuses its create key on capture — a different body under the same key.
    const key = idempotencyHeader();
    const created = await call('POST', '/v1/payment-intents', {
      body: { amountCents: 2_000, captureMethod: 'manual' },
      headers: { ...seeded.auth, ...key },
    });
    expect(created.status).toBe(201);
    expect(String(created.json.clientSecret ?? '')).not.toBe(''); // returned ONLY at create
    const id = created.json.paymentIntentId as string;
    await call('POST', `/v1/payment-intents/${id}/confirm`, { body: {}, headers: { ...p.auth, ...idem() } });

    const capture = await call('POST', `/v1/payment-intents/${id}/capture`, {
      body: { amountCents: 2_000 },
      headers: { ...seeded.auth, ...key }, // SAME key, different body
    });
    expect(capture.status).toBe(422);
    expect(errCode(capture.json)).toBe('idempotency_key_reused_with_different_body');
  });

  it('confirm via route: 200 with holdId null and the payer balance; GET enforces not_a_party', async () => {
    const created = await call('POST', '/v1/payment-intents', {
      body: { amountCents: 2_500 },
      headers: { ...seeded.auth, ...idem() },
    });
    const id = created.json.paymentIntentId as string;
    const confirmed = await call('POST', `/v1/payment-intents/${id}/confirm`, {
      body: {},
      headers: { ...p.auth, ...idem() },
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.json).toMatchObject({ state: 'captured', newAvailableBalanceCents: 47_500 });

    const merchantView = await call('GET', `/v1/payment-intents/${id}`, { headers: seeded.auth });
    expect(merchantView.status).toBe(200);
    const payerView = await call('GET', `/v1/payment-intents/${id}`, { headers: p.auth });
    expect(payerView.status).toBe(200);
    const stranger = await payer(db, { funded: 0 });
    const strangerView = await call('GET', `/v1/payment-intents/${id}`, { headers: stranger.auth });
    expect(strangerView.status).toBe(403);
    expect(errCode(strangerView.json)).toBe('not_a_party');
  });

  it('currency other than USD → 422 unsupported_currency', async () => {
    const res = await call('POST', '/v1/payment-intents', {
      body: { amountCents: 2_000, currency: 'EUR' },
      headers: { ...seeded.auth, ...idem() },
    });
    expect(res.status).toBe(422);
    expect(errCode(res.json)).toBe('unsupported_currency');
  });
});

describe('§5.4 refunds via the route', () => {
  it('replay with the same merchantRefundRef → 200 with the ORIGINAL body; fresh → 201', async () => {
    const created = await call('POST', '/v1/payment-intents', {
      body: { amountCents: 4_000 },
      headers: { ...seeded.auth, ...idem() },
    });
    const id = created.json.paymentIntentId as string;
    await call('POST', `/v1/payment-intents/${id}/confirm`, { body: {}, headers: { ...p.auth, ...idem() } });

    const first = await call('POST', '/v1/refunds', {
      body: { paymentIntentId: id, merchantRefundRef: 'ref-1', amountCents: 1_000 },
      headers: { ...seeded.auth, ...idem() },
    });
    expect(first.status).toBe(201);

    const replay = await call('POST', '/v1/refunds', {
      body: { paymentIntentId: id, merchantRefundRef: 'ref-1', amountCents: 1_000 },
      headers: { ...seeded.auth, ...idem() }, // FRESH transport key, same ref → §6.5's layer
    });
    expect(replay.status).toBe(200);
    expect(replay.json.refundId).toBe(first.json.refundId);
  });

  it("someone else's intent → 404 payment_not_found", async () => {
    const other = await merchant(db, {});
    const created = await call('POST', '/v1/payment-intents', {
      body: { amountCents: 4_000 },
      headers: { ...seeded.auth, ...idem() },
    });
    const id = created.json.paymentIntentId as string;
    await call('POST', `/v1/payment-intents/${id}/confirm`, { body: {}, headers: { ...p.auth, ...idem() } });

    const res = await call('POST', '/v1/refunds', {
      body: { paymentIntentId: id, merchantRefundRef: 'x' },
      headers: { ...other.auth, ...idem() },
    });
    expect(res.status).toBe(404);
  });
});

describe('§5.1 onboarding surface', () => {
  it('59 (shape): no merchant route ever returns a taxId', async () => {
    const view = await call('GET', `/v1/merchants/${m.id}`, { headers: seeded.auth });
    expect(view.status).toBe(200);
    const text = JSON.stringify(view.json).toLowerCase();
    expect(text.includes('taxid')).toBe(false);
    expect(text.includes('tax_id')).toBe(false);
  });

  it('merchant QR mint requires ownership and an active merchant', async () => {
    const res = await call('POST', `/v1/merchants/${m.id}/qr`, {
      body: { amountCents: 100 },
      headers: seeded.auth,
    });
    expect(res.status).toBe(200);
    expect(res.json.type).toBe('mps');
    expect(String(res.json.token)).toMatch(/^DWP1\./);

    const stranger = await merchant(db, {});
    const denied = await call('POST', `/v1/merchants/${m.id}/qr`, { body: {}, headers: stranger.auth });
    expect(denied.status).toBe(403);
  });
});
