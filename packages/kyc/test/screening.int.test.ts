/**
 * §6.5 — screenMovement's contracts, then the WHOLE POINT of split 03: 02's real P2P path
 * refusing to move money for non-approved subjects, with evidence rows sharing the posting
 * transaction's fate.
 */
import { performance } from 'node:perf_hooks';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '@app/core';
import { signToken } from '@app/auth';
import { withTransaction } from '@app/db';
import {
  authHeader,
  idempotencyHeader,
  useTestDynamoTable,
  useTestSchema,
  useTestServer,
} from '@app/test-support';
import { TestClock } from '@app/clock';
import { allowAllRiskGate, ledgerRoutes } from '@app/ledger';
import { ensureChartOfAccounts } from '../../ledger/src/chart-of-accounts.ts';
import { screenMovement, type ScreeningDeps } from '../src/screening.ts';
import { p2pIdentityGate } from '../src/ledger-adapter.ts';
import { SimulatedSanctionsScreener } from '../src/screeners.ts';
import { submitCip } from '../src/cip.ts';
import { ensureKycKmsKey } from '../src/bootstrap.ts';
import {
  KycNotApprovedError,
  SanctionsBlockedError,
  ScreeningUnavailableError,
} from '../src/errors.ts';
import { ctx, person, seedProfile } from './helpers.ts';

const db = useTestSchema();
useTestDynamoTable();

const clock = new TestClock(new Date('2026-07-10T00:00:00Z'));
const screener = new SimulatedSanctionsScreener({ clock });
const deps: ScreeningDeps = { screener, clock };

const server = useTestServer(
  ledgerRoutes({ riskGate: allowAllRiskGate, identityGate: p2pIdentityGate(deps) }),
);

beforeAll(async () => {
  await ensureKycKmsKey();
});

beforeEach(() => {
  screener.control.reset();
});

/** Approved subject with a live CIP record, stamped current against the screener's list. */
async function approvedSubject(first = 'Jane', last = 'Doe'): Promise<string> {
  const id = await seedProfile(db, { status: 'unverified' });
  await ctx(() => submitCip(id, person({ legalFirstName: first, legalLastName: last })));
  const version = await screener.listVersion();
  await db.pool.query(
    `UPDATE kyc_profiles SET status = 'approved', decided_at = now(),
            screened_list_version = $2, screened_at = now()
      WHERE subject_id = $1`,
    [id, version],
  );
  return id;
}

async function screeningRowsFor(refId: string): Promise<{ decision: string; cached: boolean }[]> {
  const { rows } = await db.pool.query<{ decision: string; cached: boolean }>(
    `SELECT decision, cached FROM sanctions_screenings WHERE ref_id = $1 ORDER BY id`,
    [refId],
  );
  return rows;
}

