/**
 * Split 06 §4.2/§6.5/§6.6 — the ONE freeze mechanism and the step-up flag. Mutators run
 * inside a caller-supplied transaction so the state row, the append-only action row and the
 * outbox event commit together (non-negotiable 6). Callers run
 * `invalidateSubjectState(userId)` after commit (plan §3): the 300 s TTL and the Postgres
 * fallback bound a missed invalidation.
 */
import { AppError, log } from '@app/core';
import { redis } from '@app/config';
import { query } from '@app/db';
import type { Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';

export type FreezeSource = 'async_scorer' | 'support_agent' | 'system';

export interface FreezeInput {
  userId: string;
  source: FreezeSource;
  actor: string;
  reasonCode: string;
  caseRef?: string;
  detail?: Record<string, unknown>;
}

export class UnfreezeNotPermittedError extends AppError {
  constructor() {
    super({
      code: 'unfreeze_not_permitted',
      httpStatus: 403,
      message: 'a rule that froze an account cannot decide it was wrong',
    });
  }
}

interface StateRow {
  frozen: boolean;
  step_up_required: boolean;
  frozen_at: Date | null;
  freeze_reason_code: string | null;
  last_score: number | null;
}

/** Lock (or create) the state row. */
async function lockState(tx: Tx, userId: string): Promise<StateRow> {
  await tx.query(
    `INSERT INTO risk_subject_state (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
    [userId],
  );
  const { rows } = await tx.query<StateRow>(
    `SELECT frozen, step_up_required, frozen_at, freeze_reason_code, last_score
       FROM risk_subject_state WHERE user_id = $1 FOR UPDATE`,
    [userId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('risk_subject_state row vanished under lock');
  return row;
}

async function insertAction(
  tx: Tx,
  input: FreezeInput,
  action: 'freeze' | 'unfreeze' | 'step_up_set' | 'step_up_cleared',
): Promise<void> {
  await tx.query(
    `INSERT INTO risk_actions (user_id, action, source, actor, reason_code, case_ref, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.userId,
      action,
      input.source,
      input.actor,
      input.reasonCode,
      input.caseRef ?? null,
      JSON.stringify(input.detail ?? {}),
    ],
  );
}

/**
 * Split 10 (its plan D1): the risk state stays the gate's fast-path signal, but the
 * ACCOUNT-level freeze is 10's one primitive — accounts.status is written only there.
 * The same transaction carries both facts.
 */
async function accountFreezeViaSupportOps(
  tx: Tx,
  input: FreezeInput,
  op: 'freeze' | 'release',
  approvedByAgentId?: string,
): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
    [input.userId],
  );
  const walletId = rows[0]?.id;
  if (walletId === undefined) return; // no wallet yet: the risk state alone suffices
  const supportOps = await import('@app/support-ops');
  if (op === 'freeze') {
    await supportOps.freezeAccount(
      tx,
      input.source === 'support_agent'
        ? { kind: 'agent', principal: { userId: input.actor, scopes: [] } }
        : { kind: 'system', serviceId: input.actor },
      {
        accountId: walletId,
        origin: input.source === 'support_agent' ? 'agent' : 'risk',
        reasonCode: input.reasonCode,
      },
    );
    return;
  }
  const active = await supportOps.listFreezes(walletId, { activeOnly: true });
  for (const freeze of active.filter((f) => f.origin === 'risk' || f.origin === 'agent')) {
    await supportOps.releaseFreeze(
      tx,
      { userId: input.actor, scopes: [] },
      freeze.id,
      {
        reasonCode: input.reasonCode,
        ...(freeze.origin === 'risk' && approvedByAgentId !== undefined
          ? { approvedByAgentId }
          : {}),
      },
    );
  }
}

/** Idempotent: freezing an already-frozen user writes nothing and emits nothing. */
export async function freezeAccount(tx: Tx, input: FreezeInput): Promise<{ changed: boolean }> {
  const state = await lockState(tx, input.userId);
  if (state.frozen) return { changed: false };
  await accountFreezeViaSupportOps(tx, input, 'freeze');
  await tx.query(
    `UPDATE risk_subject_state
        SET frozen = true, frozen_at = now(), freeze_reason_code = $2, updated_at = now()
      WHERE user_id = $1`,
    [input.userId, input.reasonCode],
  );
  await insertAction(tx, input, 'freeze');
  await enqueueEvent(tx, {
    type: 'risk.account_frozen',
    aggregateId: input.userId,
    payload: {
      userId: input.userId,
      source: input.source,
      reasonCode: input.reasonCode,
      caseRef: input.caseRef ?? null,
      ...(input.detail ?? {}),
    },
  });
  return { changed: true };
}

