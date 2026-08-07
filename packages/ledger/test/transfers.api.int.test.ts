import { newId } from '@app/core';
import { signToken } from '@app/auth';
import { query, withTransaction } from '@app/db';
import { authHeader, idempotencyHeader, useTestDynamoTable, useTestSchema, useTestServer } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  allowAllIdentityGate,
  allowAllRiskGate,
  ledgerRoutes,
  mintP2pQr,
  type RiskGate,
} from '../src/index.ts';
import { ensureChartOfAccounts } from '../src/chart-of-accounts.ts';
import { postEntries } from '../src/post-entries.ts';
import { cents, FUNDING_CLEARING, onceMoreOnExhaustion, withCtx } from './helpers.ts';

/**
 * §9.5. The §5.1 status table is the specification — each row is a case here. The edge is
 * thin, so what these prove is that the error classes' own `code`/`httpStatus` reach the
 * client unmodified.
 */

/** Swappable so one suite can exercise block and timeout without a second server. */
let gate: RiskGate = allowAllRiskGate;
const proxyGate: RiskGate = { assess: (ctx) => gate.assess(ctx) };

const db = useTestSchema();
useTestDynamoTable();
const server = useTestServer(ledgerRoutes({ riskGate: proxyGate, identityGate: allowAllIdentityGate }));

interface Party {
  userId: string;
  accountId: string;
  handle: string;
  phone: string;
  auth: Record<string, string>;
}

let n = 0;
async function makeParty(funded = 0): Promise<Party> {
  n += 1;
  const userId = newId('usr');
  const handle = `user${n}${Math.floor(Math.random() * 100000)}`;
  const phone = `+1415555${String(1000 + n).slice(-4)}`;
  await db.pool.query('INSERT INTO users (id, handle, phone_e164) VALUES ($1, $2, $3)', [
    userId,
    handle,
    phone,
  ]);
  const accountId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [accountId, userId],
  );
  if (funded > 0) {
    // Through the FRONT DOOR. The original fixture hand-rolled the legs and then patched
    // balance_cents with bare pool UPDATEs — duplicating postEntries minus its safety, and
    // running OUTSIDE withTransaction's retry loop, so 13's audit-chain trigger ("head
    // advanced concurrently") could kill a beforeEach outright under full-suite load. It
    // did, once in four gate runs. Funding as a real posting gets the retry budget, the
    // lock order, and balances that match entries by construction.
    // Single transaction, so the bounded re-attempt is sound (see onceMoreOnExhaustion).
    await onceMoreOnExhaustion(() =>
      withCtx(() =>
        withTransaction(
          (tx) =>
            postEntries(tx, {
              refId: newId('ref'),
              legs: [
                { accountId: FUNDING_CLEARING, direction: 'debit', amountCents: cents(funded) },
                { accountId, direction: 'credit', amountCents: cents(funded) },
              ],
            }),
          { isolation: 'serializable' },
        ),
      ),
    );
  }
  return {
    userId,
    accountId,
    handle,
    phone,
    auth: { authorization: `Bearer ${signToken({ userId, scopes: ['wallet:read', 'wallet:write'] })}` },
  };
}

async function post(
  body: unknown,
  headers: Record<string, string>,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${server.url}/v1/transfers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? {} : (JSON.parse(text) as unknown) };
}

const code = (j: unknown): string => (j as { error?: { code?: string } }).error?.code ?? '';