describe('screenMovement', () => {
  it('gates BOTH parties: an unverified counterparty throws with ITS id', async () => {
    const sender = await approvedSubject();
    const recipient = await seedProfile(db, { status: 'unverified' });
    const err = await ctx(() =>
      screenMovement(
        {
          refId: newId('ref'),
          initiatorId: sender,
          counterparties: [
            { kind: 'user', subjectId: sender },
            { kind: 'user', subjectId: recipient },
          ],
          amountCents: 100,
        },
        deps,
      ),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(KycNotApprovedError);
    expect((err as KycNotApprovedError).subjectId).toBe(recipient);
  });

  it('cached path writes cached:true rows, no screener call — and persist(tx) shares the caller’s fate', async () => {
    const a = await approvedSubject();
    const b = await approvedSubject();
    const refId = newId('ref');
    const screening = await ctx(() =>
      screenMovement(
        {
          refId,
          initiatorId: a,
          counterparties: [
            { kind: 'user', subjectId: a },
            { kind: 'user', subjectId: b },
          ],
          amountCents: 500,
        },
        deps,
      ),
    );
    expect(screener.callCount).toBe(0);
    expect(screening.screeningIds).toHaveLength(2);
    // Nothing on disk until persist.
    expect(await screeningRowsFor(refId)).toHaveLength(0);

    // A rolled-back caller transaction leaves NO clear-decision evidence.
    await expect(
      ctx(() =>
        withTransaction(async (tx) => {
          await screening.persist(tx);
          throw new Error('poster failed');
        }),
      ),
    ).rejects.toThrow(/rolled back/);
    expect(await screeningRowsFor(refId)).toHaveLength(0);

    await ctx(() => withTransaction((tx) => screening.persist(tx)));
    const rows = await screeningRowsFor(refId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.decision === 'clear' && r.cached)).toBe(true);
  });

  it('a list-version bump forces one inline screen, then re-stamps back to the cached path', async () => {
    const a = await approvedSubject('Fresh', 'Stampee');
    screener.control.setListVersion('v-bumped');

    const refId = newId('ref');
    const screening = await ctx(() =>
      screenMovement(
        { refId, initiatorId: a, counterparties: [{ kind: 'user', subjectId: a }], amountCents: 1 },
        deps,
      ),
    );
    expect(screener.callCount).toBe(1); // stale → inline screen (decrypt + vendor)
    await ctx(() => withTransaction((tx) => screening.persist(tx)));

    screener.callCount = 0;
    const screening2 = await ctx(() =>
      screenMovement(
        {
          refId: newId('ref'),
          initiatorId: a,
          counterparties: [{ kind: 'user', subjectId: a }],
          amountCents: 1,
        },
        deps,
      ),
    );
    expect(screener.callCount).toBe(0); // re-stamped by persist → cached again
    await ctx(() => withTransaction((tx) => screening2.persist(tx)));
  });

  it('a hit on an internal party suspends them (T12), persists evidence with NO caller tx, and blocks', async () => {
    const a = await approvedSubject('Norm', 'Match');
    screener.control.setListVersion('v-hit');
    screener.control.program(a, 'hit');

    const refId = newId('ref');
    const err = await ctx(() =>
      screenMovement(
        { refId, initiatorId: a, counterparties: [{ kind: 'user', subjectId: a }], amountCents: 9 },
        deps,
      ),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SanctionsBlockedError);

    const rows = await screeningRowsFor(refId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: 'hit' });
    const { rows: profile } = await db.pool.query(
      `SELECT status FROM kyc_profiles WHERE subject_id = $1`,
      [a],
    );
    expect(profile[0]).toMatchObject({ status: 'suspended' });
    const { rows: cases } = await db.pool.query(
      `SELECT count(*)::int AS n FROM aml_cases WHERE subject_id = $1`,
      [a],
    );
    expect(cases[0]).toMatchObject({ n: 1 });
  });

  it('an external counterparty is screened, cached in Redis, and a hit blocks', async () => {
    const a = await approvedSubject();
    const fsId = newId('fs');
    const input = {
      initiatorId: a,
      counterparties: [
        { kind: 'user' as const, subjectId: a },
        {
          kind: 'external_bank' as const,
          fundingSourceId: fsId,
          accountHolderName: `Holder ${fsId.slice(-6)}`,
          routingNumber: '021000021',
        },
      ],
      amountCents: 250,
    };
    const s1 = await ctx(() => screenMovement({ ...input, refId: newId('ref') }, deps));
    expect(screener.callCount).toBe(1); // external miss → one inline screen
    await ctx(() => withTransaction((tx) => s1.persist(tx)));

    screener.callCount = 0;
    const s2 = await ctx(() => screenMovement({ ...input, refId: newId('ref') }, deps));
    expect(screener.callCount).toBe(0); // Redis 24h cache
    await ctx(() => withTransaction((tx) => s2.persist(tx)));

    screener.control.program(fsId, 'hit');
    screener.control.setListVersion('v-ext-hit'); // new namespace → cache miss → screen → hit
    // The initiator becomes stale on the new version; keep them cached by re-stamping.
    await db.pool.query(
      `UPDATE kyc_profiles SET screened_list_version = 'v-ext-hit' WHERE subject_id = $1`,
      [a],
    );
    await expect(
      ctx(() => screenMovement({ ...input, refId: newId('ref') }, deps)),
    ).rejects.toThrow(SanctionsBlockedError);
    // External hit: nobody internal matched, nobody suspended.
    const { rows } = await db.pool.query(
      `SELECT status FROM kyc_profiles WHERE subject_id = $1`,
      [a],
    );
    expect(rows[0]).toMatchObject({ status: 'approved' });
  });

  it('screener timeout on the inline path → ScreeningUnavailableError (fail closed)', async () => {
    const a = await approvedSubject();
    screener.control.setListVersion('v-stale');
    screener.control.program(a, 'timeout');
    await expect(
      ctx(() =>
        screenMovement(
          {
            refId: newId('ref'),
            initiatorId: a,
            counterparties: [{ kind: 'user', subjectId: a }],
            amountCents: 5,
          },
          deps,
        ),
      ),
    ).rejects.toThrow(ScreeningUnavailableError);
  });

  it('p99 < 50 ms over 200 sequential calls on the cached path', async () => {
    const a = await approvedSubject();
    const b = await approvedSubject();
    const input = {
      initiatorId: a,
      counterparties: [
        { kind: 'user' as const, subjectId: a },
        { kind: 'user' as const, subjectId: b },
      ],
      amountCents: 10,
    };
    const latencies: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const t0 = performance.now();
      await ctx(() => screenMovement({ ...input, refId: newId('ref') }, deps));
      latencies.push(performance.now() - t0);
    }
    latencies.sort((x, y) => x - y);
    const p99 = latencies[198] ?? 0;
    expect(p99, `p50=${latencies[100]?.toFixed(1)}ms p99=${p99.toFixed(1)}ms`).toBeLessThan(50);
  });
});

