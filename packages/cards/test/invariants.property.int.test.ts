/**
 * Split 14 §9 — a seeded random sequence of network messages (decisions, increments,
 * reversals, clearings of every shape, refunds, expiry, freezes, replays), then the invariants
 * that must hold whatever order they landed in. Seeded, so a failure replays from the seed.
 */
import { findDrift, wholeLedgerSum } from '@app/ledger';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import { CARD_SETTLEMENT } from '../src/movements.ts';
import { expireCardAuthorizations } from '../src/network.ts';
import { IssuingNetworkDriver, type SignedNetworkMessage } from '../src/network-driver.ts';
import { balanceOf, cardholder, type Cardholder, deliver, issued, setMode, withCtx } from './helpers.ts';

const SEED = 0x14_ca2d;

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

const db = useTestSchema();
const network = new IssuingNetworkDriver();

describe('§9 card invariants under a random message sequence', () => {
  it('every invariant holds after 300 mixed messages', { timeout: 180_000 }, async () => {
    await setMode(db, 'full');
    const rng = makeRng(SEED);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)] as T;
    const amount = (max: number): number => Math.floor(rng() * max) + 1;

    const holders: Cardholder[] = [];
    const tokens: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const h = await cardholder(db, 20_000);
      holders.push(h);
      tokens.push((await issued(db, h)).token);
      tokens.push((await issued(db, h)).token); // two cards on one wallet: shared funds
    }
    const authIds: Array<{ token: string; id: string }> = [];
    const sent: SignedNetworkMessage[] = [];
    let n = 0;

    for (let step = 0; step < 300; step += 1) {
      const roll = rng();
      const token = pick(tokens);
      let msg: SignedNetworkMessage;
      if (roll < 0.3 || authIds.length === 0) {
        const id = `nau_p${(n += 1).toString().padStart(8, '0')}`;
        authIds.push({ token, id });
        msg = await network.authorize(token, { amountCents: amount(4_000), authorizationId: id });
      } else if (roll < 0.4) {
        const a = pick(authIds);
        msg = await network.increment(a.token, a.id, amount(1_000));
      } else if (roll < 0.5) {
        const a = pick(authIds);
        msg = await network.reverse(a.token, a.id, rng() < 0.5 ? amount(2_000) : undefined);
      } else if (roll < 0.72) {
        const a = pick(authIds);
        msg = await network.clear(a.token, { authorizationId: a.id, amountCents: amount(4_500), final: rng() < 0.7 });
      } else if (roll < 0.78) {
        msg = await network.clear(token, { authorizationId: null, amountCents: amount(3_000) });
      } else if (roll < 0.86) {
        msg = await network.refund(token, { amountCents: amount(2_000) });
      } else if (roll < 0.9) {
        const a = pick(authIds);
        await db.pool.query(
          `UPDATE card_authorizations SET expires_at = now() - interval '1 second'
            WHERE network_auth_id = $1 AND status = 'approved'`,
          [a.id],
        );
        await db.pool.query(
          `UPDATE holds SET expires_at = now() - interval '1 second'
            WHERE id IN (SELECT hold_id FROM card_authorizations WHERE network_auth_id = $1 AND status = 'approved')`,
          [a.id],
        );
        await withCtx(() => expireCardAuthorizations());
        continue;
      } else if (roll < 0.94) {
        const h = pick(holders);
        await db.pool.query(
          `UPDATE accounts SET status = (CASE WHEN status = 'active' THEN 'frozen' ELSE 'active' END)::account_status WHERE id = $1`,
          [h.walletId],
        );
        continue;
      } else {
        if (sent.length === 0) continue;
        msg = pick(sent); // the network redelivers something it already sent
      }
      await deliver(msg);
      sent.push(msg);
    }

    // 1–2. 02's own invariants: the ledger balances and every cached balance re-sums.
    expect(await wholeLedgerSum(), `seed ${SEED}`).toBe(0n);
    expect(await findDrift(), `seed ${SEED}`).toEqual([]);

    // 3. §6.4 — every OPEN authorization has exactly one pending hold, for exactly its open
    //    remainder; nothing that is not open still reserves money.
    const { rows: reservations } = await db.pool.query<{
      id: string;
      status: string;
      open: string;
      pending: string;
      live: string;
    }>(
      `SELECT a.id, a.status, (a.approved_cents - a.captured_cents)::text AS open,
              COALESCE(sum(h.amount_cents) FILTER (WHERE h.state = 'pending'), 0)::text AS pending,
              count(h.id) FILTER (WHERE h.state = 'pending')::text AS live
         FROM card_authorizations a
         LEFT JOIN holds h ON h.saga_id LIKE a.id || ':%'
        GROUP BY a.id`,
    );
    for (const r of reservations) {
      if (r.status === 'approved') {
        expect({ id: r.id, live: r.live, pending: r.pending }, `seed ${SEED}`).toEqual({ id: r.id, live: '1', pending: r.open });
      } else {
        expect({ id: r.id, live: r.live }, `seed ${SEED}`).toEqual({ id: r.id, live: '0' });
      }
    }
    expect(reservations.length).toBeGreaterThan(20); // vacuity guard

    // 4. card_settlement owes the network exactly what was captured less what was refunded.
    const { rows: owed } = await db.pool.query<{ net: string }>(
      `SELECT COALESCE(sum(CASE WHEN kind = 'refund' THEN -amount_cents ELSE amount_cents END), 0)::text AS net
         FROM card_transactions`,
    );
    expect(await balanceOf(db, CARD_SETTLEMENT), `seed ${SEED}`).toBe(Number(owed[0]?.net));

    // 5. One header per posted card movement, and its ref carries ONLY that movement's legs.
    const { rows: headers } = await db.pool.query<{ mismatched: string }>(
      `SELECT count(*)::text AS mismatched
         FROM card_transactions c
         JOIN transactions t ON t.id = c.txn_id
        WHERE t.amount_cents <> c.amount_cents
           OR (SELECT sum(e.amount_cents) FROM ledger_entries e
                WHERE e.ref_id = c.ref_id AND e.direction = 'credit') <> c.amount_cents`,
    );
    expect(headers[0]?.mismatched).toBe('0');

    // 6. No answer was left half-written.
    const { rows: pendingAnswers } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM card_network_events WHERE outcome ? 'pending'`,
    );
    expect(pendingAnswers[0]?.n).toBe('0');

    // 7. No wallet went negative at ANY point, not only at the end: 13's audit store holds the
    //    balance after every update, so this reads each wallet's whole history.
    const { rows: history } = await db.pool.query<{ updates: string; lowest: string | null }>(
      `SELECT count(*)::text AS updates, min((after_json->>'balanceCents')::bigint)::text AS lowest
         FROM audit.ledger_mutations
        WHERE chain_key LIKE current_schema() || ':%' AND subject_kind = 'account'
          AND subject_id = ANY($1::text[])`,
      [holders.map((h) => h.walletId)],
    );
    expect(Number(history[0]?.updates)).toBeGreaterThan(100); // vacuity guard: the history is there
    expect(Number(history[0]?.lowest), `seed ${SEED}`).toBeGreaterThanOrEqual(0);
  });
});
