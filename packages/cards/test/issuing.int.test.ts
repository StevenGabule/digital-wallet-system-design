/**
 * Split 14 §5, §6.1 — issuing and the cardholder lifecycle over the REAL server envelope:
 * caps under concurrency, processor failure releases the idempotency key, owner scoping,
 * and no response ever carries the processor token.
 */
import { allowAllRiskGate } from '@app/ledger';
import {
  authHeader,
  idempotencyHeader,
  useTestDynamoTable,
  useTestSchema,
  useTestServer,
} from '@app/test-support';
import { describe, expect, it } from 'vitest';
import { IssuingNetworkDriver } from '../src/network-driver.ts';
import { SimulatedCardIssuingProcessor } from '../src/processor.ts';
import { cardRoutes } from '../src/routes.ts';
import { cardholder, type Cardholder, decision, deliver } from './helpers.ts';

const db = useTestSchema();
useTestDynamoTable();
const processor = new SimulatedCardIssuingProcessor();
const server = useTestServer(cardRoutes({ processor, riskGate: allowAllRiskGate }));
const network = new IssuingNetworkDriver();

interface Res {
  status: number;
  json: Record<string, unknown>;
  text: string;
}

async function call(
  holder: Cardholder | null,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Res> {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      ...(holder !== null ? authHeader({ userId: holder.userId }) : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>), text };
}

const issue = (holder: Cardholder, form: string, key?: string): Promise<Res> =>
  call(holder, 'POST', '/v1/cards', { form }, idempotencyHeader(key));

const errorCode = (r: Res): unknown => (r.json.error as { code?: string } | undefined)?.code;

