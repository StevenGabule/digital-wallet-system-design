/** Split 04 §6.5 — the simulated card rail. Auth/capture split because 05 needs a voidable
 *  reservation and a chargeback references the settled operation. */
import type { Money } from '@app/core';
import { enqueueEvent } from '@app/outbox';
import type { Tx } from '@app/db';
import { query } from '@app/db';
import { networkReferenceId, railId } from '../ids.ts';
import type { Duration, RailClock } from '../clock.ts';
import {
  RailRejectedError,
  type CardAuthRequest,
  type CardChargebackReason,
  type CardDeclineCode,
  type CardRail,
  type CardRef,
  type RailOperation,
  type SettlementFileRef,
} from '../types.ts';
import { resolveProgram } from './programs.ts';
import { mapOpRow, type OpDbRow } from '../reader.ts';
import { generateCardSettlementReport } from '../settlement.ts';

export interface CardScript {
  authorize: { outcome: 'approve' } | { outcome: 'decline'; code: CardDeclineCode };
  capture?: { outcome: 'approve' } | { outcome: 'fail'; code: 'processing_error' };
  settle?: { at: Duration } | { never: true };
  chargeback?: { at: Duration; reasonCode: CardChargebackReason; amount?: Money };
}

const DEFAULT_SCRIPT: CardScript = { authorize: { outcome: 'approve' } };

function durationMs(d: Duration): number {
  if ('ms' in d) return d.ms;
  if ('days' in d) return d.days * 24 * 3600_000;
  return d.businessDays * 24 * 3600_000;
}

const BRANDS = ['visa', 'mastercard', 'amex', 'discover'] as const;

export class SimulatedCardRail implements CardRail {
  readonly #clock: RailClock;

  constructor(opts: { clock: RailClock }) {
    this.#clock = opts.clock;
  }

  async exchangeProcessorToken(req: {
    userId: string;
    processorToken: string;
  }): Promise<CardRef> {
    if (!req.processorToken.startsWith('ptok_')) {
      throw new RailRejectedError('invalid_processor_token', false);
    }
    const seed = [...req.processorToken].reduce((a, c) => a + c.charCodeAt(0), 0);
    return {
      providerToken: `cptok_${req.processorToken.slice(5).padEnd(8, '0').slice(0, 24)}`,
      brand: BRANDS[seed % 4] as CardRef['brand'],
      last4: String(4000 + (seed % 1000)).padStart(4, '0'),
      expMonth: (seed % 12) + 1,
      expYear: 2030,
    };
  }

