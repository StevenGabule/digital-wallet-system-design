/** §9 finance-ops queue — the two-operator race, four eyes, the legality table,
 * immutable resolutions, and the HTTP surface. */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 60_000 });
import { newId } from '@app/core';
import { authHeader, useTestDynamoTable, useTestSchema, useTestServer } from '@app/test-support';
import { ensureChartOfAccounts } from '@app/ledger';
import { ensureSettlementBucket } from '@app/rails';
import { approveResolution, assignBreak, resolveBreak } from '../src/breaks.ts';
import { ingestSettlementFile } from '../src/ingest.ts';
import { reconRoutes } from '../src/routes.ts';
import { achFile, achRow, balances, codeOf, nextTrace, pendingTopup, run, uploadFile } from './helpers.ts';

const db = useTestSchema();
useTestDynamoTable(); // idempotent() on /resolve and /runs claims through Dynamo
const server = useTestServer(reconRoutes());

beforeAll(async () => {
  await ensureSettlementBucket();
});

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

const SUSPENSE = 'acc_suspense_usd';
const FEE_REVENUE = 'acc_fee_revenue_usd';

/** An unmatched_in_file break with money parked in suspense, made the honest way:
 * ingest a file containing a record nobody expected. */
async function orphanBreak(amount = 700): Promise<{ breakId: string; version: number; recordId: string }> {
  const { bucket, key } = await uploadFile(achFile([achRow({ trace: nextTrace(), amount })]));
  const r = await run(() =>
    ingestSettlementFile({ rail: 'bank_ach', s3Bucket: bucket, s3Key: key, trigger: 'manual' }));
  const { rows } = await db.pool.query<{ id: string; version: number; record_id: string }>(
    `SELECT b.id, b.version, b.record_id FROM recon_breaks b
      WHERE b.detected_by_run_id = $1 AND b.classification = 'unmatched_in_file'`,
    [r.runId]);
  const b = rows[0] as { id: string; version: number; record_id: string };
  return { breakId: b.id, version: b.version, recordId: b.record_id };
}