describe('§5.1 POST /v1/transfers', () => {
  let alice: Party;
  let bob: Party;

  beforeEach(async () => {
    gate = allowAllRiskGate;
    await ensureChartOfAccounts(db.pool);
    alice = await makeParty(50_000);
    bob = await makeParty(0);
  });

  it('happy path returns the §5.1 body shape', async () => {
    const res = await post(
      { toHandle: `@${bob.handle}`, amountCents: 2_500, currency: 'USD', note: 'dinner split' },
      { ...alice.auth, ...idempotencyHeader() },
    );

    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      status: 'completed',
      amountCents: 2_500,
      currency: 'USD',
      newAvailableBalanceCents: 47_500,
    });
    expect(String((res.json as { transferId?: string }).transferId)).toMatch(/^txn_/);
  });

  it('newAvailableBalanceCents matches a subsequent GET /v1/wallets/me', async () => {
    const res = await post(
      { toHandle: bob.handle, amountCents: 1_000, currency: 'USD' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    const receipt = (res.json as { newAvailableBalanceCents: number }).newAvailableBalanceCents;

    // Read-your-write: a client that got 200 and immediately reads must see the new balance.
    const me = await fetch(`${server.url}/v1/wallets/me`, { headers: alice.auth });
    const body = (await me.json()) as { availableCents: number };
    expect(body.availableCents).toBe(receipt);
  });

  it('resolves by handle, by phone and by QR to the same recipient', async () => {
    const byHandle = await post(
      { toHandle: bob.handle, amountCents: 100, currency: 'USD' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    const byPhone = await post(
      { toPhone: bob.phone, amountCents: 100, currency: 'USD' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    const byQr = await post(
      { toQr: mintP2pQr({ v: 1, t: 'p2p', h: bob.handle }), amountCents: 100, currency: 'USD' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    expect([byHandle.status, byPhone.status, byQr.status]).toEqual([200, 200, 200]);

    const { rows } = await query<{ n: string }>(
      'SELECT count(*)::text AS n FROM ledger_entries WHERE account_id = $1',
      [bob.accountId],
    );
    expect(rows[0]?.n).toBe('3');
  });

  it('@Jane and @jane resolve identically', async () => {
    const upper = await post(
      { toHandle: `@${bob.handle.toUpperCase()}`, amountCents: 100, currency: 'USD' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    expect(upper.status).toBe(200);
  });

  it.each([
    ['unknown handle', { toHandle: 'nobody_at_all', amountCents: 100 }, 404, 'recipient_not_found'],
    ['zero amount', { toHandle: 'x', amountCents: 0 }, 422, 'amount_out_of_range'],
    ['negative amount', { toHandle: 'x', amountCents: -5 }, 422, 'amount_out_of_range'],
    ['fractional amount', { toHandle: 'x', amountCents: 1.5 }, 400, 'invalid_request'],
    ['over the $1M cap', { toHandle: 'x', amountCents: 100_000_001 }, 422, 'amount_out_of_range'],
    ['two selectors', { toHandle: 'a', toPhone: '+14155550000', amountCents: 100 }, 400, 'invalid_request'],
    ['no selector', { amountCents: 100 }, 400, 'invalid_request'],
  ])('%s → %i %s', async (_label, body, status, expected) => {
    const res = await post({ ...body, currency: 'USD' }, { ...alice.auth, ...idempotencyHeader() });
    expect(res.status).toBe(status);
    expect(code(res.json)).toBe(expected);
  });

  it('self-transfer → 422', async () => {
    const res = await post(
      { toHandle: alice.handle, amountCents: 100, currency: 'USD' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    expect(res.status).toBe(422);
    expect(code(res.json)).toBe('self_transfer_not_allowed');
  });

  it('insufficient funds → 422, not 409', async () => {
    // M3 owns 409 for request_still_processing; a client distinguishing "retry me" from
    // "never retry me" should not have to parse a body.
    const res = await post(
      { toHandle: bob.handle, amountCents: 50_001, currency: 'USD' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    expect(res.status).toBe(422);
    expect(code(res.json)).toBe('insufficient_funds');
  });

  it('a non-USD body → 422 currency_mismatch, not a phantom 404', async () => {
    // Before the review fix the currency-filtered wallet lookup swallowed this and reported
    // recipient_not_found — wrong status, wrong party blamed.
    const res = await post(
      { toHandle: bob.handle, amountCents: 100, currency: 'EUR' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    expect(res.status).toBe(422);
    expect(code(res.json)).toBe('currency_mismatch');
  });

  it('a sender with NO wallet is told about THEIR wallet, not a phantom recipient', async () => {
    // A KYC-unapproved principal has no wallet row. The old path threw
    // RecipientNotFoundError — "recipient not found" for a recipient that exists — sending
    // the user to re-check the handle when the problem is their own onboarding.
    const stranger = signToken({ userId: newId('usr'), scopes: ['wallet:read', 'wallet:write'] });
    const res = await post(
      { toHandle: bob.handle, amountCents: 100, currency: 'USD' },
      { authorization: `Bearer ${stranger}`, ...idempotencyHeader() },
    );
    expect(res.status).toBe(404);
    expect(code(res.json)).toBe('not_found');
  });

  it('frozen recipient → 404 (the directory excludes them)', async () => {
    await db.pool.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [bob.accountId]);
    const res = await post(
      { toHandle: bob.handle, amountCents: 100, currency: 'USD' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    expect(res.status).toBe(404);
  });

  it('a wallet belonging to another user → 403 forbidden_wallet', async () => {
    const res = await post(
      { fromWalletId: bob.accountId, toHandle: bob.handle, amountCents: 100, currency: 'USD' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    expect(res.status).toBe(403);
    expect(code(res.json)).toBe('forbidden_wallet');
  });

  it('missing Idempotency-Key → 400', async () => {
    const res = await post({ toHandle: bob.handle, amountCents: 100, currency: 'USD' }, alice.auth);
    expect(res.status).toBe(400);
  });

  it('no token → 401', async () => {
    const res = await post(
      { toHandle: bob.handle, amountCents: 100, currency: 'USD' },
      idempotencyHeader(),
    );
    expect(res.status).toBe(401);
  });

  it('a retry with the same key replays the stored response and posts NO second pair', async () => {
    const headers = { ...alice.auth, ...idempotencyHeader() };
    const body = { toHandle: bob.handle, amountCents: 700, currency: 'USD' };

    const first = await post(body, headers);
    const replay = await post(body, headers);

    expect(replay.status).toBe(200);
    expect(replay.json).toEqual(first.json);

    const { rows } = await query<{ n: string }>(
      'SELECT count(*)::text AS n FROM ledger_entries WHERE account_id = $1',
      [bob.accountId],
    );
    expect(rows[0]?.n).toBe('1');
  });

  it('the same key with a changed body → 422', async () => {
    const headers = { ...alice.auth, ...idempotencyHeader() };
    await post({ toHandle: bob.handle, amountCents: 700, currency: 'USD' }, headers);
    const changed = await post({ toHandle: bob.handle, amountCents: 900, currency: 'USD' }, headers);
    expect(changed.status).toBe(422);
    expect(code(changed.json)).toBe('idempotency_key_reused_with_different_body');
  });

  describe('QR', () => {
    it('a QR carrying a different amount → 422 qr_amount_mismatch', async () => {
      // A payment for a different amount than the one displayed is the whole attack.
      const qr = mintP2pQr({ v: 1, t: 'p2p', h: bob.handle, a: 2_500 });
      const res = await post(
        { toQr: qr, amountCents: 900, currency: 'USD' },
        { ...alice.auth, ...idempotencyHeader() },
      );
      expect(res.status).toBe(422);
      expect(code(res.json)).toBe('qr_amount_mismatch');
    });

    it.each([
      ['a tampered signature', (q: string) => `${q.slice(0, q.length - 2)}xy`],
      ['a wrong prefix', (q: string) => q.replace('wlt1.', 'wlt2.')],
    ])('%s → 422 invalid_qr_payload', async (_l, mutate) => {
      const qr = mutate(mintP2pQr({ v: 1, t: 'p2p', h: bob.handle }));
      const res = await post(
        { toQr: qr, amountCents: 100, currency: 'USD' },
        { ...alice.auth, ...idempotencyHeader() },
      );
      expect(res.status).toBe(422);
      expect(code(res.json)).toBe('invalid_qr_payload');
    });

    it('a merchant QR is rejected, not guessed at', async () => {
      // `t === 'mch'` belongs to 07.
      const qr = mintP2pQr({ v: 1, t: 'mch' as 'p2p', h: bob.handle });
      const res = await post(
        { toQr: qr, amountCents: 100, currency: 'USD' },
        { ...alice.auth, ...idempotencyHeader() },
      );
      expect(res.status).toBe(422);
      expect(code(res.json)).toBe('invalid_qr_payload');
    });

    it('an expired QR → 422', async () => {
      const qr = mintP2pQr({
        v: 1,
        t: 'p2p',
        h: bob.handle,
        exp: Math.floor(Date.now() / 1000) - 60,
      });
      const res = await post(
        { toQr: qr, amountCents: 100, currency: 'USD' },
        { ...alice.auth, ...idempotencyHeader() },
      );
      expect(res.status).toBe(422);
    });
  });

  describe('risk seam', () => {
    it('block → 403 with the gate’s reason AS the code (06 call contract 4)', async () => {
      gate = { async assess() { return { decision: 'block', reason: 'velocity_exceeded' }; } };
      const res = await post(
        { toHandle: bob.handle, amountCents: 100, currency: 'USD' },
        { ...alice.auth, ...idempotencyHeader() },
      );
      expect(res.status).toBe(403);
      expect(code(res.json)).toBe('velocity_exceeded');
      // A reasonless block keeps the generic fallback.
      gate = { async assess() { return { decision: 'block' }; } };
      const bare = await post(
        { toHandle: bob.handle, amountCents: 100, currency: 'USD' },
        { ...alice.auth, ...idempotencyHeader() },
      );
      expect(code(bare.json)).toBe('risk_blocked');
    });

    it('timeout → 503 risk_unavailable AND NO ENTRIES POSTED', async () => {
      gate = {
        assess: () => new Promise((r) => setTimeout(() => r({ decision: 'allow' }), 2_000)),
      };
      const res = await post(
        { toHandle: bob.handle, amountCents: 100, currency: 'USD' },
        { ...alice.auth, ...idempotencyHeader() },
      );
      expect(res.status).toBe(503);
      expect(code(res.json)).toBe('risk_unavailable');

      // The gate is consulted BEFORE the transaction opens, so a timeout cannot leave a
      // half-written posting behind.
      const { rows } = await query('SELECT 1 FROM ledger_entries WHERE account_id = $1', [
        bob.accountId,
      ]);
      expect(rows).toHaveLength(0);
    }, 30_000);
  });

  it('emits exactly one ledger.posted and one transfer.completed, both in the transaction', async () => {
    const res = await post(
      { toHandle: bob.handle, amountCents: 100, currency: 'USD' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    const transferId = (res.json as { transferId: string }).transferId;

    // Scoped to THIS transfer's aggregate pair — transferId for the domain event, the
    // posting's refId for the mechanical one. A global `type = 'ledger.posted'` count was
    // only ever correct because the funding fixture used to bypass the ledger silently;
    // once funding became a real posting (finding 18) it rightly emits ledger.posted too.
    const { rows: hdr } = await query<{ ref_id: string }>(
      'SELECT ref_id FROM transactions WHERE id = $1',
      [transferId],
    );
    const refId = hdr[0]?.ref_id ?? '';
    expect(refId).toMatch(/^ref_/);

    const { rows } = await query<{ type: string }>(
      'SELECT type FROM outbox_events WHERE aggregate_id = ANY($1)',
      [[transferId, refId]],
    );
    // Exact set equality: one of each, nothing else riding on either aggregate.
    expect(rows.map((r) => r.type).sort()).toEqual(['ledger.posted', 'transfer.completed']);
  });
});

describe('§5.2 GET /v1/transfers/:id and §5.3 GET /v1/wallets/me', () => {
  let alice: Party;
  let bob: Party;
  let carol: Party;
  let transferId = '';

  beforeEach(async () => {
    gate = allowAllRiskGate;
    await ensureChartOfAccounts(db.pool);
    alice = await makeParty(20_000);
    bob = await makeParty(0);
    carol = await makeParty(0);
    const res = await post(
      { toHandle: bob.handle, amountCents: 1_234, currency: 'USD', note: 'lunch' },
      { ...alice.auth, ...idempotencyHeader() },
    );
    transferId = (res.json as { transferId: string }).transferId;
  });

  it('serves the transfer to both parties, with the counterparty from the VIEWER\'s seat', async () => {
    // The counterparty is the OTHER party, whoever is asking. The pre-review join keyed on
    // t.counterparty_id unconditionally, so bob — the recipient — saw his own handle as the
    // counterparty of money he received.
    const seats: [Party, Party][] = [
      [alice, bob],
      [bob, alice],
    ];
    for (const [viewer, other] of seats) {
      const res = await fetch(`${server.url}/v1/transfers/${transferId}`, { headers: viewer.auth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { counterparty: { handle: string } | null } & Record<string, unknown>;
      expect(body).toMatchObject({ transferId, status: 'completed', amountCents: 1_234 });
      expect(body.counterparty?.handle, `viewer ${viewer.handle}`).toBe(`@${other.handle}`);
    }
  });

  it('404, NEVER 403, for a third party — a 403 would confirm the id exists', async () => {
    const res = await fetch(`${server.url}/v1/transfers/${transferId}`, { headers: carol.auth });
    expect(res.status).toBe(404);
  });

  it('404 for an unknown id', async () => {
    const res = await fetch(`${server.url}/v1/transfers/${newId('txn')}`, { headers: alice.auth });
    expect(res.status).toBe(404);
  });

  it('wallets/me reports signed pending and does not project it into available', async () => {
    await db.pool.query('UPDATE accounts SET pending_cents = -500 WHERE id = $1', [alice.accountId]);
    const res = await fetch(`${server.url}/v1/wallets/me`, { headers: alice.auth });
    const body = (await res.json()) as { availableCents: number; pendingCents: number };
    // A projected balance presented as a balance is how users overdraw.
    expect(body.pendingCents).toBe(-500);
    expect(body.availableCents).toBe(20_000 - 1_234 - 500);
  });

  it('wallets/me → 404 when the principal has no wallet', async () => {
    const stranger = signToken({ userId: newId('usr'), scopes: ['wallet:read'] });
    const res = await fetch(`${server.url}/v1/wallets/me`, {
      headers: { authorization: `Bearer ${stranger}` },
    });
    expect(res.status).toBe(404);
  });
});
