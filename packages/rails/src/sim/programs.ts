/**
 * Split 04 §3.6/§4.5 — program storage and resolution. Selector precedence, pinned:
 * `rail_op` › `amount` › `funding_source` › `default`. Within a scope the oldest unconsumed
 * program wins and is stamped `consumed_at`; `default` is never consumed.
 */
import { query } from '@app/db';
import type { Tx } from '@app/db';

export type Selector =
  | { scope: 'default' }
  | { scope: 'fundingSource'; id: string }
  | { scope: 'railOp'; id: string }
  | { scope: 'amount'; amountCents: number };

const SCOPE_COLUMN: Record<Exclude<Selector['scope'], 'default'>, string> = {
  railOp: 'rail_op',
  amount: 'amount',
  fundingSource: 'funding_source',
};

export async function storeProgram(
  rail: 'bank' | 'card',
  selector: Selector,
  program: unknown,
): Promise<void> {
  if (selector.scope === 'default') {
    await query(
      `INSERT INTO sim_rail_programs (rail, scope, selector_value, program)
       VALUES ($1, 'default', NULL, $2)
       ON CONFLICT (rail) WHERE scope = 'default'
       DO UPDATE SET program = EXCLUDED.program, created_at = now()`,
      [rail, JSON.stringify(program)],
    );
    return;
  }
  const value =
    selector.scope === 'amount' ? String(selector.amountCents) : selector.id;
  await query(
    `INSERT INTO sim_rail_programs (rail, scope, selector_value, program)
     VALUES ($1, $2, $3, $4)`,
    [rail, SCOPE_COLUMN[selector.scope], value, JSON.stringify(program)],
  );
}

/** Resolve (and consume) the program for an operation, inside the caller's Tx. */
export async function resolveProgram<T>(
  tx: Tx,
  rail: 'bank' | 'card',
  op: { railOpId: string; fundingSourceId: string; amountCents: number },
  fallback: T,
): Promise<T> {
  const candidates: [string, string][] = [
    ['rail_op', op.railOpId],
    ['amount', String(op.amountCents)],
    ['funding_source', op.fundingSourceId],
  ];
  for (const [scope, value] of candidates) {
    const { rows } = await tx.query<{ id: string; program: T }>(
      `SELECT id::text AS id, program FROM sim_rail_programs
        WHERE rail = $1 AND scope = $2 AND selector_value = $3 AND consumed_at IS NULL
        ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [rail, scope, value],
    );
    const row = rows[0];
    if (row !== undefined) {
      await tx.query(`UPDATE sim_rail_programs SET consumed_at = now() WHERE id = $1`, [row.id]);
      return row.program;
    }
  }
  const { rows } = await tx.query<{ program: T }>(
    `SELECT program FROM sim_rail_programs WHERE rail = $1 AND scope = 'default'`,
    [rail],
  );
  return rows[0]?.program ?? fallback;
}