/** Support-only: `source: 'async_scorer'` is rejected (§6.5). */
export async function unfreezeAccount(
  tx: Tx,
  input: FreezeInput & { source: 'support_agent'; caseRef: string },
): Promise<{ changed: boolean }> {
  if ((input.source as FreezeSource) === 'async_scorer') throw new UnfreezeNotPermittedError();
  const state = await lockState(tx, input.userId);
  if (!state.frozen) return { changed: false };
  await accountFreezeViaSupportOps(
    tx,
    input,
    'release',
    (input.detail?.approvedByAgentId as string | undefined) ?? undefined,
  );
  await tx.query(
    `UPDATE risk_subject_state
        SET frozen = false, frozen_at = NULL, freeze_reason_code = NULL, updated_at = now()
      WHERE user_id = $1`,
    [input.userId],
  );
  await insertAction(tx, input, 'unfreeze');
  await enqueueEvent(tx, {
    type: 'risk.account_unfrozen',
    aggregateId: input.userId,
    payload: {
      userId: input.userId,
      actor: input.actor,
      reasonCode: input.reasonCode,
      caseRef: input.caseRef,
    },
  });
  return { changed: true };
}

export async function requireStepUp(
  tx: Tx,
  input: { userId: string; source: FreezeSource; actor: string; reasonCode: string; score?: number; signals?: string[] },
): Promise<{ changed: boolean }> {
  const state = await lockState(tx, input.userId);
  if (state.step_up_required) return { changed: false };
  await tx.query(
    `UPDATE risk_subject_state
        SET step_up_required = true, step_up_set_at = now(),
            last_score = coalesce($2, last_score), updated_at = now()
      WHERE user_id = $1`,
    [input.userId, input.score ?? null],
  );
  await insertAction(tx, { ...input }, 'step_up_set');
  await enqueueEvent(tx, {
    type: 'risk.step_up_required',
    aggregateId: input.userId,
    payload: {
      userId: input.userId,
      reasonCode: input.reasonCode,
      score: input.score ?? null,
      signals: input.signals ?? [],
    },
  });
  return { changed: true };
}

/**
 * Called by 01's auth flow after re-authentication. NEVER passes through `assess` — the
 * flag must not block the only action that clears it (§6.6, the step-up deadlock).
 */
export async function clearStepUp(
  tx: Tx,
  input: { userId: string; actor: string; challengeId: string },
): Promise<{ changed: boolean }> {
  const state = await lockState(tx, input.userId);
  if (!state.step_up_required) return { changed: false };
  await tx.query(
    `UPDATE risk_subject_state
        SET step_up_required = false, step_up_set_at = NULL, updated_at = now()
      WHERE user_id = $1`,
    [input.userId],
  );
  await insertAction(
    tx,
    {
      userId: input.userId,
      source: 'system',
      actor: input.actor,
      reasonCode: 'reauthenticated',
      detail: { challengeId: input.challengeId },
    },
    'step_up_cleared',
  );
  await enqueueEvent(tx, {
    type: 'risk.step_up_cleared',
    aggregateId: input.userId,
    payload: { userId: input.userId, challengeId: input.challengeId },
  });
  return { changed: true };
}

export async function getSubjectState(userId: string): Promise<{
  frozen: boolean;
  frozenAt: Date | null;
  freezeReasonCode: string | null;
  stepUpRequired: boolean;
  lastScore: number | null;
}> {
  const { rows } = await query<StateRow & { step_up_set_at: Date | null }>(
    `SELECT frozen, step_up_required, frozen_at, freeze_reason_code, last_score, step_up_set_at
       FROM risk_subject_state WHERE user_id = $1`,
    [userId],
  );
  const row = rows[0];
  return {
    frozen: row?.frozen ?? false,
    frozenAt: row?.frozen_at ?? null,
    freezeReasonCode: row?.freeze_reason_code ?? null,
    stepUpRequired: row?.step_up_required ?? false,
    lastScore: row?.last_score ?? null,
  };
}

/** Run AFTER the mutating transaction commits. Best-effort: TTL + fallback bound staleness. */
export async function invalidateSubjectState(userId: string): Promise<void> {
  try {
    const r = redis();
    if (!r.isOpen) await r.connect();
    await r.del(`risk:state:${userId}`);
  } catch (err) {
    log.warn({ err }, 'risk:state invalidation failed (bounded by TTL)');
  }
}
