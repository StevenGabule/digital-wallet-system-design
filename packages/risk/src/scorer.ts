/**
 * Split 06 §6.8 — the async scorer's deep rules D1–D6. Every rule reads only 02's ledger
 * tables and 06's own tables (group A: no schema dependency on 04/07). One interface, one
 * implementation; a model is a NEW class and a config row, later (X6).
 */
import { redis } from '@app/config';
import { query } from '@app/db';

export interface ScoreInput {
  eventId: string;
  type: string;
  refId: string;
  userId: string;
  amountCents: number;
  counterpartyId: string | null;
  occurredAt: Date;
}

export interface ScoreResult {
  score: number;
  signals: string[];
  recommended: 'none' | 'step_up' | 'freeze';
}

export interface Scorer {
  readonly name: string;
  score(input: ScoreInput): Promise<ScoreResult>;
}

const WEIGHTS = {
  fan_out: 30,
  new_account_velocity: 25,
  structuring: 35,
  pass_through: 30,
  shared_device_strikes: 25,
  recent_fail_open: 10,
} as const;

const FREEZE_FLOOR = 80;
const STEP_UP_FLOOR = 50;

export class RulesScorer implements Scorer {
  readonly name = 'rules@1';

  async score(input: ScoreInput): Promise<ScoreResult> {
    const signals: string[] = [];
    const userId = input.userId;

    // D1 fan_out: > 8 distinct counterparties in 1 h.
    const { rows: fanOut } = await query<{ n: string }>(
      `SELECT count(DISTINCT counterparty_id)::text AS n FROM transactions
        WHERE initiator_id = $1 AND created_at > now() - interval '1 hour'
          AND counterparty_id IS NOT NULL`,
      [userId],
    );
    if (Number(fanOut[0]?.n ?? 0) > 8) signals.push('fan_out');

    // D2 new_account_velocity: wallet opened < 24 h ago and ≥ 3 money movements.
    const { rows: newAcct } = await query<{ young: boolean; moves: string }>(
      `SELECT (min(a.created_at) > now() - interval '24 hours') AS young,
              (SELECT count(*) FROM transactions t WHERE t.initiator_id = $1)::text AS moves
         FROM accounts a WHERE a.owner_id = $1 AND a.kind = 'user_wallet'`,
      [userId],
    );
    if (newAcct[0]?.young === true && Number(newAcct[0]?.moves ?? 0) >= 3) {
      signals.push('new_account_velocity');
    }

    // D3 structuring: ≥ 4 movements in 24 h, each < 90% of R4's ceiling, summing above it.
    const { rows: ceilingRow } = await query<{ params: { maxCents?: number } }>(
      `SELECT params FROM risk_rules WHERE rule_key = 'amount_ceiling'`,
    );
    const ceiling = ceilingRow[0]?.params.maxCents ?? 500_000;
    const { rows: structuring } = await query<{ n: string; total: string }>(
      `SELECT count(*)::text AS n, coalesce(sum(amount_cents), 0)::text AS total
         FROM transactions
        WHERE initiator_id = $1 AND created_at > now() - interval '24 hours'
          AND amount_cents < $2`,
      [userId, Math.floor(ceiling * 0.9)],
    );
    if (Number(structuring[0]?.n ?? 0) >= 4 && Number(structuring[0]?.total ?? 0) > ceiling) {
      signals.push('structuring');
    }

    // D4 pass_through: ≥ 80% of the latest credit leaves within 15 min to someone else.
    const { rows: pass } = await query<{ hit: boolean }>(
      `WITH latest_credit AS (
         SELECT t.amount_cents, t.created_at, t.initiator_id
           FROM transactions t
          WHERE t.counterparty_id = $1
          ORDER BY t.created_at DESC LIMIT 1
       )
       SELECT coalesce((
         SELECT sum(o.amount_cents) >= 0.8 * lc.amount_cents
           FROM transactions o, latest_credit lc
          WHERE o.initiator_id = $1
            AND o.created_at BETWEEN lc.created_at AND lc.created_at + interval '15 minutes'
            AND (o.counterparty_id IS NULL OR o.counterparty_id <> lc.initiator_id)
          GROUP BY lc.amount_cents
       ), false) AS hit`,
      [userId],
    );
    if (pass[0]?.hit === true) signals.push('pass_through');

    // D5 shared_device_strikes: last device seen with ≥ 3 users AND ≥ 1 strike (plan: the
    // gate script records risk:lastdev because no ledger event carries a device).
    try {
      const r = redis();
      if (!r.isOpen) await r.connect();
      const lastDev = await r.get(`risk:lastdev:${userId}`);
      if (lastDev !== null) {
        const [users, strikes] = await Promise.all([
          r.sCard(`risk:devusers:${lastDev}`),
          r.get(`risk:devrep:${lastDev}`),
        ]);
        if (Number(users) >= 3 && Number(strikes ?? 0) >= 1) signals.push('shared_device_strikes');
      }
    } catch {
      // Redis down: D5 contributes nothing this round — recall, not correctness.
    }

    // D6 recent_fail_open: an unscreened movement is scored MORE aggressively afterwards.
    const { rows: failOpen } = await query<{ n: string }>(
      `SELECT count(*)::text AS n FROM risk_decisions
        WHERE user_id = $1 AND outcome = 'fail_open' AND created_at > now() - interval '1 hour'`,
      [userId],
    );
    if (Number(failOpen[0]?.n ?? 0) >= 1) signals.push('recent_fail_open');

    const score = Math.min(
      100,
      signals.reduce((acc, s) => acc + (WEIGHTS[s as keyof typeof WEIGHTS] ?? 0), 0),
    );
    const recommended = score >= FREEZE_FLOOR ? 'freeze' : score >= STEP_UP_FLOOR ? 'step_up' : 'none';
    return { score, signals, recommended };
  }
}
