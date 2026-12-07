/**
 * Split 14 §5, §6.7 — the card network's webhook at the HTTP edge. Every rejection happens
 * before a table is touched; a redelivery gets byte-identical bytes back.
 */
import { allowAllRiskGate } from '@app/ledger';
import { type RailClock, toBusinessDate } from '@app/rails';
import { useTestSchema, useTestServer } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import { IssuingNetworkDriver, type SignedNetworkMessage } from '../src/network-driver.ts';
import { cardRoutes } from '../src/routes.ts';
import { SimulatedCardIssuingProcessor } from '../src/processor.ts';
import { cardholder, countRows, issued } from './helpers.ts';

const db = useTestSchema();
const server = useTestServer(
  cardRoutes({ processor: new SimulatedCardIssuingProcessor(), riskGate: allowAllRiskGate }),
);
const network = new IssuingNetworkDriver();

async function post(body: string | Buffer, signature: string | null): Promise<{ status: number; text: string; code: unknown }> {
  const res = await fetch(`${server.url}/webhooks/card-issuing`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(signature !== null ? { 'x-issuing-signature': signature } : {}),
    },
    body,
  });
  const text = await res.text();
  let code: unknown;
  try {
    code = (JSON.parse(text) as { error?: { code?: string } }).error?.code;
  } catch {
    code = undefined;
  }
  return { status: res.status, text, code };
}

const send = (m: SignedNetworkMessage): ReturnType<typeof post> => post(m.rawBody, m.signatureHeader);

async function touched(): Promise<number> {
  return (await countRows(db, 'card_network_events')) + (await countRows(db, 'card_authorizations')) + (await countRows(db, 'holds'));
}

describe('the card webhook edge (§6.7)', () => {
  it('a signed authorization is decided over HTTP; its redelivery returns the identical bytes', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const msg = await network.authorize(token, { amountCents: 1_500 });
    const first = await send(msg);
    expect(first.status).toBe(200);
    expect(JSON.parse(first.text)).toMatchObject({ type: 'authorization.request', approved: true, approvedAmountCents: 1_500 });
    const again = await send(msg);
    expect(again.text).toBe(first.text);
  });

  it('unsigned, tampered, wrong-secret and stale messages are 401 and touch nothing', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const msg = await network.authorize(token, { amountCents: 1_500 });

    expect(await post(msg.rawBody, null)).toMatchObject({ status: 401, code: 'malformed_header' });
    const tampered = Buffer.from(msg.rawBody.toString('utf8').replace('1500', '1'));
    expect(await post(tampered, msg.signatureHeader)).toMatchObject({ status: 401, code: 'invalid_signature' });

    const forger = new IssuingNetworkDriver({ secret: 'not-the-card-issuing-secret-at-all-0000' });
    expect(await send(await forger.authorize(token, { amountCents: 1_500 }))).toMatchObject({ status: 401, code: 'invalid_signature' });

    const past: RailClock = {
      now: async () => new Date(Date.now() - 10 * 60_000),
      businessDate: async () => toBusinessDate(new Date(Date.now() - 10 * 60_000)),
    };
    const replayer = new IssuingNetworkDriver({ clock: past });
    expect(await send(await replayer.authorize(token, { amountCents: 1_500 }))).toMatchObject({
      status: 401,
      code: 'signature_timestamp_skew',
    });
    expect(await touched()).toBe(0);
  });

  it('a body over 64 KiB is refused with 413 before it is read', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const big = await network.authorize(token, { amountCents: 100 });
    const padded = await network.sign(big.message, JSON.stringify({ ...big.message, pad: 'x'.repeat(70 * 1024) }));
    expect(await send(padded)).toMatchObject({ status: 413, code: 'payload_too_large' });
    expect(await touched()).toBe(0);
  });

  it('a PAN anywhere in the body is refused (422) — the body is never parsed or stored', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const msg = await network.authorize(token, { amountCents: 100, merchantName: 'SHOP 4111 1111 1111 1111' });
    expect(await send(msg)).toMatchObject({ status: 422, code: 'pan_shaped_content' });
    expect(await touched()).toBe(0);
  });

  it('a PAN hidden behind a JSON escape is refused too (422): the parsed values are scanned again', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const msg = await network.authorize(token, { amountCents: 100, merchantName: 'SHOP' });
    // "\u0034" is "4": the raw bytes carry the run 0034111…, which fails Luhn, and JSON.parse
    // hands back SHOP 4111111111111111 — which would land in merchant_name.
    const raw = JSON.stringify(msg.message).replace('"SHOP"', '"SHOP \\u0034111111111111111"');
    expect(raw).toContain('\\u0034');
    expect(await send(await network.sign(msg.message, raw))).toMatchObject({ status: 422, code: 'pan_shaped_content' });
    expect(await touched()).toBe(0);
  });

  it('the same event id with a different body is refused (422), and the first answer stands', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const msg = await network.authorize(token, { amountCents: 1_000 });
    await send(msg);
    const forged = await network.sign({ ...msg.message, amountCents: 9_000 });
    expect(await send(forged)).toMatchObject({ status: 422, code: 'event_id_reused' });
    expect(await countRows(db, 'card_authorizations')).toBe(1);
  });

  it('malformed bodies and unknown types are 400', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    const msg = await network.authorize(token, { amountCents: 100 });
    expect(await send(await network.sign(msg.message, '{not json'))).toMatchObject({ status: 400, code: 'malformed_payload' });
    expect(await send(await network.sign(msg.message, JSON.stringify({ ...msg.message, type: 'chargeback' })))).toMatchObject({
      status: 400,
      code: 'malformed_payload',
    });
    expect(await send(await network.sign(msg.message, JSON.stringify({ ...msg.message, cardToken: 'x' })))).toMatchObject({
      status: 400,
      code: 'malformed_payload',
    });
    expect(await touched()).toBe(0);
  });
});
