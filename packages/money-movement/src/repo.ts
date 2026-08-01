/** Row mappers and small saga persistence helpers shared by start/executor/worker. */
import type { Money } from '@app/core';
import type { Tx } from '@app/db';
import { query } from '@app/db';
import type { MoneySaga, SagaKind, SagaStatus, StepExecution } from './types.ts';

export interface SagaRow {
  id: string;
  kind: SagaKind;
  status: SagaStatus;
  rail: 'bank' | 'card';
  initiator_id: string;
  source_account_id: string;
  destination_account_id: string;
  funding_source_id: string;
  amount_cents: string;
  currency: string;
  hold_id: string | null;
  ref_id: string;
  reversal_ref_id: string | null;
  txn_id: string | null;
  rail_idempotency_key: string;
  rail_reference: string | null;
  rail_outcome_rank: number;
  rail_return_code: string | null;
  attempt_count: number;
  next_attempt_at: Date | null;
  indeterminate_since: Date | null;
  deadline_at: Date | null;
  created_at: Date;
  terminal_at: Date | null;
  correlation_id: string | null;
}

export function mapSaga(row: SagaRow): MoneySaga {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    rail: row.rail,
    initiatorId: row.initiator_id,
    sourceAccountId: row.source_account_id,
    destinationAccountId: row.destination_account_id,
    fundingSourceId: row.funding_source_id,
    amountCents: Number(row.amount_cents) as Money,
    currency: 'USD',
    refId: row.ref_id,
    reversalRefId: row.reversal_ref_id,
    txnId: row.txn_id,
    holdId: row.hold_id,
    railIdempotencyKey: row.rail_idempotency_key,
    railReference: row.rail_reference,
    railOutcomeRank: row.rail_outcome_rank,
    railReturnCode: row.rail_return_code,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    indeterminateSince: row.indeterminate_since,
    deadlineAt: row.deadline_at,
    createdAt: row.created_at,
    terminalAt: row.terminal_at,
    correlationId: row.correlation_id,
  };
}

export async function loadSaga(sagaId: string): Promise<MoneySaga | null> {
  const { rows } = await query<SagaRow>(`SELECT * FROM money_sagas WHERE id = $1`, [sagaId]);
  return rows[0] !== undefined ? mapSaga(rows[0]) : null;
}

export async function lockSaga(tx: Tx, sagaId: string): Promise<MoneySaga> {
  const { rows } = await tx.query<SagaRow>(
    `SELECT * FROM money_sagas WHERE id = $1 FOR UPDATE`,
    [sagaId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no saga ${sagaId}`);
  return mapSaga(row);
}

export async function loadSteps(sagaId: string): Promise<StepExecution[]> {
  const { rows } = await query<{
    step: StepExecution['step'];
    attempt: number;
    status: StepExecution['status'];
    request_hash: string;
    error_code: string | null;
    finished_at: Date | null;
  }>(
    `SELECT step, attempt, status, request_hash, error_code, finished_at
       FROM saga_step_executions WHERE saga_id = $1 ORDER BY id`,
    [sagaId],
  );
  return rows.map((r) => ({
    step: r.step,
    attempt: r.attempt,
    status: r.status,
    requestHash: r.request_hash,
    errorCode: r.error_code,
    finishedAt: r.finished_at,
  }));
}
