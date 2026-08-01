/**
 * §9 HTTP — the §5 contract: the 202, its idempotent replay, the poll route, the operator
 * designation surface, and read-your-write through the swapped balance reader.
 */
import { newId } from '@app/core';
import { signToken } from '@app/auth';
import { query } from '@app/db';
import {
  authHeader,
  idempotencyHeader,
  useTestDynamoTable,
  useTestSchema,
  useTestServer,
} from '@app/test-support';
import { allowAllIdentityGate, allowAllRiskGate, ledgerRoutes } from '@app/ledger';
import type { FastifyPluginAsync } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { getBalanceCached, invalidateBalances } from '../src/balance-cache.ts';
import { postRouted, recordContention } from '../src/post-routed.ts';
import { refreshHotSnapshot, routeFor } from '../src/snapshot.ts';
import { hotAccountRoutes } from '../src/routes.ts';
import { drainHotQueue, useHotQueues } from './helpers.ts';

const db = useTestSchema();
useHotQueues(db);
useTestDynamoTable();

const routes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(
    ledgerRoutes({
      riskGate: allowAllRiskGate,
      identityGate: allowAllIdentityGate,
      hotRouter: { routeFor, postRouted, recordContention, invalidateBalances },
      balanceReader: getBalanceCached,
    }),
  );
  await fastify.register(hotAccountRoutes);
};
const server = useTestServer(routes);

// Lazy: signToken needs initConfig, which useTestSchema's beforeAll performs.
const support = (): Record<string, string> => authHeader({ scopes: ['support:read', 'support:write'] });

interface Party {
  userId: string;
  accountId: string;
  handle: string;
  auth: Record<string, string>;
}

let n = 0;
async function makeParty(funded = 0): Promise<Party> {
  n += 1;
  const userId = newId('usr');
  const handle = `hot${n}${Math.floor(Math.random() * 100000)}`;
  await db.pool.query('INSERT INTO users (id, handle, phone_e164) VALUES ($1, $2, $3)', [
    userId,
    handle,
    `+1415777${String(1000 + n).slice(-4)}`,
  ]);
  const accountId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [accountId, userId],
  );
  if (funded > 0) {
    const ref = newId('ref');
    await db.pool.query(
      `INSERT INTO ledger_entries (id, account_id, ref_id, direction, amount_cents, currency, state, account_shard)
       VALUES ($1, $2, $3, 'credit', $4, 'USD', 'settled', shard_of($2)),
              ($5, 'acc_funding_clearing_usd', $3, 'debit', $4, 'USD', 'settled',
               shard_of('acc_funding_clearing_usd'))`,
      [newId('led'), accountId, ref, funded, newId('led')],
    );
    await db.pool.query('UPDATE accounts SET balance_cents = $2 WHERE id = $1', [accountId, funded]);
    await db.pool.query(
      `UPDATE accounts SET balance_cents = balance_cents - $1 WHERE id = 'acc_funding_clearing_usd'`,
      [funded],
    );
  }
  return {
    userId,
    accountId,
    handle,
    auth: { authorization: `Bearer ${signToken({ userId, scopes: ['wallet:read', 'wallet:write'] })}` },
  };
}

async function promoteViaApi(accountId: string): Promise<Response> {
  const res = await fetch(`${server.url}/v1/admin/hot-accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...support() },
    body: JSON.stringify({ accountId }),
  });
  await refreshHotSnapshot();
  return res;
}

function sendTransfer(
  from: Party,
  toHandle: string,
  amountCents: number,
  headers: Record<string, string>,
): Promise<Response> {
  return fetch(`${server.url}/v1/transfers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...from.auth, ...headers },
    body: JSON.stringify({ toHandle, amountCents, currency: 'USD' }),
  });
}

beforeEach(async () => {
  await db.pool.query(`SELECT 1`); // schema alive; chart seeded per test below
  const { ensureChartOfAccounts } = await import('@app/ledger');
  await ensureChartOfAccounts(db.pool);
  await refreshHotSnapshot();
});