  async authorize(tx: Tx, req: CardAuthRequest): Promise<RailOperation> {
    const { rows: fsRows } = await tx.query<{ provider_token: string; last4: string }>(
      `SELECT provider_token, last4 FROM funding_sources WHERE id = $1`,
      [req.fundingSourceId],
    );
    const fs = fsRows[0];
    if (fs === undefined) throw new Error(`no funding source ${req.fundingSourceId}`);
    const now = await this.#clock.now();

    const opId = railId('rop');
    const { rows } = await tx.query<OpDbRow>(
      `INSERT INTO rail_operations
         (id, rail, kind, funding_source_id, user_id, ref_id, rail_idempotency_key,
          amount_cents, status, token_ref, last4, network_reference_id, submitted_at)
       VALUES ($1, 'card', 'card_auth', $2, $3, $4, $5, $6, 'created', $7, $8, $9, $10)
       ON CONFLICT (rail, rail_idempotency_key) DO NOTHING
       RETURNING *`,
      [
        opId,
        req.fundingSourceId,
        req.userId,
        req.refId,
        req.railIdempotencyKey,
        Number(req.amount),
        fs.provider_token,
        fs.last4,
        networkReferenceId(),
        now,
      ],
    );
    if (rows[0] === undefined) {
      const existing = await tx.query<OpDbRow>(
        `SELECT * FROM rail_operations WHERE rail = 'card' AND rail_idempotency_key = $1`,
        [req.railIdempotencyKey],
      );
      const row = existing.rows[0];
      if (row === undefined) throw new Error('card upsert lost its row');
      return mapOpRow(row);
    }

    const script = await resolveProgram<CardScript>(
      tx,
      'card',
      { railOpId: opId, fundingSourceId: req.fundingSourceId, amountCents: Number(req.amount) },
      DEFAULT_SCRIPT,
    );

    if (script.authorize.outcome === 'decline') {
      // The row persists as `declined` so 06 can count decline velocity.
      await tx.query(
        `UPDATE rail_operations SET status = 'declined', terminal_at = $2, updated_at = now()
          WHERE id = $1`,
        [opId, now],
      );
      throw new RailRejectedError(script.authorize.code, false);
    }

    const authCode = `A${String(Math.abs(opId.charCodeAt(5) * 7919) % 1_000_000).padStart(6, '0')}`;
    await tx.query(
      `UPDATE rail_operations SET status = 'authorized', auth_code = $2, updated_at = now()
        WHERE id = $1`,
      [opId, authCode],
    );
    // The rest of the script rides along for capture to consume.
    await tx.query(
      `INSERT INTO sim_rail_programs (rail, scope, selector_value, program)
       VALUES ('card', 'rail_op', $1, $2)`,
      [opId, JSON.stringify({ ...script, authorize: { outcome: 'approve' } })],
    );
    await enqueueEvent(tx, {
      type: 'rail.operation.submitted',
      aggregateId: opId,
      payload: {
        railOpId: opId,
        rail: 'card',
        kind: 'card_auth',
        refId: req.refId,
        amountCents: Number(req.amount),
      },
    });
    const { rows: fresh } = await tx.query<OpDbRow>(`SELECT * FROM rail_operations WHERE id = $1`, [opId]);
    return mapOpRow(fresh[0] as OpDbRow);
  }

  async capture(
    tx: Tx,
    req: { railIdempotencyKey: string; railOpId: string; amount: Money },
  ): Promise<RailOperation> {
    const { rows } = await tx.query<OpDbRow>(
      `SELECT * FROM rail_operations WHERE id = $1 FOR UPDATE`,
      [req.railOpId],
    );
    const op = rows[0];
    if (op === undefined) throw new Error(`no rail op ${req.railOpId}`);
    if (op.status === 'captured' || op.status === 'settled') return mapOpRow(op); // idempotent
    if (op.status !== 'authorized') {
      throw new RailRejectedError('capture_not_authorized', false);
    }
    const now = await this.#clock.now();

    const script = await resolveProgram<CardScript>(
      tx,
      'card',
      { railOpId: req.railOpId, fundingSourceId: op.funding_source_id, amountCents: Number(op.amount_cents) },
      DEFAULT_SCRIPT,
    );
    if (script.capture !== undefined && script.capture.outcome === 'fail') {
      await tx.query(
        `UPDATE rail_operations SET status = 'failed', terminal_at = $2, updated_at = now() WHERE id = $1`,
        [req.railOpId, now],
      );
      throw new RailRejectedError('processing_error', true);
    }

    await tx.query(
      `UPDATE rail_operations SET status = 'captured', updated_at = now() WHERE id = $1`,
      [req.railOpId],
    );
    if (!(script.settle !== undefined && 'never' in script.settle)) {
      const at = script.settle !== undefined && 'at' in script.settle ? script.settle.at : { businessDays: 1 };
      await tx.query(
        `INSERT INTO sim_rail_events (rail, rail_op_id, fire_at, kind, payload)
         VALUES ('card', $1, $2, 'card_settle', '{}')`,
        [req.railOpId, new Date(now.getTime() + durationMs(at))],
      );
    }
    if (script.chargeback !== undefined) {
      await tx.query(
        `INSERT INTO sim_rail_events (rail, rail_op_id, fire_at, kind, payload)
         VALUES ('card', $1, $2, 'chargeback', $3)`,
        [
          req.railOpId,
          new Date(now.getTime() + durationMs(script.chargeback.at)),
          JSON.stringify({
            reasonCode: script.chargeback.reasonCode,
            ...(script.chargeback.amount !== undefined
              ? { amountCents: Number(script.chargeback.amount) }
              : {}),
          }),
        ],
      );
    }
    const { rows: fresh } = await tx.query<OpDbRow>(`SELECT * FROM rail_operations WHERE id = $1`, [req.railOpId]);
    return mapOpRow(fresh[0] as OpDbRow);
  }

