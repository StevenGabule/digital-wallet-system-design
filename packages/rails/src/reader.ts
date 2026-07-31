/** Split 04 §4.7 — FundingSourceReader, plus the row mappers the sims share. */
import type { Money } from '@app/core';
import { query } from '@app/db';
import type { Tx } from '@app/db';
import {
  FundingSourceNotUsableError,
  type FundingSource,
  type NachaReturnCode,
  type RailOperation,
} from './types.ts';

export interface OpDbRow {
  id: string;
  rail: 'bank' | 'card';
  kind: RailOperation['kind'];
  funding_source_id: string;
  user_id: string;
  ref_id: string | null;
  amount_cents: string;
  status: RailOperation['status'];
  token_ref: string;
  last4: string;
  trace_number: string | null;
  network_reference_id: string | null;
  effective_date: string | Date | null;
  expected_settlement_date: string | Date | null;
  return_code: string | null;
  chargeback_reason_code: string | null;
  submitted_at: Date | null;
  settled_at: Date | null;
}

function dateStr(v: string | Date | null): string | null {
  if (v === null) return null;
  if (!(v instanceof Date)) return v;
  // node-pg parses a `date` column as LOCAL midnight; toISOString() would shift it a day on
  // any UTC+ machine. Local getters invert pg's parse exactly.
  const m = String(v.getMonth() + 1).padStart(2, '0');
  const d = String(v.getDate()).padStart(2, '0');
  return `${v.getFullYear()}-${m}-${d}`;
}

export function mapOpRow(row: OpDbRow): RailOperation {
  return {
    id: row.id,
    rail: row.rail,
    kind: row.kind,
    fundingSourceId: row.funding_source_id,
    userId: row.user_id,
    refId: row.ref_id,
    amount: Number(row.amount_cents) as Money,
    status: row.status,
    last4: row.last4,
    traceNumber: row.trace_number,
    networkReferenceId: row.network_reference_id,
    effectiveDate: dateStr(row.effective_date),
    expectedSettlementDate: dateStr(row.expected_settlement_date),
    returnCode: row.return_code as NachaReturnCode | null,
    chargebackReasonCode: row.chargeback_reason_code as RailOperation['chargebackReasonCode'],
    submittedAt: row.submitted_at,
    settledAt: row.settled_at,
  };
}

interface FsDbRow {
  id: string;
  user_id: string;
  kind: 'bank' | 'card';
  card_brand: string | null;
  institution_name: string | null;
  bank_account_type: 'checking' | 'savings' | null;
  last4: string;
  exp_month: number | null;
  exp_year: number | null;
  status: FundingSource['status'];
  verification_method: FundingSource['verificationMethod'];
  created_at: Date;
}

export function mapFsRow(row: FsDbRow): FundingSource {
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    brand: row.card_brand,
    institutionName: row.institution_name,
    accountType: row.bank_account_type,
    last4: row.last4,
    expMonth: row.exp_month,
    expYear: row.exp_year,
    status: row.status,
    verificationMethod: row.verification_method,
    createdAt: row.created_at,
  };
}

const FS_COLUMNS = `id, user_id, kind, card_brand, institution_name, bank_account_type,
  last4, exp_month, exp_year, status, verification_method, created_at`;

export interface FundingSourceReader {
  get(id: string): Promise<FundingSource | null>;
  listForUser(userId: string): Promise<FundingSource[]>;
  requireUsable(tx: Tx, id: string, userId: string): Promise<FundingSource>;
}

export const fundingSourceReader: FundingSourceReader = {
  async get(id) {
    const { rows } = await query<FsDbRow>(
      `SELECT ${FS_COLUMNS} FROM funding_sources WHERE id = $1`,
      [id],
    );
    return rows[0] !== undefined ? mapFsRow(rows[0]) : null;
  },

  async listForUser(userId) {
    const { rows } = await query<FsDbRow>(
      `SELECT ${FS_COLUMNS} FROM funding_sources
        WHERE user_id = $1 AND status <> 'unlinked'
        ORDER BY created_at DESC LIMIT 50`,
      [userId],
    );
    return rows.map(mapFsRow);
  },

  /**
   * Locks the row FOR UPDATE, asserts ownership and status='active' — 05 and 07 call this
   * inside their transaction so an unlink cannot interleave between check and use (§6.10).
   */
  async requireUsable(tx, id, userId) {
    const { rows } = await tx.query<FsDbRow>(
      `SELECT ${FS_COLUMNS} FROM funding_sources WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const row = rows[0];
    if (row === undefined) throw new FundingSourceNotUsableError('not_found');
    if (row.user_id !== userId) throw new FundingSourceNotUsableError('not_owned');
    if (row.status !== 'active') {
      throw new FundingSourceNotUsableError(row.status as FundingSourceNotUsableError['reason']);
    }
    return mapFsRow(row);
  },
};