describe('issuing (§6.1)', () => {
  it('a virtual card is active at once; the view carries last4 and expiry but never the token', async () => {
    const holder = await cardholder(db);
    const r = await issue(holder, 'virtual');
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ form: 'virtual', status: 'active', cancelReason: null });
    expect(r.json.last4).toMatch(/^[0-9]{4}$/);
    expect(r.json.controls).toEqual({ perTransactionLimitCents: 250_000, dailyLimitCents: 500_000, blockedCategories: [] });
    expect(r.text).not.toMatch(/ictok_|processorToken|processor_token/);
    const list = await call(holder, 'GET', '/v1/cards');
    expect(list.text).not.toMatch(/ictok_/);
    expect((list.json.cards as unknown[]).length).toBe(1);
  });

  it('a physical card waits for activation with its last4', async () => {
    const holder = await cardholder(db);
    const r = await issue(holder, 'physical');
    expect(r.json.status).toBe('inactive');
    const id = r.json.cardId as string;
    const wrong = await call(holder, 'POST', `/v1/cards/${id}/activate`, { last4: r.json.last4 === '0000' ? '1111' : '0000' });
    expect(wrong.status).toBe(422);
    expect(errorCode(wrong)).toBe('last4_mismatch');
    const ok = await call(holder, 'POST', `/v1/cards/${id}/activate`, { last4: r.json.last4 });
    expect(ok.json.status).toBe('active');
    expect((await call(holder, 'POST', `/v1/cards/${id}/activate`, { last4: 'xxxx' })).json.status).toBe('active');
  });

  it('caps: five live cards, one live physical; a canceled card frees its slot', async () => {
    const holder = await cardholder(db);
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push((await issue(holder, i === 0 ? 'physical' : 'virtual')).json.cardId as string);
    const sixth = await issue(holder, 'virtual');
    expect(sixth.status).toBe(409);
    expect(errorCode(sixth)).toBe('card_limit_reached');
    await call(holder, 'POST', `/v1/cards/${ids[1]}/cancel`, { reason: 'lost' });
    const physical = await issue(holder, 'physical');
    expect(errorCode(physical)).toBe('physical_card_limit_reached');
    expect((await issue(holder, 'virtual')).status).toBe(201);
  });

  it('concurrent issuance cannot exceed the cap', async () => {
    const holder = await cardholder(db);
    const results = await Promise.all(Array.from({ length: 8 }, () => issue(holder, 'virtual')));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(5);
    expect(results.filter((r) => r.status !== 201).every((r) => errorCode(r) === 'card_limit_reached')).toBe(true);
    const { rows } = await db.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM cards WHERE user_id = $1`, [holder.userId]);
    expect(Number(rows[0]?.n)).toBe(5);
  });

  it('KYC gates issuing (403 kyc_required)', async () => {
    const holder = await cardholder(db, 0, 'pending');
    const r = await issue(holder, 'virtual');
    expect(r.status).toBe(403);
    expect(errorCode(r)).toBe('kyc_required');
  });

  it('a replay with the same Idempotency-Key returns the same card byte for byte and issues nothing more', async () => {
    const holder = await cardholder(db);
    const key = `idem_replay_${holder.userId}`;
    const first = await issue(holder, 'virtual', key);
    const replay = await issue(holder, 'virtual', key);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.text).toBe(first.text);
    const reused = await issue(holder, 'physical', key); // same key, different request
    expect(reused.status).toBe(422);
    expect(errorCode(reused)).toBe('idempotency_key_reused_with_different_body');
    const { rows } = await db.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM cards WHERE user_id = $1`, [holder.userId]);
    expect(rows[0]?.n).toBe('1');
  });

  it('a processor failure commits nothing and RELEASES the key: the retry with the same key issues', async () => {
    const holder = await cardholder(db);
    processor.script({ outcome: 'fail' });
    const key = `idem_${holder.userId}`;
    const failed = await issue(holder, 'virtual', key);
    expect(failed.status).toBe(503);
    expect(errorCode(failed)).toBe('card_processor_unavailable');
    const { rows } = await db.pool.query(`SELECT 1 FROM cards WHERE user_id = $1`, [holder.userId]);
    expect(rows).toHaveLength(0);
    const retried = await issue(holder, 'virtual', key);
    expect(retried.status).toBe(201);
  });

  it('a processor timeout is a 503 too; the orphan it may leave can never authorize', async () => {
    const holder = await cardholder(db, 10_000);
    processor.script({ outcome: 'timeout' });
    const before = new Set(processor.provisionedCardIds());
    expect((await issue(holder, 'virtual')).status).toBe(503);
    const orphan = processor.provisionedCardIds().find((id) => !before.has(id));
    expect(orphan).toBeDefined();
    const { rows } = await db.pool.query(`SELECT 1 FROM cards WHERE id = $1`, [orphan]);
    expect(rows).toHaveLength(0);
    const token = (await processor.provisionCard({ cardId: orphan as string, userId: holder.userId, form: 'virtual' }))
      .processorToken;
    expect(decision(await deliver(await network.authorize(token, { amountCents: 100 }))).reason).toBe('card_not_found');
  });

  it('issuing requires an Idempotency-Key and wallet:write', async () => {
    const holder = await cardholder(db);
    const noKey = await call(holder, 'POST', '/v1/cards', { form: 'virtual' });
    expect(errorCode(noKey)).toBe('idempotency_key_required');
    const readOnly = await fetch(`${server.url}/v1/cards`, {
      method: 'POST',
      headers: {
        ...authHeader({ userId: holder.userId, scopes: ['wallet:read'] }),
        ...idempotencyHeader(),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ form: 'virtual' }),
    });
    expect(readOnly.status).toBe(403);
  });

  it('a PAN in any request body is refused before the handler (panGuard)', async () => {
    const holder = await cardholder(db);
    const r = await call(holder, 'POST', '/v1/cards', { form: 'virtual', note: '4111 1111 1111 1111' }, idempotencyHeader());
    expect(r.status).toBe(400);
    expect(errorCode(r)).toBe('pan_in_request_body');
  });
});

