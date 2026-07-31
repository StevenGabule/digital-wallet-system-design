/**
 * Split 04 §6.8–§6.10 — linking, micro-deposit verification, unlink. The KYC gate runs on
 * creation only (§6.9), BEFORE the token exchange, so a non-approved user cannot burn a
 * processor token.
 */
import { randomInt } from 'node:crypto';
import { AppError, ConflictError } from '@app/core';
import { query, withTransaction } from '@app/db';
import { PgErrorCode } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { requireKycApproved } from '@app/kyc';
import { railId } from './ids.ts';
import type { RailClock } from './clock.ts';
import { mapFsRow, type FundingSourceReader } from './reader.ts';
import type { BankRail, CardRail, FundingSource } from './types.ts';

export interface LinkDeps {
  bank: BankRail;
  card: CardRail;
  clock: RailClock;
}

const MICRO_DEPOSIT_WINDOW_DAYS = 10;

export type LinkRequest =
  | { kind: 'bank'; linkToken: string; verification: 'instant' | 'micro_deposit' }
  | { kind: 'card'; processorToken: string };

export async function linkFundingSource(
  userId: string,
  body: LinkRequest,
  deps: LinkDeps,
): Promise<FundingSource & { microDepositExpiresAt?: Date }> {
  // F1's hard gate, before the rail sees anything (§6.9).
  try {
    await requireKycApproved(userId);
  } catch (e) {
    await recordLinkAttempt(userId, body.kind, 'kyc_not_approved');
    // §5's vocabulary for this surface.
    throw new AppError({
      code: 'kyc_not_approved',
      httpStatus: 403,
      message: 'identity verification is required before linking a funding source',
      cause: e,
    });
  }

  try {
    const source =
      body.kind === 'card'
        ? await linkCard(userId, body.processorToken, deps)
        : await linkBank(userId, body.linkToken, body.verification, deps);
    await recordLinkAttempt(userId, body.kind, 'linked');
    return source;
  } catch (e) {
    const cause = ((e as { cause?: unknown }).cause ?? e) as { code?: string; constraint?: string };
    if (
      cause.code === (PgErrorCode.UniqueViolation as string) &&
      cause.constraint === 'fs_unique_live_token'
    ) {
      await recordLinkAttempt(userId, body.kind, 'already_linked');
      throw new ConflictError(
        'funding_source_already_linked',
        'this account is already linked',
      );
    }
    await recordLinkAttempt(userId, body.kind, 'failed');
    throw e;
  }
}

async function recordLinkAttempt(userId: string, kind: string, outcome: string): Promise<void> {
  await withTransaction((tx) =>
    enqueueEvent(tx, {
      type: 'funding_source.link_attempted',
      aggregateId: userId,
      payload: { userId, kind, outcome },
    }),
  ).catch(() => undefined); // observability, never a request failure
}

async function linkCard(
  userId: string,
  processorToken: string,
  deps: LinkDeps,
): Promise<FundingSource> {
  const card = await deps.card.exchangeProcessorToken({ userId, processorToken });
  const id = railId('fs');
  return withTransaction(async (tx) => {
    const { rows } = await tx.query(
      `INSERT INTO funding_sources
         (id, user_id, kind, provider, provider_token, card_brand, last4, exp_month, exp_year,
          status, verification_method, verified_at)
       VALUES ($1, $2, 'card', 'card_processor', $3, $4, $5, $6, $7, 'active', 'none', now())
       RETURNING *`,
      [id, userId, card.providerToken, card.brand, card.last4, card.expMonth, card.expYear],
    );
    await enqueueEvent(tx, {
      type: 'funding_source.linked',
      aggregateId: id,
      payload: { fundingSourceId: id, userId, kind: 'card', brand: card.brand, last4: card.last4, status: 'active' },
    });
    return mapFsRow(rows[0] as never);
  });
}

