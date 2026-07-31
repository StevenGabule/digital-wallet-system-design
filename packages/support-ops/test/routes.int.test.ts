/** §5 over HTTP — route enumeration (DoD 1), §9.8 authorization, the frozen user, export. */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3, getConfig } from '@app/config';
import { newId, type Money } from '@app/core';
import { withTransaction, type Tx } from '@app/db';
import { authHeader, useTestSchema, useTestServer } from '@app/test-support';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import { supportRoutes } from '../src/routes.ts';
import { freezeAccount } from '../src/freeze.ts';
import { ensureAuditExportBucket, exportAuditHour } from '../src/export.ts';
import { writeAudit } from '../src/audit.ts';
import { run, wallet } from './helpers.ts';

const db = useTestSchema();
const server = useTestServer(supportRoutes());

const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  run(() => withTransaction(fn, { isolation: 'serializable' }));

const agentAuth = (scopes: string[]): Record<string, string> =>
  authHeader({ userId: newId('agt'), scopes });

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers:
      opts.body !== undefined
        ? { 'content-type': 'application/json', ...opts.headers }
        : { ...opts.headers },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

async function paidTransaction(owner: Awaited<ReturnType<typeof wallet>>) {
  const refId = newId('ref');
  const txnId = newId('txn');
  await inTx(async (tx) => {
    await postEntries(tx, {
      refId,
      legs: [
        { accountId: owner.walletId, direction: 'debit', amountCents: 2_000 as Money },
        { accountId: 'acc_payout_clearing_usd', direction: 'credit', amountCents: 2_000 as Money },
      ],
    });
    await tx.query(
      `INSERT INTO transactions (id, type, status, initiator_id, amount_cents, currency, ref_id)
       VALUES ($1, 'merchant_payment', 'completed', $2, 2000, 'USD', $3)`,
      [txnId, owner.userId, refId],
    );
  });
  return refId;
}

beforeAll(async () => {
  await ensureAuditExportBucket();
});

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

describe('DoD 1 — the router cannot express an arbitrary posting', () => {
  it('no route matches /ledger-entries or /adjust; no support POST accepts accountId+direction+amountCents', async () => {
    const app = server.app;
    const routes = app.printRoutes({ commonPrefix: false });
    expect(routes).not.toContain('ledger-entries');
    expect(routes).not.toContain('adjust');

    // Behavioural version: the reversal endpoint has no input that names an account or a
    // direction — smuggled fields change nothing about the derived legs.
    const owner = await wallet(db, 10_000);
    const refId = await paidTransaction(owner);
    const evil = await call('POST', '/support/reversals', {
      body: {
        shape: 'full_reversal',
        originalRefId: refId,
        reasonCode: 'x',
        accountId: 'acc_fee_revenue_usd', // ignored
        direction: 'credit', // ignored
        legs: [{ accountId: 'acc_fee_revenue_usd', direction: 'credit', amountCents: 999_999 }], // ignored
      },
      headers: agentAuth(['support:reversal:request']),
    });
    expect(evil.status).toBe(201);
    const plan = evil.json.plan as { legs: { accountId: string; amountCents: number }[] };
    // Every leg mirrors the ORIGINAL group — the smuggled account is not among them.
    expect(plan.legs.every((l) => l.accountId !== 'acc_fee_revenue_usd' || l.amountCents <= 2_000)).toBe(true);
    expect(plan.legs.reduce((a, l) => a + l.amountCents, 0)).toBeLessThanOrEqual(4_000);
  });
});

describe('§9.8 authorization', () => {
  it('each /support route rejects a principal missing its scope; a non-agent is 403 even with the scope', async () => {
    const cases: Array<[string, string, string]> = [
      ['GET', '/support/disputes', 'support:dispute:read'],
      ['POST', '/support/reversals', 'support:reversal:request'],
      ['POST', '/support/reversals/rvr_x/approve', 'support:reversal:approve'],
      ['POST', '/support/accounts/usr_x/freeze', 'support:freeze:write'],
      ['GET', '/support/suspense', 'support:reversal:request'],
      ['GET', '/support/audit', 'support:audit:read'],
    ];
    for (const [method, path] of cases) {
      const wrongScope = await call(method, path, {
        headers: agentAuth(['support:dispute:write']),
        ...(method === 'POST' ? { body: {} } : {}),
      });
      expect([401, 403], `${path} wrong scope`).toContain(wrongScope.status);
    }
    // A non-agent principal holding the right scope string is still rejected.
    const civilian = authHeader({ userId: newId('usr'), scopes: ['support:dispute:read'] });
    const res = await call('GET', '/support/disputes', { headers: civilian });
    expect(res.status).toBe(403);
    expect((res.json.error as { code: string }).code).toBe('forbidden_scope');
  });
});

