/** §9 tests 22–27 — every claim proven with Promise.all against the live database. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 90_000 });
import { afterAll, beforeAll } from 'vitest';
import { resetConfigWith } from '@app/config';
import { useTestSchema } from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts, getBalance } from '@app/ledger';
import {
  captureIntent,
  confirmIntent,
  createIntent,
  expireStale,
  oneShotCharge,
  type IntentRow,
} from '../src/intents.ts';
import { getMerchant, type Merchant } from '../src/merchants.ts';
import { postRefund } from '../src/refunds.ts';
import { runBatch } from '../src/payouts.ts';
import { mintCustomerToken, newQrTokenId } from '../src/qr.ts';
import {
  bankFundingSource,
  fund,
  merchant,
  payer,
  refSum,
  run,
  summedBalance,
  type Payer,
  type TestMerchant,
} from './helpers.ts';

const db = useTestSchema();
const deps = { riskGate: allowAllRiskGate };

// Test 27 is M8's hot-account shape: 50 SERIALIZABLE writers on ONE merchant row. The
// default 5-retry 40001 budget is sized for production spread, not a deliberate pile-up —
// the mitigation for sustained heat is split 12's. Correctness (zero lost updates) is
// what this file proves.
beforeAll(async () => {
  await resetConfigWith({ DB_TX_MAX_RETRIES: '12' });
});
afterAll(async () => {
  await resetConfigWith({});
});

let seeded: TestMerchant;
let m: Merchant;
let p: Payer;

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  seeded = await merchant(db, { feeBps: 250 });
  m = (await getMerchant(seeded.id)) as Merchant;
  p = await payer(db, { funded: 100_000 });
});

const settle = (work: Promise<unknown>[]) => Promise.allSettled(work);
const codeOf = (r: PromiseSettledResult<unknown>): string =>
  r.status === 'rejected' ? ((r.reason as { code?: string }).code ?? String(r.reason)) : 'ok';

async function cpmToken(owner: Payer, maxCents: number): Promise<{ jti: string }> {
  const jti = newQrTokenId();
  await db.pool.query(
    `INSERT INTO wallet_qr_tokens (id, user_id, wallet_account_id, max_amount_cents, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '60 seconds')`,
    [jti, owner.userId, owner.walletId, maxCents],
  );
  mintCustomerToken({ jti, maxAmountCents: maxCents, expiresAt: new Date(Date.now() + 60_000) });
  return { jti };
}

describe('concurrency (§9)', () => {
  it('22: two concurrent confirms → exactly one hold, no double money', async () => {
    const intent = await run(() => createIntent(m, { amountCents: 5_000, captureMethod: 'manual' }));
    const results = await settle([
      run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps)),
      run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps)),
    ]);
    // Either both return the (idempotent) confirmed intent or one hits a state conflict —
    // never two holds, never two debits.
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const { rows: holds } = await db.pool.query(`SELECT id FROM holds WHERE saga_id = $1`, [intent.id]);
    expect(holds).toHaveLength(1);
    expect(Number((await getBalance(p.walletId)).availableCents)).toBe(95_000);
  });

  it('22b: two concurrent automatic confirms → one capture, three legs, one header', async () => {
    const intent = await run(() => createIntent(m, { amountCents: 5_000 }));
    const results = await settle([
      run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps)),
      run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps)),
    ]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const { rows } = await db.pool.query<{ ref_id: string }>(
      `SELECT ref_id FROM payment_intents WHERE id = $1`,
      [intent.id],
    );
    const { rows: legs } = await db.pool.query(`SELECT id FROM ledger_entries WHERE ref_id = $1`, [
      rows[0]?.ref_id,
    ]);
    expect(legs).toHaveLength(3);
    const { rows: headers } = await db.pool.query(`SELECT id FROM transactions WHERE ref_id = $1`, [
      rows[0]?.ref_id,
    ]);
    expect(headers).toHaveLength(1);
    expect(await summedBalance(db, p.walletId)).toBe(95_000);
  });

  it('23: capture races the expiry sweeper → exactly one terminal state, hold released once', async () => {
    const intent = await run(() => createIntent(m, { amountCents: 5_000, captureMethod: 'manual' }));
    const confirmed = await run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps));
    await db.pool.query(`UPDATE payment_intents SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      intent.id,
    ]);

    const results = await settle([
      run(() => captureIntent(m, intent.id)),
      run(() => expireStale()),
    ]);
    const { rows } = await db.pool.query<{ state: string }>(
      `SELECT state FROM payment_intents WHERE id = $1`,
      [intent.id],
    );
    expect(['captured', 'expired']).toContain(rows[0]?.state);
    const { rows: hold } = await db.pool.query<{ state: string }>(`SELECT state FROM holds WHERE id = $1`, [
      confirmed.hold_id,
    ]);
    expect(hold[0]?.state).toBe('released');

    if (rows[0]?.state === 'captured') {
      // Money moved exactly once.
      expect(await summedBalance(db, m.payoutAccountId as string)).toBe(4_875);
    } else {
      expect(codeOf(results[0] as PromiseSettledResult<unknown>)).not.toBe('ok');
      expect(await summedBalance(db, m.payoutAccountId as string)).toBe(0);
      expect(Number((await getBalance(p.walletId)).availableCents)).toBe(100_000);
    }
  });

  it('24: the same cpm token at two merchants → one payment, one qr_token_consumed, one debit', async () => {
    const other = await merchant(db, { feeBps: 250 });
    const m2 = (await getMerchant(other.id)) as Merchant;
    const { jti } = await cpmToken(p, 10_000);

    const results = await settle([
      run(() =>
        oneShotCharge(
          { merchant: m, payerUserId: p.userId, amountCents: 4_000, channel: 'qr_customer', cpmJti: jti },
          deps,
        ),
      ),
      run(() =>
        oneShotCharge(
          { merchant: m2, payerUserId: p.userId, amountCents: 4_000, channel: 'qr_customer', cpmJti: jti },
          deps,
        ),
      ),
    ]);
    const codes = results.map(codeOf).sort();
    expect(codes.filter((c) => c === 'ok')).toHaveLength(1);
    expect(codes).toContain('qr_token_consumed');
    expect(await summedBalance(db, p.walletId)).toBe(96_000); // debited ONCE
    const { rows } = await db.pool.query(`SELECT id FROM payment_intents WHERE state = 'captured'`);
    expect(rows).toHaveLength(1);
  });

  it('25: two refunds that together exceed the remainder → one 422, refunded_cents ≤ amount_cents', async () => {
    const intent = (await run(() =>
      oneShotCharge({ merchant: m, payerUserId: p.userId, amountCents: 10_000, channel: 'online' }, deps),
    )) as IntentRow;
    const refundArgs = (ref: string) => ({
      paymentIntentId: intent.id,
      merchantRefundRef: ref,
      amountCents: 7_000,
      reason: 'requested_by_customer' as const,
      initiatedBy: 'merchant' as const,
      actorId: m.ownerUserId,
    });
    const results = await settle([
      run(() => postRefund(refundArgs('a'))),
      run(() => postRefund(refundArgs('b'))),
    ]);
    const codes = results.map(codeOf).sort();
    expect(codes.filter((c) => c === 'ok')).toHaveLength(1);
    expect(codes).toContain('refund_exceeds_remaining');
    const { rows } = await db.pool.query<{ refunded_cents: string; amount_cents: string }>(
      `SELECT refunded_cents::text AS refunded_cents, amount_cents::text AS amount_cents
         FROM payment_intents WHERE id = $1`,
      [intent.id],
    );
    expect(Number(rows[0]?.refunded_cents)).toBeLessThanOrEqual(Number(rows[0]?.amount_cents));
  });

  it('26: a refund races the payout batch → both settle coherently, nothing negative, ledger zero-sum', async () => {
    const fsId = await bankFundingSource(db, seeded.ownerUserId);
    await db.pool.query(`UPDATE merchants SET payout_funding_source_id = $2 WHERE id = $1`, [m.id, fsId]);
    const intent = (await run(() =>
      oneShotCharge({ merchant: m, payerUserId: p.userId, amountCents: 10_000, channel: 'online' }, deps),
    )) as IntentRow;

    const results = await settle([
      run(() =>
        postRefund({
          paymentIntentId: intent.id,
          merchantRefundRef: 'race',
          reason: 'requested_by_customer',
          initiatedBy: 'merchant',
          actorId: m.ownerUserId,
        }),
      ),
      run(() => runBatch(new Date())),
    ]);
    expect(results.every((r) => r.status === 'fulfilled' || codeOf(r) !== 'deadlock_detected')).toBe(true);

    // Whatever the interleaving: merchant_payout never negative, whole ledger sums to zero.
    const { rows: neg } = await db.pool.query(
      `SELECT id FROM accounts WHERE balance_cents < 0 AND kind IN ('user_wallet','merchant_payout')`,
    );
    expect(neg).toHaveLength(0);
    const { rows: sum } = await db.pool.query<{ s: string }>(
      `SELECT coalesce(sum(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0)::text AS s
         FROM ledger_entries`,
    );
    expect(Number(sum[0]?.s)).toBe(0);
  });

  it('27: 50 concurrent captures against one merchant → no deadlock, balance = Σ nets (the hot account, pre-12)', async () => {
    // Setup is sequential on purpose: 50 parallel fundings all debit the one clearing
    // account and exhaust the 40001 retry budget — the CLAIM here is about captures.
    const payers = [] as Payer[];
    for (let i = 0; i < 50; i += 1) payers.push(await payer(db, { funded: 1_000 }));
    const results = await settle(
      payers.map((buyer) =>
        run(() =>
          oneShotCharge({ merchant: m, payerUserId: buyer.userId, amountCents: 1_000, channel: 'online' }, deps),
        ),
      ),
    );
    const failures = results.filter((r) => r.status === 'rejected');
    expect(failures.map(codeOf)).toEqual([]); // no deadlocks, no serialization leaks
    // 1000 at 250bps → fee 25, net 975; 50 × 975.
    expect(await summedBalance(db, m.payoutAccountId as string)).toBe(48_750);
    expect(await summedBalance(db, 'acc_fee_revenue_usd')).toBe(1_250);
  });
});