async function linkBank(
  userId: string,
  linkToken: string,
  verification: 'instant' | 'micro_deposit',
  deps: LinkDeps,
): Promise<FundingSource & { microDepositExpiresAt?: Date }> {
  const bank = await deps.bank.exchangeLinkToken({ userId, linkToken });
  const instant = verification === 'instant' && bank.instantlyVerified;
  const id = railId('fs');
  const now = await deps.clock.now();

  return withTransaction(async (tx) => {
    const { rows } = await tx.query(
      `INSERT INTO funding_sources
         (id, user_id, kind, provider, provider_token, bank_account_type, institution_name,
          rdfi_routing, last4, status, verification_method, verified_at)
       VALUES ($1, $2, 'bank', 'aggregator', $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        id, userId, bank.providerToken, bank.accountType, bank.institutionName,
        bank.rdfiRouting, bank.last4,
        instant ? 'active' : 'pending_verification',
        instant ? 'instant' : 'micro_deposit',
        instant ? now : null,
      ],
    );
    let expiresAt: Date | undefined;
    if (!instant) {
      expiresAt = new Date(now.getTime() + MICRO_DEPOSIT_WINDOW_DAYS * 24 * 3600_000);
      await tx.query(
        `INSERT INTO funding_source_verifications
           (id, funding_source_id, method, amount1_cents, amount2_cents, status, expires_at)
         VALUES ($1, $2, 'micro_deposit', $3, $4, 'awaiting_deposit', $5)`,
        [railId('fsv'), id, randomInt(1, 100), randomInt(1, 100), expiresAt],
      );
      await deps.bank.initiateMicroDeposits(tx, { fundingSourceId: id, userId });
    }
    await enqueueEvent(tx, {
      type: 'funding_source.linked',
      aggregateId: id,
      payload: {
        fundingSourceId: id, userId, kind: 'bank', brand: null, last4: bank.last4,
        status: instant ? 'active' : 'pending_verification',
      },
    });
    const source = mapFsRow(rows[0] as never);
    return expiresAt !== undefined ? { ...source, microDepositExpiresAt: expiresAt } : source;
  });
}

/**
 * §6.8 — multiset comparison under FOR UPDATE; three failures are terminal.
 *
 * The attempt increment and the failure decision COMMIT before the error is thrown — a
 * thrown-inside-the-transaction 422 would roll the counter back and hand a brute-forcer
 * unlimited guesses (found by this split's own attempts test).
 */
export async function verifyMicroDeposits(
  userId: string,
  fundingSourceId: string,
  amountsCents: [number, number],
  deps: { clock: RailClock },
): Promise<FundingSource> {
  const now = await deps.clock.now();
  type Outcome =
    | { kind: 'verified'; source: FundingSource }
    | { kind: 'mismatch'; attemptsRemaining: number }
    | { kind: 'exhausted' }
    | { kind: 'expired' };
  const outcome = await withTransaction<Outcome>(async (tx) => {
    const { rows: fsRows } = await tx.query<{ status: string; user_id: string }>(
      `SELECT status, user_id FROM funding_sources WHERE id = $1 FOR UPDATE`,
      [fundingSourceId],
    );
    const fs = fsRows[0];
    if (fs === undefined || fs.user_id !== userId) {
      throw new AppError({ code: 'funding_source_not_found', httpStatus: 404, message: 'no such funding source' });
    }
    if (fs.status !== 'pending_verification') {
      throw new ConflictError('verification_not_pending', 'this source is not awaiting verification');
    }
    const { rows: vRows } = await tx.query<{
      id: string; amount1_cents: number; amount2_cents: number; attempts: number;
      status: string; expires_at: Date;
    }>(
      `SELECT id, amount1_cents, amount2_cents, attempts, status, expires_at
         FROM funding_source_verifications
        WHERE funding_source_id = $1 AND status IN ('awaiting_deposit','awaiting_amounts')
        FOR UPDATE`,
      [fundingSourceId],
    );
    const v = vRows[0];
    if (v === undefined) {
      throw new ConflictError('verification_not_pending', 'no open verification');
    }
    if (now.getTime() > v.expires_at.getTime()) {
      await tx.query(`UPDATE funding_source_verifications SET status = 'expired' WHERE id = $1`, [v.id]);
      return { kind: 'expired' };
    }
    if (v.status === 'awaiting_deposit') {
      throw new ConflictError('micro_deposits_not_delivered', 'the deposits have not landed yet');
    }

    const expected = [v.amount1_cents, v.amount2_cents].sort((a, b) => a - b);
    const given = [...amountsCents].sort((a, b) => a - b);
    if (expected[0] === given[0] && expected[1] === given[1]) {
      await tx.query(
        `UPDATE funding_source_verifications SET status = 'verified', verified_at = $2 WHERE id = $1`,
        [v.id, now],
      );
      const { rows } = await tx.query(
        `UPDATE funding_sources SET status = 'active', verified_at = $2, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [fundingSourceId, now],
      );
      await enqueueEvent(tx, {
        type: 'funding_source.verified',
        aggregateId: fundingSourceId,
        payload: { fundingSourceId, userId, method: 'micro_deposit' },
      });
      return { kind: 'verified', source: mapFsRow(rows[0] as never) };
    }

    const attempts = v.attempts + 1;
    if (attempts >= 3) {
      await tx.query(
        `UPDATE funding_source_verifications SET status = 'failed', attempts = $2 WHERE id = $1`,
        [v.id, attempts],
      );
      await tx.query(
        `UPDATE funding_sources SET status = 'verification_failed', updated_at = now() WHERE id = $1`,
        [fundingSourceId],
      );
      await enqueueEvent(tx, {
        type: 'funding_source.verification_failed',
        aggregateId: fundingSourceId,
        payload: { fundingSourceId, userId, reason: 'attempts_exhausted' },
      });
      return { kind: 'exhausted' };
    }
    await tx.query(
      `UPDATE funding_source_verifications SET attempts = $2 WHERE id = $1`,
      [v.id, attempts],
    );
    return { kind: 'mismatch', attemptsRemaining: 3 - attempts };
  }, { isolation: 'serializable' });

  switch (outcome.kind) {
    case 'verified':
      return outcome.source;
    case 'expired':
      throw new AppError({
        code: 'micro_deposit_expired',
        httpStatus: 410,
        message: 'the verification window has closed',
      });
    case 'exhausted':
      throw new AppError({
        code: 'micro_deposit_attempts_exhausted',
        httpStatus: 429,
        message: 'verification failed; link the account again',
      });
    case 'mismatch':
      throw new AppError({
        code: 'micro_deposit_amounts_mismatch',
        httpStatus: 422,
        message: 'those amounts do not match',
        details: { attemptsRemaining: outcome.attemptsRemaining },
      });
  }
}

