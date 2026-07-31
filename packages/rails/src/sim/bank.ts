/**
 * Split 04 §6.4 — the simulated bank rail. The `rail_operations` row is written in the
 * caller's transaction (`ON CONFLICT` on the idempotency key: a retried saga step gets the
 * SAME operation, never a second debit); the outcome program is resolved in the same
 * transaction and schedules `sim_rail_events` at rail-clock times.
 */
import { getConfig } from '@app/config';
import type { Money } from '@app/core';
import { enqueueEvent } from '@app/outbox';
import type { Tx } from '@app/db';
import { query } from '@app/db';
import { railId, traceNumber } from '../ids.ts';
import type { ControllableRailClock, Duration, RailClock } from '../clock.ts';
import { toBusinessDate } from '../clock.ts';
import {
  RailRejectedError,
  RailTimeoutError,
  type AchRequest,
  type BankAccountRef,
  type BankRail,
  type NachaReturnCode,
  type RailOperation,
  type SettlementFileRef,
} from '../types.ts';
import { resolveProgram } from './programs.ts';
import { mapOpRow, type OpDbRow } from '../reader.ts';
import { generateBankReturnFile, generateBankSettlementReport } from '../settlement.ts';

export type BankOutcome =
  | { kind: 'settle'; at?: Duration }
  | { kind: 'settle_late'; at?: Duration }
  | { kind: 'fail'; reason: 'invalid_routing' | 'rail_rejected' | 'duplicate_entry' }
  | { kind: 'timeout'; afterMs?: number }
  | { kind: 'return'; code: NachaReturnCode; at?: Duration };

function durationMs(d: Duration | undefined, fallbackBusinessDays: number): number {
  if (d === undefined) return fallbackBusinessDays * 24 * 3600_000; // weekends handled by advance()
  if ('ms' in d) return d.ms;
  if ('days' in d) return d.days * 24 * 3600_000;
  return d.businessDays * 24 * 3600_000;
}

async function addDaysBusiness(date: string, days: number): Promise<string> {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return toBusinessDate(d);
}

interface FsSnapshot {
  provider_token: string;
  last4: string;
  rdfi_routing: string | null;
  bank_account_type: string | null;
}

