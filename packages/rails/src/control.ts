/**
 * Split 04 §4.5 — `SimControl`, the test-facing driver. `@app/rails/control` is for test
 * files; 13 audits imports (plan: no lint fence yet).
 */
import { query, withTransaction } from '@app/db';
import { makeTestRailClock, type ControllableRailClock, type Duration } from './clock.ts';
import { storeProgram, type Selector } from './sim/programs.ts';
import type { BankOutcome } from './sim/bank.ts';
import type { CardScript } from './sim/card.ts';
import { mapOpRow, type OpDbRow } from './reader.ts';
import type { CardChargebackReason, NachaReturnCode, RailOperation } from './types.ts';

export type { BankOutcome, CardScript, Selector };

function durationMs(d: Duration | undefined, fallbackDays: number): number {
  if (d === undefined) return fallbackDays * 24 * 3600_000;
  if ('ms' in d) return d.ms;
  if ('days' in d) return d.days * 24 * 3600_000;
  return d.businessDays * 24 * 3600_000;
}

export interface SimulatedBankControl {
  setDefaultOutcome(o: BankOutcome): Promise<void>;
  program(selector: Selector, o: BankOutcome): Promise<void>;
  microDepositAmounts(fsId: string): Promise<[number, number]>;
  forceReturn(railOpId: string, code: NachaReturnCode, at?: Duration): Promise<void>;
  pendingOperations(): Promise<RailOperation[]>;
}

export interface SimulatedCardControl {
  setDefaultScript(s: CardScript): Promise<void>;
  program(selector: Selector, s: CardScript): Promise<void>;
  chargeback(
    railOpId: string,
    r: { reasonCode: CardChargebackReason; at?: Duration; amount?: number },
  ): Promise<void>;
  setFeeSchedule(f: { interchangeBps: number; networkFeeCents: number }): Promise<void>;
  pendingOperations(): Promise<RailOperation[]>;
}

export interface SimControl {
  readonly bank: SimulatedBankControl;
  readonly card: SimulatedCardControl;
  readonly clock: ControllableRailClock;
  resetAll(): Promise<void>;
}

async function pending(rail: 'bank' | 'card'): Promise<RailOperation[]> {
  const { rows } = await query<OpDbRow>(
    `SELECT * FROM rail_operations
      WHERE rail = $1 AND status NOT IN
        ('settled','returned','failed','voided','canceled','declined','charged_back')
      ORDER BY created_at`,
    [rail],
  );
  return rows.map(mapOpRow);
}

export function makeSimControl(): SimControl {
  const clock = makeTestRailClock();
  return {
    clock,
    bank: {
      setDefaultOutcome: (o) => storeProgram('bank', { scope: 'default' }, o),
      program: (selector, o) => storeProgram('bank', selector, o),
      async microDepositAmounts(fsId) {
        const { rows } = await query<{ amount1_cents: number; amount2_cents: number }>(
          `SELECT amount1_cents, amount2_cents FROM funding_source_verifications
            WHERE funding_source_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [fsId],
        );
        const row = rows[0];
        if (row === undefined) throw new Error(`no verification for ${fsId}`);
        return [row.amount1_cents, row.amount2_cents];
      },
      async forceReturn(railOpId, code, at) {
        // Legal on a settled op: R07/R10 arrive up to 60 days after settlement (§6.4).
        const now = await clock.now();
        await withTransaction((tx) =>
          tx.query(
            `INSERT INTO sim_rail_events (rail, rail_op_id, fire_at, kind, payload)
             VALUES ('bank', $1, $2, 'return', $3)`,
            [railOpId, new Date(now.getTime() + durationMs(at, 0)), JSON.stringify({ code })],
          ),
        );
      },
      pendingOperations: () => pending('bank'),
    },
    card: {
      setDefaultScript: (s) => storeProgram('card', { scope: 'default' }, s),
      program: (selector, s) => storeProgram('card', selector, s),
      async chargeback(railOpId, r) {
        const now = await clock.now();
        await withTransaction((tx) =>
          tx.query(
            `INSERT INTO sim_rail_events (rail, rail_op_id, fire_at, kind, payload)
             VALUES ('card', $1, $2, 'chargeback', $3)`,
            [
              railOpId,
              new Date(now.getTime() + durationMs(r.at, 0)),
              JSON.stringify({
                reasonCode: r.reasonCode,
                ...(r.amount !== undefined ? { amountCents: r.amount } : {}),
              }),
            ],
          ),
        );
      },
      async setFeeSchedule(f) {
        await query(
          `UPDATE sim_clock SET interchange_bps = $1, network_fee_cents = $2, updated_at = now()`,
          [f.interchangeBps, f.networkFeeCents],
        );
      },
      pendingOperations: () => pending('card'),
    },
    async resetAll() {
      await query(`TRUNCATE sim_rail_programs, sim_rail_events`);
      await query(
        `INSERT INTO sim_clock (id) VALUES (true)
         ON CONFLICT (id) DO UPDATE SET offset_ms = 0, frozen_at = NULL,
           pump_watermark = '-infinity', interchange_bps = 0, network_fee_cents = 0,
           updated_at = now()`,
      );
    },
  };
}