/** §6.10 — a soft state change, never a refusal, idempotent by nature. */
export async function unlinkFundingSource(userId: string, fundingSourceId: string): Promise<void> {
  await withTransaction(async (tx) => {
    const { rows } = await tx.query<{ status: string }>(
      `SELECT status FROM funding_sources WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [fundingSourceId, userId],
    );
    const row = rows[0];
    if (row === undefined) {
      throw new AppError({ code: 'funding_source_not_found', httpStatus: 404, message: 'no such funding source' });
    }
    if (row.status === 'unlinked') return; // 204 twice
    await tx.query(
      `UPDATE funding_sources SET status = 'unlinked', unlinked_at = now(), updated_at = now()
        WHERE id = $1`,
      [fundingSourceId],
    );
    await enqueueEvent(tx, {
      type: 'funding_source.unlinked',
      aggregateId: fundingSourceId,
      payload: { fundingSourceId, userId },
    });
  });
}

export async function getOwnedFundingSource(
  userId: string,
  id: string,
  reader: FundingSourceReader,
): Promise<FundingSource> {
  const source = await reader.get(id);
  if (source === null || source.userId !== userId) {
    // 404, not 403 — ids must not be probeable across accounts (§6.11).
    throw new AppError({ code: 'funding_source_not_found', httpStatus: 404, message: 'no such funding source' });
  }
  return source;
}

/** The §5 projection: never the provider token — the fs_* id IS the reference. */
export function fsView(source: FundingSource & { microDepositExpiresAt?: Date }): Record<string, unknown> {
  return {
    id: source.id,
    kind: source.kind,
    ...(source.kind === 'card'
      ? { brand: source.brand, expMonth: source.expMonth, expYear: source.expYear }
      : { institution: source.institutionName, accountType: source.accountType }),
    last4: source.last4,
    status: source.status,
    verification: source.verificationMethod,
    ...(source.microDepositExpiresAt !== undefined
      ? { microDepositExpiresAt: source.microDepositExpiresAt.toISOString() }
      : {}),
    createdAt: source.createdAt.toISOString(),
  };
}

/** Reads used by the routes; kept here so the service stays thin. */
export async function listFundingSources(userId: string, includeUnlinked: boolean): Promise<FundingSource[]> {
  const { rows } = await query(
    includeUnlinked
      ? `SELECT * FROM funding_sources WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`
      : `SELECT * FROM funding_sources WHERE user_id = $1 AND status <> 'unlinked'
          ORDER BY created_at DESC LIMIT 50`,
    [userId],
  );
  return rows.map((r) => mapFsRow(r as never));
}
