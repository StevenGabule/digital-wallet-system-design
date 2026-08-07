/** §9 tests 60–62 — N1 end to end after a randomized operation storm. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 120_000 });
import { SerializationFailure } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts, wholeLedgerSum } from '@app/ledger';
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
import { merchant, payer, run, type Payer } from './helpers.ts';

const db = useTestSchema();
const deps = { riskGate: allowAllRiskGate };

// Deterministic PRNG: a failure must replay byte-for-byte.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

describe('cross-cutting invariants', () => {
  it('60+61: after a randomized 500-op storm, the whole ledger sums to zero and EVERY ref_id sums to zero', async () => {
    const rand = mulberry32(0xd1_91_7a_11);
    const merchants: Merchant[] = [];
    for (let i = 0; i < 3; i += 1) {
      const seeded = await merchant(db, { feeBps: i === 0 ? 0 : 250 });
      merchants.push((await getMerchant(seeded.id)) as Merchant);
    }
    const payers: Payer[] = [];
    for (let i = 0; i < 5; i += 1) payers.push(await payer(db, { funded: 200_000 }));
    const captured: { id: string; merchant: Merchant; owner: string }[] = [];
    // Vacuity guard input: a storm where nothing applied satisfies every invariant below.
    let applied = 0;

    for (let op = 0; op < 500; op += 1) {
      const m = merchants[Math.floor(rand() * merchants.length)] as Merchant;
      const p = payers[Math.floor(rand() * payers.length)] as Payer;
      const amount = 20 + Math.floor(rand() * 5_000);
      const kind = rand();
      try {
        if (kind < 0.45) {
          const intent = (await run(() =>
            oneShotCharge({ merchant: m, payerUserId: p.userId, amountCents: amount, channel: 'online' }, deps),
          )) as IntentRow;
          captured.push({ id: intent.id, merchant: m, owner: m.ownerUserId });
          applied += 1;
        } else if (kind < 0.7) {
          const intent = await run(() => createIntent(m, { amountCents: amount, captureMethod: 'manual' }));
          await run(() => confirmIntent(intent.id, { payerUserId: p.userId }, deps));
          if (rand() < 0.8) {
            const partial = Math.max(20, Math.floor(amount * rand()));
            await run(() => captureIntent(m, intent.id, partial));
            captured.push({ id: intent.id, merchant: m, owner: m.ownerUserId });
          } else {
            await db.pool.query(
              `UPDATE payment_intents SET expires_at = now() - interval '1 second' WHERE id = $1`,
              [intent.id],
            );
            await run(() => expireStale());
          }
          applied += 1;
        } else if (captured.length > 0) {
          const target = captured[Math.floor(rand() * captured.length)] as (typeof captured)[number];
          await run(() =>
            postRefund({
              paymentIntentId: target.id,
              merchantRefundRef: `fz-${op}`,
              amountCents: 1 + Math.floor(rand() * 500),
              reason: 'requested_by_customer',
              initiatedBy: 'merchant',
              actorId: target.owner,
            }),
          );
          applied += 1;
        }
      } catch (e) {
        // Domain refusals are legal moves in the storm; broken invariants are not. So is
        // DOCUMENTED retry exhaustion: under full-suite load, 13's audit-chain trigger
        // turns every accounts UPDATE into a 40001 candidate, and a five-retry budget can
        // genuinely run dry — the safe, spec'd outcome (503, nothing committed). The ledger
        // concurrency suite set this pattern; asserting "no operation ever exhausts" is a
        // claim about the host machine's scheduler, not about the ledger.
        if (e instanceof SerializationFailure) continue;
        const code = (e as { code?: string }).code ?? '';
        if (!['insufficient_funds', 'refund_exceeds_remaining', 'amount_below_minimum', 'refund_amount_invalid'].includes(code)) {
          throw e;
        }
      }
    }

    // Without this, every invariant below is satisfied by a storm in which nothing ran.
    expect(applied, 'storm applied too few operations to prove anything').toBeGreaterThan(300);

    expect(await wholeLedgerSum()).toBe(0n); // 60

    // 61: per-ref zero-sum, checked per ref_id across everything the storm wrote.
    const { rows } = await db.pool.query<{ ref_id: string; s: string }>(
      `SELECT ref_id, sum(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END)::text AS s
         FROM ledger_entries GROUP BY ref_id HAVING sum(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END) <> 0`,
    );
    expect(rows).toEqual([]);

    // And the R3 asymmetry held throughout: nothing user- or merchant-owned went negative.
    const { rows: neg } = await db.pool.query(
      `SELECT id, balance_cents FROM accounts
        WHERE kind IN ('user_wallet','merchant_payout') AND balance_cents < 0`,
    );
    expect(neg).toEqual([]);
  });

  it('62: no 07 code path issues UPDATE or DELETE against ledger_entries', async () => {
    // The DB trigger (02, R1) makes mutation impossible at runtime; this pins the SOURCE.
    const { execFileSync } = await import('node:child_process');
    let out = '';
    try {
      out = execFileSync(
        'grep',
        ['-rniE', String.raw`(update|delete)[[:space:]]+(from[[:space:]]+)?ledger_entries`, 'src'],
        { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' },
      );
    } catch {
      // grep exits 1 on zero matches — exactly what this test wants.
    }
    expect(out.trim()).toBe('');
  });
});
