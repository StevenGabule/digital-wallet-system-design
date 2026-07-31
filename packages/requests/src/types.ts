/** Split 08 §4.1 — the public shapes. */
import type { Money } from '@app/core';
import type { IdentityGate, RiskGate } from '@app/ledger';

export type RequestStatus = 'pending' | 'accepted' | 'declined' | 'expired' | 'cancelled';
export type SplitStatus = 'open' | 'settled' | 'closed_unsettled' | 'cancelled';

/** Exactly one of the three (plan D6). */
export type PayeeIdentifier = { userId: string } | { handle: string } | { phone: string };

export interface MoneyRequest {
  id: string;
  requesterId: string;
  payerId: string;
  amountCents: Money;
  currency: 'USD';
  note?: string;
  status: RequestStatus;
  splitId?: string;
  transferId?: string;
  expiresAt: Date;
  resolvedAt?: Date;
  createdAt: Date;
}

export interface SplitParticipant {
  position: number;
  payerId: string;
  shareCents: Money;
  requestId?: string;
  status: RequestStatus | 'nothing_owed';
}

export interface SplitView {
  id: string;
  creatorId: string;
  totalCents: Money;
  currency: 'USD';
  mode: 'even' | 'custom';
  memo?: string;
  status: SplitStatus;
  collectedCents: Money;
  outstandingCents: Money;
  participants: SplitParticipant[];
  createdAt: Date;
  cancelledAt?: Date;
}

export interface RequestDeps {
  riskGate: RiskGate;
  identityGate: IdentityGate;
}

export interface RequestRow {
  id: string;
  requester_id: string;
  payer_id: string;
  amount_cents: string;
  currency: 'USD';
  note: string | null;
  status: RequestStatus;
  split_id: string | null;
  transfer_id: string | null;
  expires_at: Date;
  resolved_at: Date | null;
  created_at: Date;
}

export function mapRequest(row: RequestRow): MoneyRequest {
  return {
    id: row.id,
    requesterId: row.requester_id,
    payerId: row.payer_id,
    amountCents: Number(row.amount_cents) as Money,
    currency: row.currency,
    ...(row.note !== null ? { note: row.note } : {}),
    status: row.status,
    ...(row.split_id !== null ? { splitId: row.split_id } : {}),
    ...(row.transfer_id !== null ? { transferId: row.transfer_id } : {}),
    expiresAt: row.expires_at,
    ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
    createdAt: row.created_at,
  };
}
