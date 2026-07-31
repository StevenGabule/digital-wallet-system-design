/**
 * Split 07 §6.8 under plan D2 — 03 owns the KYB record AND the machine; `merchants.status`
 * is a projection of 03's `kyc_profiles` for the `mer_*` subject, and activation (opening
 * the `merchant_payout` account) happens when the projection sees `approved`.
 */
import type { Principal } from '@app/auth';
import { AppError, ConflictError, newId } from '@app/core';
import { query, withTransaction, type Tx } from '@app/db';
import { PgErrorCode } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { openAccount } from '@app/ledger';
import {
  openProfile,
  requireKycApproved,
  submitApplication,
  submitKyb as kycSubmitKyb,
  type CipPerson,
  type KycDeps,
  type KybBusiness,
} from '@app/kyc';

export interface Merchant {
  id: string;
  ownerUserId: string;
  legalName: string;
  displayName: string;
  status: 'draft' | 'kyb_pending' | 'kyb_review' | 'active' | 'rejected' | 'suspended';
  statusReason: string | null;
  payoutAccountId: string | null;
  payoutFundingSourceId: string | null;
  feeBps: number;
  feeFixedCents: number;
  payoutSchedule: 'daily' | 'weekly' | 'manual';
  minPayoutCents: number;
  payoutBlockedReason: string | null;
}

interface MerchantRow {
  id: string;
  owner_user_id: string;
  legal_name: string;
  display_name: string;
  status: Merchant['status'];
  status_reason: string | null;
  payout_account_id: string | null;
  payout_funding_source_id: string | null;
  fee_bps: number;
  fee_fixed_cents: string;
  payout_schedule: Merchant['payoutSchedule'];
  min_payout_cents: string;
  payout_blocked_reason: string | null;
}

export function mapMerchant(row: MerchantRow): Merchant {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    legalName: row.legal_name,
    displayName: row.display_name,
    status: row.status,
    statusReason: row.status_reason,
    payoutAccountId: row.payout_account_id,
    payoutFundingSourceId: row.payout_funding_source_id,
    feeBps: row.fee_bps,
    feeFixedCents: Number(row.fee_fixed_cents),
    payoutSchedule: row.payout_schedule,
    minPayoutCents: Number(row.min_payout_cents),
    payoutBlockedReason: row.payout_blocked_reason,
  };
}

const MERCHANT_COLUMNS = `id, owner_user_id, legal_name, display_name, status, status_reason,
  payout_account_id, payout_funding_source_id, fee_bps, fee_fixed_cents::text AS fee_fixed_cents,
  payout_schedule, min_payout_cents::text AS min_payout_cents, payout_blocked_reason`;

const PROHIBITED_MCCS = new Set(['7995', '5967', '6051']); // gambling, adult a/v, crypto

export interface CreateMerchantInput {
  legalName: string;
  displayName: string;
  entityType: 'sole_prop' | 'llc' | 'corporation' | 'partnership' | 'nonprofit';
  mcc: string;
  website?: string;
}

export async function createMerchant(p: Principal, input: CreateMerchantInput): Promise<Merchant> {
  await requireKycApproved(p.userId); // the OWNER must be a verified user first
  if (!/^[0-9]{4}$/.test(input.mcc) || PROHIBITED_MCCS.has(input.mcc)) {
    throw new AppError({ code: 'invalid_mcc', httpStatus: 422, message: 'that MCC is not accepted' });
  }
  const id = newId('mer');
  return withTransaction(
    async (tx) => {
      // §5.1: one merchant per owner — every merchant-auth route resolves BY owner.
      // The predicate read is safe under SERIALIZABLE (a concurrent twin aborts).
      const { rows: dup } = await tx.query(`SELECT 1 FROM merchants WHERE owner_user_id = $1`, [p.userId]);
      if (dup.length > 0) throw new ConflictError('merchant_already_exists', 'this user already has a merchant');
      const { rows } = await tx.query<MerchantRow>(
        `INSERT INTO merchants (id, owner_user_id, legal_name, display_name, entity_type, mcc, website)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING ${MERCHANT_COLUMNS}`,
        [id, p.userId, input.legalName, input.displayName, input.entityType, input.mcc, input.website ?? null],
      );
      await openProfile(tx, { subjectId: id, subjectType: 'merchant' }); // 03's record begins here
      return mapMerchant(rows[0] as MerchantRow);
    },
    { isolation: 'serializable' },
  );
}

/** Resolve THE merchant for a merchant-scoped route (§5.1 makes it unique per owner). */
export async function merchantByOwner(p: Principal): Promise<Merchant> {
  const { rows } = await query<MerchantRow>(
    `SELECT ${MERCHANT_COLUMNS} FROM merchants WHERE owner_user_id = $1`,
    [p.userId],
  );
  if (rows[0] === undefined) {
    throw new AppError({ code: 'merchant_not_found', httpStatus: 404, message: 'no merchant for this user' });
  }
  return mapMerchant(rows[0]);
}