describe('§5.1 the customer surface, incl. the frozen user', () => {
  it('a FROZEN user can open, read, evidence, and withdraw a dispute', async () => {
    const owner = await wallet(db, 10_000);
    const refId = await paidTransaction(owner);
    await inTx((tx) =>
      freezeAccount(tx, { kind: 'system', serviceId: 'risk-scorer' }, {
        accountId: owner.walletId, origin: 'risk', reasonCode: 'velocity',
      }),
    );
    const auth = authHeader({ userId: owner.userId, scopes: ['wallet:read', 'wallet:write'] });

    const opened = await call('POST', '/v1/disputes', {
      body: { refId, reasonCode: 'unauthorized' },
      headers: auth,
    });
    expect(opened.status).toBe(201);
    const disputeId = opened.json.disputeId as string;

    const repeat = await call('POST', '/v1/disputes', {
      body: { refId, reasonCode: 'unauthorized' },
      headers: auth,
    });
    expect(repeat.status).toBe(200);
    expect(repeat.json.disputeId).toBe(disputeId);

    const listed = await call('GET', '/v1/disputes', { headers: auth });
    expect((listed.json.disputes as unknown[]).length).toBeGreaterThanOrEqual(1);

    const evidence = await call('POST', `/v1/disputes/${disputeId}/evidence`, {
      body: { contentType: 'application/pdf', byteSize: 1024, sha256: '0'.repeat(64) },
      headers: auth,
    });
    expect(evidence.status).toBe(201);
    expect(String(evidence.json.uploadUrl)).toContain('X-Amz'); // a presigned PUT

    const stranger = authHeader({ userId: newId('usr'), scopes: ['wallet:read'] });
    const denied = await call('GET', `/v1/disputes/${disputeId}`, { headers: stranger });
    expect(denied.status).toBe(403);

    const withdrawn = await call('POST', `/v1/disputes/${disputeId}/withdraw`, {
      body: {},
      headers: auth,
    });
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.json).toMatchObject({ status: 'closed', resolution: 'withdrawn' });
  });

  it('four-eyes over HTTP: request, self-approve 403, second agent approves, audit is readable', async () => {
    const owner = await wallet(db, 200_000);
    const refId = await paidTransaction(owner);
    await db.pool.query(`UPDATE transactions SET amount_cents = 60000 WHERE ref_id = $1`, [refId]);
    await db.pool.query(
      `UPDATE ledger_entries SET amount_cents = amount_cents WHERE ref_id = $1`,
      [refId],
    ).catch(() => undefined); // entries immutable — the header drives the cap; legs stay 2000

    const requester = newId('agt');
    const requesterAuth = authHeader({ userId: requester, scopes: ['support:reversal:request', 'support:reversal:approve'] });
    const created = await call('POST', '/support/reversals', {
      body: { shape: 'partial_reversal', originalRefId: refId, amountCents: 55_000, reasonCode: 'agent_error' },
      headers: requesterAuth,
    });
    expect(created.status).toBe(201);
    expect(created.json.requiresApproval).toBe(true);
    const requestId = created.json.requestId as string;

    const selfApprove = await call('POST', `/support/reversals/${requestId}/approve`, {
      body: {},
      headers: requesterAuth,
    });
    expect(selfApprove.status).toBe(403);

    const approver = agentAuth(['support:reversal:approve']);
    const approved = await call('POST', `/support/reversals/${requestId}/approve`, {
      body: {},
      headers: approver,
    });
    expect(approved.status).toBe(200);
    expect(approved.json.status).toBe('executed');

    const audit = await call('GET', `/support/audit?subjectKind=reversal_request&subjectId=${requestId}`, {
      headers: agentAuth(['support:audit:read']),
    });
    expect(audit.status).toBe(200);
    const actions = (audit.json.records as { action: string }[]).map((r) => r.action).sort();
    expect(actions).toContain('reversal.request');
    expect(actions).toContain('reversal.approve');
    expect(actions).toContain('reversal.execute');
  });
});

describe('§9.7 the hourly export', () => {
  it('writes NDJSON matching the table to the Object-Locked bucket', async () => {
    const actor = newId('agt');
    await inTx((tx) =>
      writeAudit(tx, {
        correlationId: 'corr',
        actorKind: 'agent',
        actorId: actor,
        actorScopes: ['support:freeze:write'],
        action: 'test.export',
        subjectKind: 'account',
        subjectId: 'acc_x',
        before: null,
        after: { ok: true },
      }),
    );
    const { rows } = await db.pool.query<{ occurred_at: Date }>(
      `SELECT occurred_at FROM audit.support_actions WHERE chain_key = $1`,
      [actor],
    );
    const hour = rows[0]?.occurred_at as Date;
    const { key, records } = await run(() => exportAuditHour(hour));
    expect(records).toBeGreaterThanOrEqual(1);

    const object = await s3().send(
      new GetObjectCommand({ Bucket: getConfig().support.auditExportBucket, Key: key }),
    );
    const body = (await object.Body?.transformToString('utf8')) ?? '';
    const lines = body.trimEnd().split('\n').map((l) => JSON.parse(l) as { chain_key: string; action: string });
    expect(lines.some((l) => l.chain_key === actor && l.action === 'test.export')).toBe(true);
  });
});
