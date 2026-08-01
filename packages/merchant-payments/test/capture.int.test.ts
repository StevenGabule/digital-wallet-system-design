/** §9 tests 16–21 — the capture posting, asserted by re-summing ledger_entries. */
import { beforeEach, describe, expect, it } from 'vitest';
import { newId } from '@app/core';
import { query, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts, getBalance } from '@app/ledger';
import {
  captureIntent,
  confirmIntent,
  createIntent,
  oneShotCharge,
  type IntentRow,
} from '../src/intents.ts';
import { getMerchant } from '../src/merchants.ts';
import { fund, merchant, payer, refSum, run, summedBalance, type TestMerchant } from './helpers.ts';

const db = useTestSchema();
const deps = { riskGate: allowAllRiskGate };

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

async function charge(m: TestMerchant, amountCents: number, opts: { funded?: number } = {}) {
  const p = await payer(db, { funded: opts.funded ?? amountCents });
  const mm = await getMerchant(m.id);
  // Cold accounts throughout this suite: the split-12 queued arm is unreachable here.
  const intent = (await run(() =>
    oneShotCharge({ merchant: mm!, payerUserId: p.userId, amountCents, channel: 'online' }, deps),
  )) as IntentRow;
  return { p, intent };
}

describe('capture posting (§6.2)', () => {
  it('16: three-leg capture sums to zero per ref_id and re-summed entries match balance_cents', async () => {
    const m = await merchant(db, { feeBps: 250 });
    const { intent } = await charge(m, 10_000);

    expect(intent.state).toBe('captured');
    expect(Number(intent.fee_cents)).toBe(250);
    expect(Number(intent.net_cents)).toBe(9_750);
    expect(await refSum(db, intent.ref_id as string)).toBe(0);

    const { rows: legs } = await db.pool.query(
      `SELECT account_id, direction, amount_cents::int AS cents FROM ledger_entries WHERE ref_id = $1`,
      [intent.ref_id],
    );
    expect(legs).toHaveLength(3);

    // Re-sum vs cache, for every account the capture touched.
    for (const accountId of [m.payoutAccountId, intent.payer_account_id as string, 'acc_fee_revenue_usd']) {
      const { rows } = await db.pool.query<{ balance_cents: string }>(
        `SELECT balance_cents::text AS balance_cents FROM accounts WHERE id = $1`,
        [accountId],
      );
      expect(await summedBalance(db, accountId)).toBe(Number(rows[0]?.balance_cents));
    }
    expect(await summedBalance(db, m.payoutAccountId)).toBe(9_750);
  });

  it('17: two-leg capture for a zero-fee merchant produces no fee_revenue row', async () => {
    const m = await merchant(db, { feeBps: 0, feeFixedCents: 0 });
    const { intent } = await charge(m, 5_000);
    const { rows } = await db.pool.query(
      `SELECT account_id FROM ledger_entries WHERE ref_id = $1`,
      [intent.ref_id],
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((r: { account_id: string }) => r.account_id)).not.toContain('acc_fee_revenue_usd');
  });

  it('18: automatic capture is one transaction — insufficient funds leaves no entries, no state change', async () => {
    const m = await merchant(db);
    const p = await payer(db, { funded: 100 }); // less than the charge
    const mm = await getMerchant(m.id);
    await expect(
      run(() =>
        oneShotCharge({ merchant: mm!, payerUserId: p.userId, amountCents: 10_000, channel: 'online' }, deps),
      ),
    ).rejects.toMatchObject({ code: 'insufficient_funds' });

    const { rows: intents } = await db.pool.query(`SELECT * FROM payment_intents`);
    expect(intents).toHaveLength(0); // §5.3: no partially-completed in-store payment
    expect(await summedBalance(db, m.payoutAccountId)).toBe(0);
  });

  it('19+20: manual capture releases the hold and posts in ONE tx; partial capture returns the remainder', async () => {
    const m = await merchant(db, { feeBps: 250 });
    const mm = await getMerchant(m.id);
    const p = await payer(db, { funded: 10_000 });
    const intent = await run(() => createIntent(mm!, { amountCents: 8_000, captureMethod: 'manual' }));
    const confirmed = await run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps));
    expect(confirmed.state).toBe('requires_capture');
    expect(confirmed.hold_id).not.toBeNull();

    // Held: available shrinks, balance does not.
    const held = await getBalance(p.walletId);
    expect(Number(held.availableCents)).toBe(2_000);

    const captured = await run(() => captureIntent(mm!, intent.id, 5_000)); // partial (20)
    expect(captured.state).toBe('captured');
    expect(Number(captured.amount_cents)).toBe(5_000);
    expect(Number(captured.fee_cents)).toBe(125);

    const { rows: holds } = await db.pool.query<{ state: string }>(
      `SELECT state FROM holds WHERE id = $1`,
      [confirmed.hold_id],
    );
    expect(holds[0]?.state).toBe('released');

    const after = await getBalance(p.walletId);
    expect(Number(after.availableCents)).toBe(5_000); // 10000 − 5000 captured; remainder returned
    expect(await refSum(db, captured.ref_id as string)).toBe(0);
  });

  it('21: capture writes exactly one transactions header with type merchant_payment', async () => {
    const m = await merchant(db);
    const { intent } = await charge(m, 3_000);
    const { rows } = await db.pool.query<{ type: string }>(
      `SELECT type FROM transactions WHERE ref_id = $1`,
      [intent.ref_id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type).toBe('merchant_payment');
    const { rows: all } = await db.pool.query(
      `SELECT id FROM transactions WHERE id = $1`,
      [intent.transaction_id],
    );
    expect(all).toHaveLength(1);
  });

  it('capture replay returns the existing capture and posts nothing (44)', async () => {
    const m = await merchant(db);
    const mm = await getMerchant(m.id);
    const p = await payer(db, { funded: 10_000 });
    const intent = await run(() => createIntent(mm!, { amountCents: 4_000, captureMethod: 'manual' }));
    await run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps));
    const first = await run(() => captureIntent(mm!, intent.id));
    const replay = await run(() => captureIntent(mm!, intent.id));
    expect(replay.ref_id).toBe(first.ref_id);
    const { rows } = await db.pool.query(`SELECT id FROM ledger_entries WHERE ref_id = $1`, [first.ref_id]);
    expect(rows.length).toBeLessThanOrEqual(3);
  });
});
