/**
 * Split 10 §6.7 — THE freeze primitive. `accounts.status = 'frozen'` is written here and
 * nowhere else; 06's async scorer and a support agent call the same function. Freezes
 * STACK: the account is frozen iff at least one unreleased row exists, and releasing one
 * recomputes the status in the same transaction.
 */
import type { Principal } from '@app/auth';
import { AppError, ConflictError, correlationId, newId } from '@app/core';
import { query, type Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import { writeAudit } from './audit.ts';

export type FreezeOrigin = 'risk' | 'agent' | 'legal' | 'dispute';
export type FreezeActor =
  | { kind: 'agent'; principal: Principal }
  | { kind: 'system'; serviceId: string };

export interface Freeze {
  id: string;
  accountId: string;
  userId: string;
  origin: FreezeOrigin;
  reasonCode: string;
  inflightSagaIds: string[];
  appliedAt: Date;
  releasedAt: Date | null;
}

interface FreezeRow {
  id: string; account_id: string; user_id: string; origin: FreezeOrigin;
  reason_code: string; inflight_saga_ids: string[]; applied_at: Date; released_at: Date | null;
  released_by_agent_id: string | null;
}

const mapFreeze = (r: FreezeRow): Freeze => ({
  id: r.id,
  accountId: r.account_id,
  userId: r.user_id,
  origin: r.origin,
  reasonCode: r.reason_code,
  inflightSagaIds: r.inflight_saga_ids,
  appliedAt: r.applied_at,
  releasedAt: r.released_at,
});

/** In-flight saga snapshot, injected so support-ops does not import 05 (05 imports run deeper). */
export type SagaSnapshotFn = (
  tx: Tx,
  accountId: string,
) => Promise<Array<{ sagaId: string; state: string; amountCents: number }>>;

let sagaSnapshot: SagaSnapshotFn = async () => [];
export function registerSagaSnapshot(fn: SagaSnapshotFn): void {
  sagaSnapshot = fn;
}

export async function freezeAccount(
  tx: Tx,
  actor: FreezeActor,
  input: { accountId: string; origin: FreezeOrigin; reasonCode: string; reasonText?: string },
): Promise<Freeze> {
  const { rows: accounts } = await tx.query<{ id: string; owner_id: string; status: string }>(
    `SELECT id, owner_id, status FROM accounts WHERE id = $1 FOR UPDATE`,
    [input.accountId],
  );
  const account = accounts[0];
  if (account === undefined) {
    throw new AppError({ code: 'account_not_found', httpStatus: 404, message: 'no such account' });
  }

  // §6.7: the agent's first screen shows exactly what escaped and for how much.
  const inflight = await sagaSnapshot(tx, input.accountId);
  const actorId = actor.kind === 'agent' ? actor.principal.userId : actor.serviceId;

  const { rows } = await tx.query<FreezeRow>(
    `INSERT INTO account_freezes
       (id, account_id, user_id, origin, actor_kind, actor_id, reason_code, reason_text, inflight_saga_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      newId('frz'), input.accountId, account.owner_id, input.origin, actor.kind, actorId,
      input.reasonCode, input.reasonText ?? null, inflight.map((s) => s.sagaId),
    ],
  );
  const freeze = rows[0] as FreezeRow;
  await tx.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [input.accountId]);

  await writeAudit(tx, {
    correlationId: correlationId(),
    actorKind: actor.kind === 'agent' ? 'agent' : 'system',
    actorId,
    actorScopes: actor.kind === 'agent' ? actor.principal.scopes : [],
    action: 'account.freeze',
    subjectKind: 'freeze',
    subjectId: freeze.id,
    before: { accountStatus: account.status },
    after: { accountStatus: 'frozen', origin: input.origin, reasonCode: input.reasonCode },
    reasonCode: input.reasonCode,
  });
  await enqueueEvent(tx, {
    type: 'account.frozen',
    aggregateId: input.accountId,
    payload: {
      accountId: input.accountId,
      userId: account.owner_id,
      freezeId: freeze.id,
      origin: input.origin,
      reasonCode: input.reasonCode,
      inflightSagaIds: freeze.inflight_saga_ids,
    },
  });
  return mapFreeze(freeze);
}

export async function releaseFreeze(
  tx: Tx,
  p: Principal,
  freezeId: string,
  input: { reasonCode: string; approvedByAgentId?: string },
): Promise<Freeze> {
  const { rows } = await tx.query<FreezeRow>(
    `SELECT * FROM account_freezes WHERE id = $1 FOR UPDATE`,
    [freezeId],
  );
  const freeze = rows[0];
  if (freeze === undefined) {
    throw new AppError({ code: 'freeze_not_found', httpStatus: 404, message: 'no such freeze' });
  }
  if (freeze.released_at !== null) {
    throw new ConflictError('freeze_already_released', 'this freeze was already released');
  }
  if (freeze.origin === 'risk') {
    // M5: one compromised support account must not unwind the async fraud control.
    if (input.approvedByAgentId === undefined) {
      throw new ConflictError('risk_freeze_requires_second_agent', 'a risk freeze needs a second agent');
    }
    if (input.approvedByAgentId === p.userId) {
      throw new AppError({ code: 'self_approval_forbidden', httpStatus: 403, message: 'the approver must differ' });
    }
  }

  const { rows: updated } = await tx.query<FreezeRow>(
    `UPDATE account_freezes
        SET released_at = now(), released_by_agent_id = $2,
            released_approved_by_agent_id = $3, release_reason_code = $4
      WHERE id = $1 RETURNING *`,
    [freezeId, p.userId, input.approvedByAgentId ?? null, input.reasonCode],
  );

  // Freezes stack: recompute from what remains, same transaction.
  const { rows: remaining } = await tx.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM account_freezes
      WHERE account_id = $1 AND released_at IS NULL`,
    [freeze.account_id],
  );
  const stillFrozen = Number(remaining[0]?.n ?? 0) > 0;
  if (!stillFrozen) {
    await tx.query(`UPDATE accounts SET status = 'active' WHERE id = $1 AND status = 'frozen'`, [
      freeze.account_id,
    ]);
  }

  await writeAudit(tx, {
    correlationId: correlationId(),
    actorKind: 'agent',
    actorId: p.userId,
    actorScopes: p.scopes,
    action: 'account.unfreeze',
    subjectKind: 'freeze',
    subjectId: freezeId,
    before: { released: false, origin: freeze.origin },
    after: { released: true, remainingActiveFreezes: Number(remaining[0]?.n ?? 0) },
    reasonCode: input.reasonCode,
  });
  await enqueueEvent(tx, {
    type: 'account.unfrozen',
    aggregateId: freeze.account_id,
    payload: {
      accountId: freeze.account_id,
      userId: freeze.user_id,
      freezeId,
      remainingActiveFreezes: Number(remaining[0]?.n ?? 0),
    },
  });
  return mapFreeze(updated[0] as FreezeRow);
}

export class AccountFrozenError extends AppError {
  constructor(accountId: string) {
    super({ code: 'account_frozen', httpStatus: 403, message: 'this account is frozen', details: { accountId } });
  }
}

/** The friendly edge check; the 0016 trigger is the one that cannot be bypassed. */
export async function assertNotFrozen(tx: Tx, accountId: string): Promise<void> {
  const { rows } = await tx.query<{ status: string }>(
    `SELECT status FROM accounts WHERE id = $1`,
    [accountId],
  );
  if (rows[0]?.status === 'frozen') throw new AccountFrozenError(accountId);
}

export async function assertNoneFrozen(tx: Tx, accountIds: readonly string[]): Promise<void> {
  for (const id of [...accountIds].sort()) await assertNotFrozen(tx, id);
}

export async function listFreezes(
  accountId: string,
  opts: { activeOnly?: boolean } = {},
): Promise<Freeze[]> {
  const { rows } = await query<FreezeRow>(
    `SELECT * FROM account_freezes
      WHERE account_id = $1 AND ($2::boolean IS NOT TRUE OR released_at IS NULL)
      ORDER BY applied_at DESC`,
    [accountId, opts.activeOnly === true],
  );
  return rows.map(mapFreeze);
}