async function snapshot(tx: Tx, fundingSourceId: string): Promise<FsSnapshot> {
  const { rows } = await tx.query<FsSnapshot>(
    `SELECT provider_token, last4, rdfi_routing, bank_account_type
       FROM funding_sources WHERE id = $1`,
    [fundingSourceId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no funding source ${fundingSourceId}`);
  return row;
}

export class SimulatedBankRail implements BankRail {
  readonly #clock: RailClock | ControllableRailClock;
  #linkSeq = 0;

  constructor(opts: { clock: RailClock }) {
    this.#clock = opts.clock;
  }

  async exchangeLinkToken(req: { userId: string; linkToken: string }): Promise<BankAccountRef> {
    if (!req.linkToken.startsWith('ltok_')) {
      throw new RailRejectedError('invalid_link_token', false);
    }
    this.#linkSeq += 1;
    // Deterministic-enough fixture data; `micro` in the token opts into micro-deposit flow.
    return {
      providerToken: `agtok_${req.linkToken.slice(5).padEnd(8, '0').slice(0, 24)}`,
      institutionName: 'First Example Bank',
      rdfiRouting: '011000015',
      accountType: req.linkToken.includes('savings') ? 'savings' : 'checking',
      last4: String(6000 + (this.#linkSeq % 1000)).padStart(4, '0'),
      instantlyVerified: !req.linkToken.includes('micro'),
    };
  }

  async debit(tx: Tx, req: AchRequest): Promise<RailOperation> {
    return this.#submit(tx, req, 'ach_debit');
  }

  async credit(tx: Tx, req: AchRequest): Promise<RailOperation> {
    return this.#submit(tx, req, 'ach_credit');
  }

  async initiateMicroDeposits(
    tx: Tx,
    req: { fundingSourceId: string; userId: string },
  ): Promise<RailOperation> {
    const fs = await snapshot(tx, req.fundingSourceId);
    const now = await this.#clock.now();
    const businessDate = toBusinessDate(now);
    const opId = railId('rop');
    const { rows } = await tx.query<OpDbRow>(
      `INSERT INTO rail_operations
         (id, rail, kind, funding_source_id, user_id, ref_id, rail_idempotency_key,
          amount_cents, status, token_ref, last4, trace_number, sec_code, transaction_code,
          rdfi_routing, effective_date, submitted_at)
       VALUES ($1, 'bank', 'micro_deposit', $2, $3, NULL, $4, 2, 'submitted', $5, $6, $7,
               'PPD', '22', $8, $9, $10)
       ON CONFLICT (rail, rail_idempotency_key) DO NOTHING
       RETURNING *`,
      [
        opId,
        req.fundingSourceId,
        req.userId,
        `microdeposit:${req.fundingSourceId}`,
        fs.provider_token,
        fs.last4,
        traceNumber(getConfig().rails.odfiRouting),
        fs.rdfi_routing,
        await addDaysBusiness(businessDate, 1),
        now,
      ],
    );
    let row = rows[0];
    if (row === undefined) {
      const existing = await tx.query<OpDbRow>(
        `SELECT * FROM rail_operations WHERE rail = 'bank' AND rail_idempotency_key = $1`,
        [`microdeposit:${req.fundingSourceId}`],
      );
      row = existing.rows[0];
      if (row === undefined) throw new Error('micro-deposit upsert lost its row');
      return mapOpRow(row);
    }
    // Delivery T+1: the verification row flips to awaiting_amounts when it fires.
    await tx.query(
      `INSERT INTO sim_rail_events (rail, rail_op_id, fire_at, kind, payload)
       VALUES ('bank', $1, $2, 'micro_deposit_delivered', '{}')`,
      [opId, new Date(now.getTime() + 24 * 3600_000)],
    );
    await enqueueEvent(tx, {
      type: 'rail.operation.submitted',
      aggregateId: opId,
      payload: { railOpId: opId, rail: 'bank', kind: 'micro_deposit', refId: null, amountCents: 2 },
    });
    return mapOpRow(row);
  }

  async #submit(tx: Tx, req: AchRequest, kind: 'ach_debit' | 'ach_credit'): Promise<RailOperation> {
    const fs = await snapshot(tx, req.fundingSourceId);
    const now = await this.#clock.now();
    const businessDate = toBusinessDate(now);
    const effectiveDate = await addDaysBusiness(businessDate, 1);
    // Codes: debit pulls (27 checking / 37 savings), credit pushes (22 / 32).
    const transactionCode =
      kind === 'ach_debit'
        ? fs.bank_account_type === 'savings'
          ? '37'
          : '27'
        : fs.bank_account_type === 'savings'
          ? '32'
          : '22';

    const opId = railId('rop');
    const { rows } = await tx.query<OpDbRow>(
      `INSERT INTO rail_operations
         (id, rail, kind, funding_source_id, user_id, ref_id, rail_idempotency_key,
          amount_cents, status, token_ref, last4, trace_number, sec_code, transaction_code,
          rdfi_routing, effective_date)
       VALUES ($1, 'bank', $2, $3, $4, $5, $6, $7, 'created', $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (rail, rail_idempotency_key) DO NOTHING
       RETURNING *`,
      [
        opId,
        kind,
        req.fundingSourceId,
        req.userId,
        req.refId,
        req.railIdempotencyKey,
        Number(req.amount),
        fs.provider_token,
        fs.last4,
        traceNumber(getConfig().rails.odfiRouting),
        req.secCode,
        transactionCode,
        fs.rdfi_routing,
        effectiveDate,
      ],
    );
    if (rows[0] === undefined) {
      // Retried saga step: same key, same operation — never a second debit.
      const existing = await tx.query<OpDbRow>(
        `SELECT * FROM rail_operations WHERE rail = 'bank' AND rail_idempotency_key = $1`,
        [req.railIdempotencyKey],
      );
      const row = existing.rows[0];
      if (row === undefined) throw new Error('ach upsert lost its row');
      return mapOpRow(row);
    }

    const program = await resolveProgram<BankOutcome>(
      tx,
      'bank',
      { railOpId: opId, fundingSourceId: req.fundingSourceId, amountCents: Number(req.amount) },
      { kind: 'settle' },
    );

    if (program.kind === 'fail') {
      await tx.query(
        `UPDATE rail_operations SET status = 'failed', terminal_at = $2, updated_at = now()
          WHERE id = $1`,
        [opId, now],
      );
      await enqueueEvent(tx, {
        type: 'rail.operation.failed',
        aggregateId: opId,
        payload: { railOpId: opId, refId: req.refId, reason: program.reason },
      });
      throw new RailRejectedError(program.reason, false);
    }

    if (program.kind === 'timeout') {
      // The row is committed BEFORE the (simulated) external stall — `submitted_unknown`,
      // never absent (§4.2). The afterMs knob is accepted but not slept: a real wait inside
      // the caller's transaction would hold row locks for it (plan §3).
      await tx.query(
        `UPDATE rail_operations SET status = 'submitted_unknown', submitted_at = $2, updated_at = now()
          WHERE id = $1`,
        [opId, now],
      );
      throw new RailTimeoutError(opId);
    }

    const settleAfterMs =
      program.kind === 'settle_late'
        ? durationMs(program.at, 2)
        : program.kind === 'return'
          ? durationMs(program.at, 2)
          : durationMs(program.at, 1);
    // settle_late's load-bearing difference: expected T+1, actual T+2 (§4.5).
    const expected =
      program.kind === 'settle_late'
        ? await addDaysBusiness(businessDate, 1)
        : toBusinessDate(new Date(now.getTime() + settleAfterMs));

    await tx.query(
      `UPDATE rail_operations SET status = 'submitted', submitted_at = $2,
              expected_settlement_date = $3, updated_at = now()
        WHERE id = $1`,
      [opId, now, expected],
    );
    await tx.query(
      `INSERT INTO sim_rail_events (rail, rail_op_id, fire_at, kind, payload)
       VALUES ('bank', $1, $2, $3, $4)`,
      [
        opId,
        new Date(now.getTime() + settleAfterMs),
        program.kind === 'return' ? 'return' : 'settle',
        program.kind === 'return' ? JSON.stringify({ code: program.code }) : '{}',
      ],
    );
    await enqueueEvent(tx, {
      type: 'rail.operation.submitted',
      aggregateId: opId,
      payload: {
        railOpId: opId,
        rail: 'bank',
        kind,
        refId: req.refId,
        amountCents: Number(req.amount),
      },
    });

    const { rows: fresh } = await tx.query<OpDbRow>(
      `SELECT * FROM rail_operations WHERE id = $1`,
      [opId],
    );
    return mapOpRow(fresh[0] as OpDbRow);
  }

  async getOperation(railOpId: string): Promise<RailOperation | null> {
    const { rows } = await query<OpDbRow>(`SELECT * FROM rail_operations WHERE id = $1`, [railOpId]);
    return rows[0] !== undefined ? mapOpRow(rows[0]) : null;
  }

  async cancel(tx: Tx, railOpId: string): Promise<boolean> {
    const { rows } = await tx.query<{ status: string }>(
      `SELECT status FROM rail_operations WHERE id = $1 FOR UPDATE`,
      [railOpId],
    );
    const status = rows[0]?.status;
    if (status === undefined) return false;
    if (status !== 'created' && status !== 'submitted') return false; // already settled etc.
    await tx.query(
      `UPDATE rail_operations SET status = 'canceled', terminal_at = now(), updated_at = now()
        WHERE id = $1`,
      [railOpId],
    );
    await tx.query(
      `UPDATE sim_rail_events SET fired_at = now() WHERE rail_op_id = $1 AND fired_at IS NULL`,
      [railOpId],
    );
    return true;
  }

  async generateReturnFile(businessDate: string): Promise<SettlementFileRef> {
    return generateBankReturnFile(businessDate, this.#clock);
  }

  async generateSettlementReport(businessDate: string): Promise<SettlementFileRef> {
    return generateBankSettlementReport(businessDate, this.#clock);
  }

}