  async voidAuthorization(tx: Tx, railOpId: string): Promise<RailOperation> {
    const { rows } = await tx.query<OpDbRow>(
      `SELECT * FROM rail_operations WHERE id = $1 FOR UPDATE`,
      [railOpId],
    );
    const op = rows[0];
    if (op === undefined) throw new Error(`no rail op ${railOpId}`);
    if (op.status !== 'authorized' && op.status !== 'captured') {
      throw new RailRejectedError('void_not_possible', false);
    }
    await tx.query(
      `UPDATE rail_operations SET status = 'voided', terminal_at = now(), updated_at = now()
        WHERE id = $1`,
      [railOpId],
    );
    await tx.query(
      `UPDATE sim_rail_events SET fired_at = now() WHERE rail_op_id = $1 AND fired_at IS NULL`,
      [railOpId],
    );
    const { rows: fresh } = await tx.query<OpDbRow>(`SELECT * FROM rail_operations WHERE id = $1`, [railOpId]);
    return mapOpRow(fresh[0] as OpDbRow);
  }

  async refund(
    tx: Tx,
    req: { railIdempotencyKey: string; railOpId: string; amount: Money; refId: string },
  ): Promise<RailOperation> {
    const { rows } = await tx.query<OpDbRow>(
      `SELECT * FROM rail_operations WHERE id = $1`,
      [req.railOpId],
    );
    const original = rows[0];
    if (original === undefined) throw new Error(`no rail op ${req.railOpId}`);
    const now = await this.#clock.now();
    const opId = railId('rop');
    const { rows: inserted } = await tx.query<OpDbRow>(
      `INSERT INTO rail_operations
         (id, rail, kind, funding_source_id, user_id, ref_id, rail_idempotency_key,
          amount_cents, status, token_ref, last4, network_reference_id, submitted_at)
       VALUES ($1, 'card', 'card_refund', $2, $3, $4, $5, $6, 'captured', $7, $8, $9, $10)
       ON CONFLICT (rail, rail_idempotency_key) DO NOTHING
       RETURNING *`,
      [
        opId,
        original.funding_source_id,
        original.user_id,
        req.refId,
        req.railIdempotencyKey,
        Number(req.amount),
        original.token_ref,
        original.last4,
        networkReferenceId(),
        now,
      ],
    );
    if (inserted[0] === undefined) {
      const existing = await tx.query<OpDbRow>(
        `SELECT * FROM rail_operations WHERE rail = 'card' AND rail_idempotency_key = $1`,
        [req.railIdempotencyKey],
      );
      const row = existing.rows[0];
      if (row === undefined) throw new Error('refund upsert lost its row');
      return mapOpRow(row);
    }
    // Links to the original via the settlement file's original_network_reference_id column;
    // settles on its own T+1 schedule.
    await tx.query(
      `UPDATE rail_operations SET chargeback_reason_code = NULL WHERE id = $1`,
      [opId],
    );
    await tx.query(
      `INSERT INTO sim_rail_events (rail, rail_op_id, fire_at, kind, payload)
       VALUES ('card', $1, $2, 'card_settle', $3)`,
      [
        opId,
        new Date(now.getTime() + 24 * 3600_000),
        JSON.stringify({ originalNetworkReferenceId: original.network_reference_id }),
      ],
    );
    return mapOpRow(inserted[0]);
  }

  async getOperation(railOpId: string): Promise<RailOperation | null> {
    const { rows } = await query<OpDbRow>(`SELECT * FROM rail_operations WHERE id = $1`, [railOpId]);
    return rows[0] !== undefined ? mapOpRow(rows[0]) : null;
  }

  async generateSettlementReport(businessDate: string): Promise<SettlementFileRef> {
    return generateCardSettlementReport(businessDate, this.#clock);
  }
}