export async function getMerchant(merchantId: string): Promise<Merchant | null> {
  const { rows } = await query<MerchantRow>(
    `SELECT ${MERCHANT_COLUMNS} FROM merchants WHERE id = $1`,
    [merchantId],
  );
  return rows[0] !== undefined ? mapMerchant(rows[0]) : null;
}

/**
 * The SAME read on the caller's transaction. Inside a withTransaction callback this is the
 * ONLY correct form — a pool query from within a tx waits for a free connection while every
 * connection is held by a tx doing the same, and the pool livelocks under load.
 */
export async function getMerchantTx(tx: Tx, merchantId: string): Promise<Merchant | null> {
  const { rows } = await tx.query<MerchantRow>(
    `SELECT ${MERCHANT_COLUMNS} FROM merchants WHERE id = $1`,
    [merchantId],
  );
  return rows[0] !== undefined ? mapMerchant(rows[0]) : null;
}

export async function requireOwnedMerchant(p: Principal, merchantId: string): Promise<Merchant> {
  const merchant = await getMerchant(merchantId);
  if (merchant === null) {
    throw new AppError({ code: 'merchant_not_found', httpStatus: 404, message: 'no such merchant' });
  }
  if (merchant.ownerUserId !== p.userId) {
    throw new AppError({ code: 'not_merchant_owner', httpStatus: 403, message: 'not your merchant' });
  }
  return merchant;
}

/** The payment gate (§6.8). */
export async function requireActive(merchantId: string): Promise<Merchant> {
  const merchant = await getMerchant(merchantId);
  if (merchant === null) {
    throw new AppError({ code: 'merchant_not_found', httpStatus: 404, message: 'no such merchant' });
  }
  if (merchant.status !== 'active') {
    throw new AppError({ code: 'merchant_not_active', httpStatus: 403, message: 'this merchant cannot accept payments' });
  }
  return merchant;
}

// ── KYB submission: map the §5.1 body onto 03's KybBusiness and run 03's pipeline ─────────

export interface KybSubmissionInput {
  taxId: string;
  registeredAddress: { line1: string; line2?: string; city: string; region: string; postalCode: string };
  formationState: string;
  expectedMonthlyVolumeCents: number;
  principals: {
    role: 'beneficial_owner' | 'control_person';
    ownershipBps: number;
    fullName: string;
    dob: string;
    ssnLast4?: string;
    email?: string;
    phone?: string;
  }[];
}

function principalToCip(principal: KybSubmissionInput['principals'][number], address: KybSubmissionInput['registeredAddress']): CipPerson {
  const parts = principal.fullName.trim().split(/\s+/);
  const legalFirstName = parts[0] ?? principal.fullName;
  const legalLastName = parts.length > 1 ? (parts[parts.length - 1] as string) : principal.fullName;
  return {
    legalFirstName,
    legalLastName,
    dateOfBirth: principal.dob,
    address: { ...address, country: 'US' },
    // KYB principals are screened on name+dob; the ssnLast4 is the identifier captured
    // (plan D2: the full-SSN CIP shape is consumer onboarding, not KYB).
    governmentId: { type: 'ssn', value: principal.ssnLast4 ?? '0000', issuingCountry: 'US' },
    phone: principal.phone ?? '+19999999999',
    email: principal.email ?? 'kyb@placeholder.invalid',
  };
}