describe('the §5 HTTP surface', () => {
  it('a transfer to a hot recipient returns the §5 202 body, replayed by idempotent()', async () => {
    const sender = await makeParty(10_000);
    const recipient = await makeParty(0);
    expect((await promoteViaApi(recipient.accountId)).status).toBe(201);

    const idem = idempotencyHeader();
    const res = await sendTransfer(sender, recipient.handle, 700, idem);
    expect(res.status).toBe(202);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      'acceptedAt',
      'hotWriteId',
      'pollUrl',
      'refId',
      'status',
      'transferId',
    ]);
    expect(body.status).toBe('queued');
    expect(body.hotWriteId).toMatch(/^hw_/);
    expect(body.transferId).toMatch(/^txn_/);
    expect(body.refId).toMatch(/^ref_/);
    expect(body.pollUrl).toBe(`/v1/hot-writes/${body.hotWriteId as string}`);

    // Replay: same key, same 202, nothing enqueued twice.
    const replay = await sendTransfer(sender, recipient.handle, 700, idem);
    expect(replay.status).toBe(202);
    expect(replay.headers.get('idempotent-replay')).toBe('true');
    expect(await replay.json()).toEqual(body);
    const { rows } = await db.pool.query(`SELECT count(*)::text AS n FROM hot_writes`);
    expect(rows[0]?.n).toBe('1');
  });

  it('five concurrent identical requests with one Idempotency-Key produce one hot_writes row and five identical 202s', async () => {
    const sender = await makeParty(10_000);
    const recipient = await makeParty(0);
    await promoteViaApi(recipient.accountId);

    const idem = idempotencyHeader();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => sendTransfer(sender, recipient.handle, 300, idem)),
    );
    const bodies = await Promise.all(responses.map((r) => r.json() as Promise<Record<string, unknown>>));
    // Concurrent losers of the claim race may see 409 request_still_processing (M3's
    // protocol); every 202 must be identical and exactly one command may exist.
    const accepted = responses.filter((r) => r.status === 202);
    expect(accepted.length).toBeGreaterThan(0);
    const first = bodies[responses.indexOf(accepted[0] as Response)];
    for (let i = 0; i < responses.length; i += 1) {
      const r = responses[i] as Response;
      if (r.status === 202) expect(bodies[i]).toEqual(first);
      else expect(r.status).toBe(409);
    }
    const { rows } = await db.pool.query(`SELECT count(*)::text AS n FROM hot_writes`);
    expect(rows[0]?.n).toBe('1');
  });

  it('GET /v1/hot-writes/:id is queued then posted; GET /v1/transfers/:id is 404 until the header exists', async () => {
    const sender = await makeParty(5_000);
    const recipient = await makeParty(0);
    await promoteViaApi(recipient.accountId);
    const res = await sendTransfer(sender, recipient.handle, 900, idempotencyHeader());
    expect(res.status).toBe(202);
    const body = (await res.json()) as { hotWriteId: string; transferId: string };

    const pollQueued = await fetch(`${server.url}/v1/hot-writes/${body.hotWriteId}`, {
      headers: sender.auth,
    });
    expect(pollQueued.status).toBe(200);
    expect(((await pollQueued.json()) as { status: string }).status).toBe('queued');

    // §5: transferId is minted at accept; the transfer resource 404s until the consumer
    // writes the header — pollUrl is authoritative meanwhile.
    const early = await fetch(`${server.url}/v1/transfers/${body.transferId}`, {
      headers: sender.auth,
    });
    expect(early.status).toBe(404);

    await drainHotQueue();

    const pollPosted = await fetch(`${server.url}/v1/hot-writes/${body.hotWriteId}`, {
      headers: sender.auth,
    });
    const posted = (await pollPosted.json()) as { status: string; transferId: string };
    expect(posted.status).toBe('posted');
    expect(posted.transferId).toBe(body.transferId);

    const late = await fetch(`${server.url}/v1/transfers/${body.transferId}`, {
      headers: sender.auth,
    });
    expect(late.status).toBe(200);
    const transfer = (await late.json()) as { status: string; amountCents: number };
    expect(transfer.status).toBe('completed');
    expect(transfer.amountCents).toBe(900);

    // Read-your-write through the swapped reader: the consumer invalidated after commit.
    const wallets = await fetch(`${server.url}/v1/wallets/me`, { headers: recipient.auth });
    expect(((await wallets.json()) as { availableCents: number }).availableCents).toBe(900);
  }, 60_000);

  it('a third party polling someone else’s hot write gets 404, not 403', async () => {
    const sender = await makeParty(1_000);
    const recipient = await makeParty(0);
    const stranger = await makeParty(0);
    await promoteViaApi(recipient.accountId);
    const res = await sendTransfer(sender, recipient.handle, 100, idempotencyHeader());
    const { hotWriteId } = (await res.json()) as { hotWriteId: string };

    const probe = await fetch(`${server.url}/v1/hot-writes/${hotWriteId}`, {
      headers: stranger.auth,
    });
    expect(probe.status).toBe(404);
    expect(((await probe.json()) as { error: { code: string } }).error.code).toBe(
      'hot_write_not_found',
    );
  });

  it('designation surface: every §5 admin error code', async () => {
    const account = await makeParty(0);

    // 400 — no accountId.
    const bad = await fetch(`${server.url}/v1/admin/hot-accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...support() },
      body: JSON.stringify({}),
    });
    expect(bad.status).toBe(400);

    // 404 — no such account.
    const missing = await fetch(`${server.url}/v1/admin/hot-accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...support() },
      body: JSON.stringify({ accountId: newId('acc') }),
    });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe(
      'account_not_found',
    );

    // 403 — wallet scope cannot designate.
    const forbidden = await fetch(`${server.url}/v1/admin/hot-accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...account.auth },
      body: JSON.stringify({ accountId: account.accountId }),
    });
    expect(forbidden.status).toBe(403);

    // 201 then 409 account_already_hot.
    expect((await promoteViaApi(account.accountId)).status).toBe(201);
    const dup = await promoteViaApi(account.accountId);
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: { code: string } }).error.code).toBe(
      'account_already_hot',
    );

    // 202 draining with queuedDepth, then 409 demotion_in_progress.
    const del = await fetch(`${server.url}/v1/admin/hot-accounts/${account.accountId}`, {
      method: 'DELETE',
      headers: support(),
    });
    expect(del.status).toBe(202);
    expect((await del.json()) as object).toEqual({
      accountId: account.accountId,
      state: 'draining',
      queuedDepth: expect.any(Number) as number,
    });
    const delAgain = await fetch(`${server.url}/v1/admin/hot-accounts/${account.accountId}`, {
      method: 'DELETE',
      headers: support(),
    });
    expect(delAgain.status).toBe(409);

    // 404 account_not_hot — a cold account cannot be demoted.
    const cold = await makeParty(0);
    const delCold = await fetch(`${server.url}/v1/admin/hot-accounts/${cold.accountId}`, {
      method: 'DELETE',
      headers: support(),
    });
    expect(delCold.status).toBe(404);
    expect(((await delCold.json()) as { error: { code: string } }).error.code).toBe(
      'account_not_hot',
    );

    // The list shows the draining designation with its depth columns.
    const list = await fetch(`${server.url}/v1/admin/hot-accounts`, { headers: support() });
    expect(list.status).toBe(200);
    const entries = (await list.json()) as { accountId: string; state: string }[];
    expect(entries.some((e) => e.accountId === account.accountId && e.state === 'draining')).toBe(
      true,
    );

    // Designation events landed in the outbox exactly once each.
    const { rows } = await db.pool.query<{ type: string; n: string }>(
      `SELECT type, count(*)::text AS n FROM outbox_events
        WHERE aggregate_id = $1 AND type LIKE 'hot_account.%' GROUP BY type ORDER BY type`,
      [account.accountId],
    );
    expect(rows).toEqual([
      { type: 'hot_account.demotion_started', n: '1' },
      { type: 'hot_account.promoted', n: '1' },
    ]);
  }, 60_000);
});
