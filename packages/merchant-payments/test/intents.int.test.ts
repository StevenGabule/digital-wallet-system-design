/** §9 tests 40–43 — every §6.2 transition, including every rejected one. */
import { beforeEach, describe, expect, it } from 'vitest';
import { useTestSchema } from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts, getBalance, type RiskGate } from '@app/ledger';
import {
  cancelIntent,
  captureIntent,
  confirmIntent,
  createIntent,
  expireStale,
  type IntentRow,
} from '../src/intents.ts';
import { getMerchant, type Merchant } from '../src/merchants.ts';
import { fund, merchant, payer, run, type Payer } from './helpers.ts';

const db = useTestSchema();
const deps = { riskGate: allowAllRiskGate };
const blockGate: RiskGate = { assess: async () => ({ decision: 'block', reason: 'risk_blocked' }) };

let m: Merchant;
let p: Payer;

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  const seeded = await merchant(db, { feeBps: 250 });
  m = (await getMerchant(seeded.id)) as Merchant;
  p = await payer(db, { funded: 10_000 });
});

const create = (over: Partial<Parameters<typeof createIntent>[1]> = {}) =>
  run(() => createIntent(m, { amountCents: 5_000, ...over }));

async function expire(intent: IntentRow): Promise<void> {
  await db.pool.query(`UPDATE payment_intents SET expires_at = now() - interval '1 second' WHERE id = $1`, [
    intent.id,
  ]);
}