export async function submitMerchantKyb(
  p: Principal,
  merchantId: string,
  input: KybSubmissionInput,
  deps: KycDeps,
): Promise<Merchant> {
  const merchant = await requireOwnedMerchant(p, merchantId);
  if (merchant.status !== 'draft') {
    throw new ConflictError('merchant_not_in_draft', 'KYB has already been submitted');
  }
  if (!input.principals.some((x) => x.role === 'control_person')) {
    throw new AppError({ code: 'kyb_missing_control_person', httpStatus: 422, message: 'a control person is required' });
  }
  const totalBps = input.principals.reduce((a, x) => a + x.ownershipBps, 0);
  if (
    totalBps > 10_000 ||
    input.principals.some((x) => x.role === 'beneficial_owner' && x.ownershipBps < 2_500)
  ) {
    throw new AppError({ code: 'kyb_ownership_incomplete', httpStatus: 422, message: 'the ownership table is not coherent' });
  }

  const { rows } = await query<{ entity_type: string; mcc: string; website: string | null }>(
    `SELECT entity_type, mcc, website FROM merchants WHERE id = $1`,
    [merchantId],
  );
  const detail = rows[0] as { entity_type: string; mcc: string; website: string | null };
  const business: KybBusiness = {
    legalName: merchant.legalName,
    dbaName: merchant.displayName,
    entityType: (detail.entity_type === 'sole_prop' || detail.entity_type === 'nonprofit'
      ? 'sole_proprietorship'
      : detail.entity_type) as KybBusiness['entityType'],
    taxId: input.taxId, // envelope-encrypted inside 03; 07 stores nothing
    formationRegion: input.formationState,
    mcc: detail.mcc,
    ...(detail.website !== null ? { website: detail.website } : {}),
    address: { ...input.registeredAddress, country: 'US' },
    owners: input.principals.map((principal) => ({
      role: principal.role,
      ownershipBps: principal.ownershipBps,
      person: principalToCip(principal, input.registeredAddress),
    })),
  };

  try {
    await kycSubmitKyb(merchantId, business);
  } catch (e) {
    const cause = ((e as { cause?: unknown }).cause ?? e) as { code?: string };
    if (cause.code === (PgErrorCode.UniqueViolation as string)) {
      throw new ConflictError('kyb_already_pending', 'a submission is already in flight');
    }
    throw e;
  }
  await submitApplication(merchantId, deps); // screen entity + every owner, then the provider

  await query(
    `UPDATE merchants SET status = 'kyb_pending', updated_at = now() WHERE id = $1 AND status = 'draft'`,
    [merchantId],
  );
  await withTransaction((tx) =>
    enqueueEvent(tx, {
      type: 'merchant.kyb.submitted',
      aggregateId: merchantId,
      payload: { merchantId },
    }),
  );
  return (await getMerchant(merchantId)) as Merchant;
}

/**
 * The projection sync (plan D2): reads 03's profile per merchant and applies the mapping —
 * `pending → kyb_pending`, `manual_review → kyb_review`, `approved → ACTIVATE`,
 * `rejected → rejected`, `suspended → suspended` (+ payout block). Idempotent per tick.
 */
export async function syncMerchantKybStatus(): Promise<{ activated: number; changed: number }> {
  const { rows } = await query<{ merchant_id: string; m_status: string; k_status: string; k_reason: string | null }>(
    `SELECT m.id AS merchant_id, m.status AS m_status, k.status AS k_status, k.status_reason AS k_reason
       FROM merchants m JOIN kyc_profiles k ON k.subject_id = m.id
      WHERE m.status IN ('kyb_pending', 'kyb_review', 'active')`,
  );
  let activated = 0;
  let changed = 0;
  for (const row of rows) {
    const target =
      row.k_status === 'pending'
        ? 'kyb_pending'
        : row.k_status === 'manual_review'
          ? 'kyb_review'
          : row.k_status === 'approved'
            ? 'active'
            : row.k_status === 'rejected'
              ? 'rejected'
              : row.k_status === 'suspended'
                ? 'suspended'
                : row.m_status;
    if (target === row.m_status) continue;
    changed += 1;

    await withTransaction(
      async (tx) => {
        if (target === 'active') {
          // Activation: open the accrual account and flip status, one transaction (§6.8).
          const account = await openAccount(tx, { kind: 'merchant_payout', ownerId: row.merchant_id, currency: 'USD' });
          await tx.query(
            `UPDATE merchants SET status = 'active', payout_account_id = $2, status_reason = NULL,
                    updated_at = now()
              WHERE id = $1 AND status IN ('kyb_pending','kyb_review')`,
            [row.merchant_id, account.id],
          );
          await enqueueEvent(tx, {
            type: 'merchant.kyb.approved',
            aggregateId: row.merchant_id,
            payload: { merchantId: row.merchant_id, payoutAccountId: account.id },
          });
          activated += 1;
          return;
        }
        if (target === 'suspended') {
          await tx.query(
            `UPDATE merchants SET status = 'suspended', status_reason = $2,
                    payout_blocked_reason = coalesce(payout_blocked_reason, 'screening_hit'),
                    updated_at = now()
              WHERE id = $1`,
            [row.merchant_id, row.k_reason ?? 'screening_hit'],
          );
          await enqueueEvent(tx, {
            type: 'merchant.suspended',
            aggregateId: row.merchant_id,
            payload: { merchantId: row.merchant_id, reason: row.k_reason ?? 'screening_hit' },
          });
          return;
        }
        if (target === 'rejected') {
          await tx.query(
            `UPDATE merchants SET status = 'rejected', status_reason = $2, updated_at = now()
              WHERE id = $1`,
            [row.merchant_id, row.k_reason ?? 'kyb_rejected'],
          );
          await enqueueEvent(tx, {
            type: 'merchant.kyb.rejected',
            aggregateId: row.merchant_id,
            payload: { merchantId: row.merchant_id, reason: row.k_reason ?? 'kyb_rejected' },
          });
          return;
        }
        await tx.query(`UPDATE merchants SET status = $2, updated_at = now() WHERE id = $1`, [
          row.merchant_id,
          target,
        ]);
      },
      { isolation: 'serializable' },
    );
  }
  return { activated, changed };
}