describe('the cardholder lifecycle (§5)', () => {
  it("another user's card is a 404 on every route, never a 403", async () => {
    const owner = await cardholder(db);
    const stranger = await cardholder(db);
    const id = (await issue(owner, 'virtual')).json.cardId as string;
    for (const [method, path, body] of [
      ['GET', `/v1/cards/${id}`, undefined],
      ['POST', `/v1/cards/${id}/freeze`, {}],
      ['POST', `/v1/cards/${id}/cancel`, {}],
      ['PUT', `/v1/cards/${id}/controls`, { dailyLimitCents: 1_000 }],
      ['GET', `/v1/cards/${id}/authorizations`, undefined],
    ] as const) {
      const r = await call(stranger, method, path, body);
      expect(r.status, `${method} ${path}`).toBe(404);
    }
  });

  it('freeze and unfreeze are idempotent by state; a canceled card refuses both', async () => {
    const holder = await cardholder(db);
    const id = (await issue(holder, 'virtual')).json.cardId as string;
    expect((await call(holder, 'POST', `/v1/cards/${id}/freeze`, {})).json.status).toBe('frozen');
    expect((await call(holder, 'POST', `/v1/cards/${id}/freeze`, {})).json.status).toBe('frozen');
    expect((await call(holder, 'POST', `/v1/cards/${id}/unfreeze`, {})).json.status).toBe('active');
    const canceled = await call(holder, 'POST', `/v1/cards/${id}/cancel`, { reason: 'stolen' });
    expect(canceled.json).toMatchObject({ status: 'canceled', cancelReason: 'stolen' });
    const r = await call(holder, 'POST', `/v1/cards/${id}/freeze`, {});
    expect(r.status).toBe(409);
    expect(errorCode(r)).toBe('card_canceled');
    expect(((await call(holder, 'GET', '/v1/cards')).json.cards as unknown[]).length).toBe(0);
    expect(((await call(holder, 'GET', '/v1/cards?includeCanceled=true')).json.cards as unknown[]).length).toBe(1);
  });

  it('controls are validated, and per-transaction may not exceed daily', async () => {
    const holder = await cardholder(db);
    const id = (await issue(holder, 'virtual')).json.cardId as string;
    expect((await call(holder, 'PUT', `/v1/cards/${id}/controls`, { perTransactionLimitCents: 600_000 })).status).toBe(400);
    expect((await call(holder, 'PUT', `/v1/cards/${id}/controls`, { blockedCategories: ['weapons'] })).status).toBe(400);
    expect((await call(holder, 'PUT', `/v1/cards/${id}/controls`, { dailyLimitCents: 2_000_001 })).status).toBe(400);
    const ok = await call(holder, 'PUT', `/v1/cards/${id}/controls`, {
      perTransactionLimitCents: 10_000,
      dailyLimitCents: 20_000,
      blockedCategories: ['crypto', 'gambling', 'crypto'],
    });
    expect(ok.json.controls).toEqual({
      perTransactionLimitCents: 10_000,
      dailyLimitCents: 20_000,
      blockedCategories: ['crypto', 'gambling'],
    });
  });

  it('the authorizations view shows what is pending on the card', async () => {
    const holder = await cardholder(db, 10_000);
    const r = await issue(holder, 'virtual');
    const id = r.json.cardId as string;
    const { rows } = await db.pool.query<{ processor_token: string }>(`SELECT processor_token FROM cards WHERE id = $1`, [id]);
    const token = rows[0]?.processor_token as string;
    await deliver(await network.authorize(token, { amountCents: 1_234, merchantName: 'CORNER STORE' }));
    await deliver(await network.authorize(token, { amountCents: 99_999 })); // declined: insufficient
    const all = await call(holder, 'GET', `/v1/cards/${id}/authorizations`);
    expect((all.json.authorizations as unknown[]).length).toBe(2);
    const open = await call(holder, 'GET', `/v1/cards/${id}/authorizations?status=approved`);
    expect(open.json.authorizations).toEqual([
      expect.objectContaining({ status: 'approved', pendingAmountCents: 1_234, merchantName: 'CORNER STORE' }),
    ]);
    expect((await call(holder, 'GET', `/v1/cards/${id}/authorizations?status=bogus`)).status).toBe(400);
  });
});