describe('§9 the two-operator race', () => {
  it('two CONCURRENT resolves: one resolution row, one posting, the loser 409s', async () => {
    const b = await orphanBreak(800);
    const feeBefore = (await balances(db, [FEE_REVENUE]))[FEE_REVENUE]?.balance ?? 0;
    const attempt = (actor: string) => run(() =>
      resolveBreak({
        breakId: b.breakId, action: 'write_off', actorId: actor,
        expectedVersion: b.version, note: 'sweep to revenue',
      }));
    const results = await Promise.allSettled([attempt(newId('agt')), attempt(newId('agt'))]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(['break_version_conflict', 'break_already_resolved'])
      .toContain(codeOf(rejected[0]?.reason));

    const { rows: res } = await db.pool.query(
      `SELECT 1 FROM recon_resolutions WHERE break_id = $1`, [b.breakId]);
    expect(res).toHaveLength(1);
    const { rows: postings } = await db.pool.query(
      `SELECT 1 FROM recon_postings WHERE break_id = $1 AND kind = 'resolution'`, [b.breakId]);
    expect(postings).toHaveLength(1);
    // The suspense position moved to fee_revenue exactly once (write_off of an inbound
    // parking: suspense was credited, so revenue takes the credit).
    expect(((await balances(db, [FEE_REVENUE]))[FEE_REVENUE]?.balance ?? 0) - feeBefore).toBe(800);
  });

  it('a stale expectedVersion is rejected after an assign bumped it', async () => {
    const b = await orphanBreak(300);
    await run(() => assignBreak({
      breakId: b.breakId, assigneeId: newId('agt'), actorId: newId('agt'), expectedVersion: b.version,
    }));
    await expect(run(() => resolveBreak({
      breakId: b.breakId, action: 'write_off', actorId: newId('agt'),
      expectedVersion: b.version, note: 'stale',
    }))).rejects.toMatchObject({ code: 'break_version_conflict' });
  });

  it('resolving a suspense break clears the position back to zero effect', async () => {
    const b = await orphanBreak(1_234);
    const target = await pendingTopup(db, { amount: 1 }); // any wallet to receive it
    const before = (await balances(db, [SUSPENSE, target.walletId]))[SUSPENSE]?.balance ?? 0;
    const r = await run(() => resolveBreak({
      breakId: b.breakId, action: 'reclassify_to_account', actorId: newId('agt'),
      expectedVersion: b.version, targetAccountId: target.walletId, note: 'identified the movement',
    }));
    expect(r.state).toBe('resolved');
    expect(r.postingRefId).toMatch(/^rcn_[0-9a-f]{24}$/);
    const after = await balances(db, [SUSPENSE, target.walletId]);
    expect((after[SUSPENSE]?.balance ?? 0) - before).toBe(-1_234);
    expect(after[target.walletId]?.balance).toBe(1_234); // the wallet got the cash
  });
});

describe('§9 four eyes (local rule, §6.7)', () => {
  it('an over-threshold reclassify into a wallet parks at 202, self-approve 422, second agent posts once', async () => {
    const b = await orphanBreak(60_000); // over the $500 default threshold
    const wallet = await pendingTopup(db, { amount: 1 });
    const proposer = newId('agt');
    const first = await run(() => resolveBreak({
      breakId: b.breakId, action: 'reclassify_to_account', actorId: proposer,
      expectedVersion: b.version, targetAccountId: wallet.walletId, note: 'big one',
    }));
    expect(first.state).toBe('pending_approval');
    const walletMid = (await balances(db, [wallet.walletId]))[wallet.walletId]?.balance ?? 0;
    expect(walletMid).toBe(0); // nothing posted yet (the fixture's own cent is pending)

    const { rows: vrows } = await db.pool.query<{ version: number }>(
      `SELECT version FROM recon_breaks WHERE id = $1`, [b.breakId]);
    const version = vrows[0]?.version as number;

    await expect(run(() => approveResolution({
      breakId: b.breakId, approverId: proposer, expectedVersion: version, note: 'me again',
    }))).rejects.toMatchObject({ code: 'approver_must_differ' });

    const approved = await run(() => approveResolution({
      breakId: b.breakId, approverId: newId('agt'), expectedVersion: version, note: 'checked',
    }));
    expect(approved.state).toBe('resolved');
    expect((await balances(db, [wallet.walletId]))[wallet.walletId]?.balance).toBe(60_000);
    const { rows: res } = await db.pool.query<{ actor_id: string; approver_id: string }>(
      `SELECT actor_id, approver_id FROM recon_resolutions WHERE break_id = $1`, [b.breakId]);
    expect(res[0]?.actor_id).toBe(proposer);
    expect(res[0]?.approver_id).not.toBe(proposer);
  });

  it('the distinct-eyes CHECK holds even against direct SQL', async () => {
    const b = await orphanBreak(200);
    const agent = newId('agt');
    await expect(db.pool.query(
      `INSERT INTO recon_resolutions (id, break_id, action, actor_id, approver_id,
                                      before_state, after_state, note)
       VALUES ($1, $2, 'write_off', $3, $3, '{}', '{}', 'self-dealt')`,
      [newId('rrs'), b.breakId, agent],
    )).rejects.toMatchObject({ constraint: 'recon_resolutions_distinct_eyes' });
  });
});

describe('§9 the legality table and immutability', () => {
  it('every action outside the §6.3 table is a 422, table-driven', async () => {
    const b = await orphanBreak(150); // unmatched_in_file
    for (const action of ['no_action_required', 'dismiss_duplicate'] as const) {
      await expect(run(() => resolveBreak({
        breakId: b.breakId, action, actorId: newId('agt'),
        expectedVersion: b.version, note: 'illegal',
      }))).rejects.toMatchObject({ code: 'resolution_action_invalid_for_class' });
    }
    // Still open — the failed attempts changed nothing.
    const { rows } = await db.pool.query<{ state: string }>(
      `SELECT state FROM recon_breaks WHERE id = $1`, [b.breakId]);
    expect(rows[0]?.state).toBe('open');
  });

  it("match_to_expectation names an expectation on the break's own rail: another rail's is a 422 and moves nothing (split 15 V5)", async () => {
    const b = await orphanBreak(700); // bank_ach
    const card = await pendingTopup(db, { amount: 700, rail: 'card_network' });
    await expect(run(() => resolveBreak({
      breakId: b.breakId, action: 'match_to_expectation', actorId: newId('agt'),
      expectedVersion: b.version, targetRefId: card.refId, note: 'wrong rail',
    }))).rejects.toMatchObject({ code: 'resolution_action_invalid_for_class' });

    // Over the four-eyes threshold, too: refused at proposal, never parked for a second operator.
    const big = await orphanBreak(150_000);
    const bigCard = await pendingTopup(db, { amount: 150_000, rail: 'card_network' });
    const suspenseBefore = (await balances(db, [SUSPENSE]))[SUSPENSE];
    await expect(run(() => resolveBreak({
      breakId: big.breakId, action: 'match_to_expectation', actorId: newId('agt'),
      expectedVersion: big.version, targetRefId: bigCard.refId, note: 'wrong rail',
    }))).rejects.toMatchObject({ code: 'resolution_action_invalid_for_class' });

    const { rows } = await db.pool.query<{ state: string }>(
      `SELECT state FROM recon_breaks WHERE id = ANY($1) ORDER BY id`, [[b.breakId, big.breakId]]);
    expect(rows.map((r) => r.state)).toEqual(['open', 'open']);
    const { rows: exps } = await db.pool.query<{ state: string }>(
      `SELECT state FROM settlement_expectations WHERE ref_id = ANY($1)`, [[card.refId, bigCard.refId]]);
    expect(exps.map((e) => e.state)).toEqual(['open', 'open']);
    expect((await balances(db, [card.walletId, bigCard.walletId]))).toEqual({
      [card.walletId]: { balance: 0, pending: 700 }, [bigCard.walletId]: { balance: 0, pending: 150_000 },
    });
    expect((await balances(db, [SUSPENSE]))[SUSPENSE]).toEqual(suspenseBefore);
  });

  it('resolutions are immutable: UPDATE and DELETE error loudly (plan D6)', async () => {
    const b = await orphanBreak(400);
    await run(() => resolveBreak({
      breakId: b.breakId, action: 'route_to_returns', actorId: newId('agt'),
      expectedVersion: b.version, note: 'hand to 05',
    }));
    await expect(db.pool.query(
      `UPDATE recon_resolutions SET note = 'edited' WHERE break_id = $1`, [b.breakId],
    )).rejects.toThrow(/append-only/);
    await expect(db.pool.query(
      `DELETE FROM recon_resolutions WHERE break_id = $1`, [b.breakId],
    )).rejects.toThrow(/append-only/);
  });
});

describe('§9 the HTTP surface', () => {
  const agentAuth = (scopes: string[]): Record<string, string> =>
    authHeader({ userId: newId('agt'), scopes });

  async function call(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}) {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: opts.body !== undefined
        ? { 'content-type': 'application/json', 'idempotency-key': newId('req'), ...opts.headers }
        : { ...opts.headers },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
  }

  it('every route rejects a missing scope, and a non-agent with the scope is forbidden_scope', async () => {
    const cases: Array<[string, string]> = [
      ['GET', '/v1/ops/reconciliation/breaks'],
      ['GET', '/v1/ops/reconciliation/runs'],
      ['GET', '/v1/ops/reconciliation/drift/latest'],
      ['POST', '/v1/ops/reconciliation/breaks/brk_x/assign'],
      ['POST', '/v1/ops/reconciliation/breaks/brk_x/resolve'],
      ['POST', '/v1/ops/reconciliation/breaks/brk_x/approve'],
      ['POST', '/v1/ops/reconciliation/runs'],
    ];
    for (const [method, path] of cases) {
      const noScope = await call(method, path, {
        headers: agentAuth(['wallet:read']),
        ...(method === 'POST' ? { body: {} } : {}),
      });
      expect([401, 403], `${method} ${path}`).toContain(noScope.status);
    }
    const civilian = authHeader({ userId: newId('usr'), scopes: ['recon:read', 'recon:write'] });
    const res = await call('GET', '/v1/ops/reconciliation/breaks', { headers: civilian });
    expect(res.status).toBe(403);
    expect((res.json.error as { code: string }).code).toBe('forbidden_scope');
  });

  it('list → detail with candidates → assign → resolve over HTTP; the queue orders high first', async () => {
    // Two same-amount expectations make the record's candidates ambiguous (§9 P5-refuses).
    const twinA = await pendingTopup(db, { amount: 2_500, trace: null });
    const twinB = await pendingTopup(db, { amount: 2_500, trace: null });
    const { bucket, key } = await uploadFile(achFile([
      achRow({ trace: nextTrace(), amount: 2_500, fs: 'fs_shared' }),
      achRow({ trace: nextTrace(), amount: 150_000 }), // high severity
    ]));
    const ingested = await run(() =>
      ingestSettlementFile({ rail: 'bank_ach', s3Bucket: bucket, s3Key: key, trigger: 'manual' }));

    const auth = agentAuth(['recon:read', 'recon:write']);
    const list = await call('GET', '/v1/ops/reconciliation/breaks?state=open,assigned', { headers: auth });
    expect(list.status).toBe(200);
    const items = list.json.items as Array<{ breakId: string; severity: string; amountCents: number }>;
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items[0]?.severity).toBe('high'); // oldest high first

    const mine = items.find((i) => i.amountCents === 2_500) as { breakId: string };
    const detail = await call('GET', `/v1/ops/reconciliation/breaks/${mine.breakId}`, { headers: auth });
    expect(detail.status).toBe(200);
    const candidates = detail.json.candidates as Array<{ reason: string }>;
    expect(candidates.length).toBe(2);
    expect(candidates.every((c) => c.reason === 'ambiguous')).toBe(true);

    const assignee = newId('agt');
    const assigned = await call('POST', `/v1/ops/reconciliation/breaks/${mine.breakId}/assign`, {
      body: { assigneeId: assignee, expectedVersion: detail.json.version },
      headers: auth,
    });
    expect(assigned.status).toBe(200);

    const resolved = await call('POST', `/v1/ops/reconciliation/breaks/${mine.breakId}/resolve`, {
      body: {
        action: 'match_to_expectation', targetRefId: twinA.refId,
        expectedVersion: (assigned.json as { version: number }).version,
        note: 'operator names the ref P5 refused to guess',
      },
      headers: auth,
    });
    expect(resolved.status, JSON.stringify(resolved.json)).toBe(200);
    expect((await balances(db, [twinA.walletId]))[twinA.walletId]).toEqual({ balance: 2_500, pending: 0 });
    // The OTHER twin is untouched — no guessing happened.
    expect((await balances(db, [twinB.walletId]))[twinB.walletId]).toEqual({ balance: 0, pending: 2_500 });
    void ingested;
  });

  it('POST /runs ingests manually and is idempotent per key', async () => {
    const exp = await pendingTopup(db, { amount: 5_500 });
    const { bucket, key } = await uploadFile(achFile([
      achRow({ trace: exp.trace, amount: 5_500, fs: exp.fsId }),
    ]));
    const auth = agentAuth(['recon:write', 'recon:read']);
    const body = { rail: 'bank_ach', s3Bucket: bucket, s3Key: key };
    const idemKey = newId('req');
    const post = () => fetch(`${server.url}/v1/ops/reconciliation/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idemKey, ...auth },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as Record<string, unknown> }));
    const first = await post();
    expect(first.status).toBe(200);
    expect((first.json as { postingsMade: number }).postingsMade).toBe(1);
    const replay = await post();
    expect((replay.json as { postingsMade: number }).postingsMade).toBe(1); // the CACHED response
    const { rows } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM recon_file_runs WHERE file_id = $1`,
      [(first.json as { fileId: string }).fileId]);
    expect(Number(rows[0]?.n)).toBe(1); // idempotency layer swallowed the replay entirely
  });
});