describe('02’s P2P path through the real seam (plan D3)', () => {
  interface Party {
    userId: string;
    accountId: string;
    handle: string;
    auth: Record<string, string>;
  }

  let n = 0;
  async function party(kyc: 'approved' | 'unverified' | 'suspended', funded = 0): Promise<Party> {
    n += 1;
    const userId =
      kyc === 'approved'
        ? await approvedSubject(`P${n}`, `Party${n}`)
        : await seedProfile(db, { status: kyc });
    const handle = `party${n}x${Math.floor(Math.random() * 100000)}`;
    await db.pool.query(
      `INSERT INTO users (id, handle, phone_e164) VALUES ($1, $2, $3)`,
      [userId, handle, `+1415777${String(1000 + n).slice(-4)}`],
    );
    const accountId = newId('acc');
    await db.pool.query(
      `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
      [accountId, userId],
    );
    if (funded > 0) {
      await db.pool.query(
        `INSERT INTO ledger_entries (id, account_id, ref_id, direction, amount_cents, currency, state, account_shard)
         VALUES ($1, $2, $3, 'credit', $4, 'USD', 'settled', shard_of($2)),
                ($5, 'acc_funding_clearing_usd', $3, 'debit', $4, 'USD', 'settled', shard_of('acc_funding_clearing_usd'))`,
        [newId('led'), accountId, newId('ref'), funded, newId('led')],
      );
      await db.pool.query(`UPDATE accounts SET balance_cents = $2 WHERE id = $1`, [accountId, funded]);
      await db.pool.query(
        `UPDATE accounts SET balance_cents = balance_cents - $1 WHERE id = 'acc_funding_clearing_usd'`,
        [funded],
      );
    }
    return {
      userId,
      accountId,
      handle,
      auth: {
        authorization: `Bearer ${signToken({ userId, scopes: ['wallet:read', 'wallet:write'] })}`,
      },
    };
  }

  async function transfer(from: Party, toHandle: string, amountCents: number) {
    const res = await fetch(`${server.url}/v1/transfers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...from.auth, ...idempotencyHeader() },
      body: JSON.stringify({ toHandle, amountCents, currency: 'USD' }),
    });
    const json = (await res.json()) as { error?: { code?: string; message?: string } };
    return { status: res.status, json };
  }

  it('approved → approved completes; every posted ref_id carries a screening row per counterparty', async () => {
    await ensureChartOfAccounts(db.pool);
    const alice = await party('approved', 100_000);
    const bob = await party('approved');

    const MOVEMENTS = 12;
    for (let i = 0; i < MOVEMENTS; i += 1) {
      const res = await transfer(alice, bob.handle, 100 + i);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    }

    // Evidence-completeness invariant (§9): every p2p ref_id with entries has exactly one
    // screening row per counterparty.
    const { rows } = await db.pool.query<{ ref_id: string; parties: string; evidence: string }>(
      `SELECT t.ref_id,
              (SELECT count(DISTINCT e.account_id) FROM ledger_entries e WHERE e.ref_id = t.ref_id)::text AS parties,
              (SELECT count(*) FROM sanctions_screenings s WHERE s.ref_id = t.ref_id)::text AS evidence
         FROM transactions t WHERE t.type = 'p2p_transfer'`,
    );
    expect(rows.length).toBe(MOVEMENTS);
    for (const row of rows) {
      expect(row.evidence, row.ref_id).toBe(row.parties);
    }
  });

  it('unverified recipient → 403 recipient_kyc_required, nothing posted, generic message', async () => {
    await ensureChartOfAccounts(db.pool);
    const alice = await party('approved', 10_000);
    const eve = await party('unverified');

    const res = await transfer(alice, eve.handle, 500);
    expect(res.status).toBe(403);
    expect(res.json.error?.code).toBe('recipient_kyc_required');
    expect(res.json.error?.message ?? '').not.toMatch(/unverified|kyc|sanction/i);

    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM ledger_entries WHERE account_id = $1`,
      [eve.accountId],
    );
    expect(rows[0]).toMatchObject({ n: 0 });
  });

  it('suspended sender → 403 kyc_suspended; unverified sender → 403 kyc_required', async () => {
    await ensureChartOfAccounts(db.pool);
    const bob = await party('approved');
    const suspended = await party('suspended', 5_000);
    const unverified = await party('unverified', 5_000);

    const s = await transfer(suspended, bob.handle, 100);
    expect([s.status, s.json.error?.code]).toEqual([403, 'kyc_suspended']);

    const u = await transfer(unverified, bob.handle, 100);
    expect([u.status, u.json.error?.code]).toEqual([403, 'kyc_required']);
  });

  it('screener outage on a stale sender → 503 screening_unavailable, retryable, nothing posted', async () => {
    await ensureChartOfAccounts(db.pool);
    const alice = await party('approved', 10_000);
    const bob = await party('approved');
    screener.control.setListVersion('v-outage');
    // bob stays stamped current; alice goes stale and her inline screen times out.
    await db.pool.query(
      `UPDATE kyc_profiles SET screened_list_version = 'v-outage' WHERE subject_id = $1`,
      [bob.userId],
    );
    screener.control.program(alice.userId, 'timeout');

    const res = await transfer(alice, bob.handle, 100);
    expect([res.status, res.json.error?.code]).toEqual([503, 'screening_unavailable']);
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM ledger_entries WHERE account_id = $1`,
      [bob.accountId],
    );
    expect(rows[0]).toMatchObject({ n: 0 });
  });
});