describe('§6.2, row by row (40)', () => {
  it('create → requires_payer; with payerHandle → requires_confirmation', async () => {
    const plain = await create();
    expect(plain.state).toBe('requires_payer');

    const handled = await payer(db, { funded: 1_000, handle: `h${Date.now() % 1e9}` });
    const { rows } = await db.pool.query<{ handle: string }>(`SELECT handle FROM users WHERE id = $1`, [
      handled.userId,
    ]);
    const bound = await create({ payerHandle: rows[0]?.handle as string });
    expect(bound.state).toBe('requires_confirmation');
    expect(bound.payer_user_id).toBe(handled.userId);
  });

  it('unresolvable payerHandle → 422 payer_not_found', async () => {
    await expect(create({ payerHandle: 'no_such_handle' })).rejects.toMatchObject({ code: 'payer_not_found' });
  });

  it('confirm automatic → captured (rows 3+5); replayed confirm returns the stored capture (row 13)', async () => {
    const intent = await create();
    const captured = await run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps));
    expect(captured.state).toBe('captured');

    const replay = await run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps));
    expect(replay.ref_id).toBe(captured.ref_id);
    const { rows } = await db.pool.query(`SELECT id FROM ledger_entries WHERE ref_id = $1`, [captured.ref_id]);
    expect(rows).toHaveLength(3);
  });

  it('confirm manual → requires_capture with a hold expiring 60s past the intent (row 4)', async () => {
    const intent = await create({ captureMethod: 'manual' });
    const confirmed = await run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps));
    expect(confirmed.state).toBe('requires_capture');
    const { rows } = await db.pool.query<{ delta: number }>(
      `SELECT extract(epoch FROM (h.expires_at - i.expires_at))::int AS delta
         FROM holds h JOIN payment_intents i ON i.hold_id = h.id WHERE i.id = $1`,
      [intent.id],
    );
    expect(rows[0]?.delta).toBe(60);
  });

  it('43: risk block → failed terminal, no entries; terminal rejects everything (row 15)', async () => {
    const intent = await create();
    await expect(
      run(() => confirmIntent(intent.id, { payerUserId: p.userId }, { riskGate: blockGate })),
    ).rejects.toMatchObject({ code: 'risk_blocked', httpStatus: 403 });

    const { rows } = await db.pool.query<{ state: string; failure_code: string }>(
      `SELECT state, failure_code FROM payment_intents WHERE id = $1`,
      [intent.id],
    );
    expect(rows[0]).toMatchObject({ state: 'failed', failure_code: 'risk_blocked' });
    const { rows: entries } = await db.pool.query(
      `SELECT id FROM ledger_entries WHERE account_id = $1`,
      [m.payoutAccountId as string],
    );
    expect(entries).toHaveLength(0); // no money moved

    await expect(run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps))).rejects.toMatchObject({
      code: 'intent_not_confirmable',
    });
  });

  it('41: insufficient funds stays requires_confirmation; a top-up then a fresh confirm succeeds (row 7)', async () => {
    const broke = await payer(db, { funded: 100 });
    const intent = await create();
    await expect(
      run(() => confirmIntent(intent.id, { payerUserId: broke.userId }, deps)),
    ).rejects.toMatchObject({ code: 'insufficient_funds' });

    const { rows } = await db.pool.query<{ state: string }>(
      `SELECT state FROM payment_intents WHERE id = $1`,
      [intent.id],
    );
    expect(rows[0]?.state).toBe('requires_confirmation'); // NOT terminal — load-bearing

    await fund(broke.walletId, 10_000);
    const captured = await run(() => confirmIntent(intent.id, { payerUserId: broke.userId }, deps));
    expect(captured.state).toBe('captured');
  });

  it('capture beyond the authorized amount → 422 (row 8 guard)', async () => {
    const intent = await create({ captureMethod: 'manual' });
    await run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps));
    await expect(run(() => captureIntent(m, intent.id, 6_000))).rejects.toMatchObject({
      code: 'capture_exceeds_authorized',
    });
  });

  it('cancel from requires_capture releases the hold (row 9); captured cannot cancel (row 14)', async () => {
    const intent = await create({ captureMethod: 'manual' });
    const confirmed = await run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps));
    const canceled = await run(() => cancelIntent(m, intent.id, 'requested'));
    expect(canceled.state).toBe('canceled');
    const { rows } = await db.pool.query<{ state: string }>(`SELECT state FROM holds WHERE id = $1`, [
      confirmed.hold_id,
    ]);
    expect(rows[0]?.state).toBe('released');
    expect(Number((await getBalance(p.walletId)).availableCents)).toBe(10_000);

    const done = await create();
    await run(() => confirmIntent(done.id, { payerUserId: p.userId }, deps));
    await expect(run(() => cancelIntent(m, done.id, 'oops'))).rejects.toMatchObject({
      code: 'intent_not_cancelable',
    });
  });

  it('cancel from requires_payer / requires_confirmation (row 11)', async () => {
    const a = await create();
    expect((await run(() => cancelIntent(m, a.id, 'x'))).state).toBe('canceled');
    const handled = await payer(db, { funded: 0, handle: `hh${Date.now() % 1e9}` });
    const { rows } = await db.pool.query<{ handle: string }>(`SELECT handle FROM users WHERE id = $1`, [
      handled.userId,
    ]);
    const b = await create({ payerHandle: rows[0]?.handle as string });
    expect((await run(() => cancelIntent(m, b.id, 'x'))).state).toBe('canceled');
  });

  it('42: the expiry sweeper releases holds, is idempotent, and covers all three live states (rows 10+12)', async () => {
    const unbound = await create();
    const manual = await create({ captureMethod: 'manual' });
    const confirmed = await run(() => confirmIntent(manual.id, { payerUserId: p.userId }, deps));
    await expire(unbound);
    await expire({ ...manual, id: manual.id } as IntentRow);

    const first = await run(() => expireStale());
    expect(first.expired).toBe(2);
    expect(first.holdsReleased).toBe(1);
    const second = await run(() => expireStale());
    expect(second.expired).toBe(0); // idempotent

    const { rows } = await db.pool.query<{ state: string }>(`SELECT state FROM holds WHERE id = $1`, [
      confirmed.hold_id,
    ]);
    expect(rows[0]?.state).toBe('released');
    expect(Number((await getBalance(p.walletId)).availableCents)).toBe(10_000);

    await expect(run(() => confirmIntent(unbound.id, { payerUserId: p.userId }, deps))).rejects.toMatchObject({
      code: 'intent_not_confirmable',
    });
  });

  it('a payerHandle-bound intent rejects a different confirmer', async () => {
    const bound = await payer(db, { funded: 1_000, handle: `hx${Date.now() % 1e9}` });
    const { rows } = await db.pool.query<{ handle: string }>(`SELECT handle FROM users WHERE id = $1`, [
      bound.userId,
    ]);
    const intent = await create({ payerHandle: rows[0]?.handle as string });
    await expect(run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps))).rejects.toMatchObject({
      code: 'not_a_party',
    });
  });

  it('the merchant owner cannot pay their own merchant', async () => {
    const intent = await create();
    await expect(
      run(() => confirmIntent(intent.id, { payerUserId: m.ownerUserId }, deps)),
    ).rejects.toMatchObject({ code: 'payer_is_merchant_owner' });
  });
});
