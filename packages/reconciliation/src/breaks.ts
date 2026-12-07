import { getConfig } from '@app/config';
import { newId, type Money } from '@app/core';
import { withTransaction, type Tx } from '@app/db';
import { postEntries } from '@app/ledger';
import { enqueueEvent } from '@app/outbox';
import { deriveReconRef } from './refs.ts';
import { claimPosting, settleExpectation, type ExpectationRow } from './settle.ts';
import {
  ApproverMustDiffer, BreakAlreadyResolved, BreakVersionConflict,
  ResolutionActionInvalidForClass,
  type BreakClassification, type BreakState, type ResolutionAction,
} from './types.ts';

/** §6.3 — which resolution actions are legal for which class. Anything else is a 422. */
const LEGAL: Record<BreakClassification, readonly ResolutionAction[]> = {
  unmatched_in_file: ['match_to_expectation', 'reclassify_to_account', 'write_off', 'route_to_returns'],
  unmatched_in_ledger: ['no_action_required', 'write_off'],
  amount_mismatch: ['reclassify_to_account', 'write_off', 'no_action_required'],
  duplicate_in_file: ['dismiss_duplicate'],
  stale_pending: ['no_action_required', 'write_off'],
};

const FEE_REVENUE = 'acc_fee_revenue_usd';
const SUSPENSE = 'acc_suspense_usd';

export interface BreakRow {
  id: string;
  classification: BreakClassification;
  rail: string;
  business_date: string;
  record_id: string | null;
  expectation_id: string | null;
  amount_cents: string;
  delta_cents: string | null;
  suspense_ref_id: string | null;
  severity: string;
  state: BreakState;
  assignee_id: string | null;
  version: number;
  pending_action: PendingAction | null;
  opened_at: Date;
  resolved_at: Date | null;
}

interface PendingAction {
  action: ResolutionAction;
  actorId: string;
  targetAccountId?: string | undefined;
  targetRefId?: string | undefined;
  amountCents?: number | undefined;
  note: string;
}

async function lockBreak(tx: Tx, breakId: string): Promise<BreakRow | undefined> {
  const { rows } = await tx.query<BreakRow>(
    `SELECT id, classification, rail, business_date::text AS business_date, record_id,
            expectation_id, amount_cents::text AS amount_cents, delta_cents::text AS delta_cents,
            suspense_ref_id, severity, state, assignee_id, version, pending_action,
            opened_at, resolved_at
       FROM recon_breaks WHERE id = $1 FOR UPDATE`,
    [breakId],
  );
  return rows[0];
}

/** The suspense position this break parked: amount from the postings guard, sign from
 * the actual suspense leg. Nothing is inferred that the ledger can state. */
async function suspensePosition(
  tx: Tx, suspenseRefId: string,
): Promise<{ amountCents: Money; suspenseSide: 'debit' | 'credit'; counterAccountId: string }> {
  const { rows } = await tx.query<{ account_id: string; direction: 'debit' | 'credit'; amount_cents: string }>(
    `SELECT account_id, direction, amount_cents::text AS amount_cents
       FROM ledger_entries WHERE ref_id = $1`,
    [suspenseRefId],
  );
  const suspenseLeg = rows.find((r) => r.account_id === SUSPENSE);
  const counterLeg = rows.find((r) => r.account_id !== SUSPENSE);
  if (suspenseLeg === undefined || counterLeg === undefined) {
    throw new BreakAlreadyResolved(suspenseRefId); // structurally impossible unless already unwound
  }
  return {
    amountCents: Number(suspenseLeg.amount_cents) as Money,
    suspenseSide: suspenseLeg.direction,
    counterAccountId: counterLeg.account_id,
  };
}

/** Rails that settle against `settlement_expectations`. The card_issuing rail matches 14's card
 * movements instead (split 15), so it has no expectation to match a break to. */
const EXPECTATION_RAILS: ReadonlySet<string> = new Set(['bank_ach', 'card_network']);

function assertLegal(b: Pick<BreakRow, 'classification' | 'rail'>, action: ResolutionAction): void {
  if (!LEGAL[b.classification].includes(action)) {
    throw new ResolutionActionInvalidForClass(action, b.classification);
  }
  if (action === 'match_to_expectation' && !EXPECTATION_RAILS.has(b.rail)) {
    throw new ResolutionActionInvalidForClass(action, `${b.rail} ${b.classification}`);
  }
}

/** Would this resolution move ≥ threshold into a user-facing wallet? (§6.7 four eyes) */
async function needsFourEyes(
  tx: Tx, b: BreakRow, action: ResolutionAction, targetAccountId: string | undefined,
): Promise<boolean> {
  if (action !== 'match_to_expectation' && action !== 'reclassify_to_account') return false;
  const amount = b.suspense_ref_id !== null
    ? (await suspensePosition(tx, b.suspense_ref_id)).amountCents
    : Number(b.amount_cents);
  if (amount < getConfig().recon.fourEyesThresholdCents) return false;
  if (action === 'match_to_expectation') return true; // an expectation always settles a wallet
  const { rows } = await tx.query<{ kind: string }>(
    `SELECT kind FROM accounts WHERE id = $1`, [targetAccountId ?? ''],
  );
  return rows[0]?.kind === 'user_wallet' || rows[0]?.kind === 'merchant_payout';
}

/** One posting path for every money-moving resolution. Insert-first discipline (§6.7). */
async function executeResolution(
  tx: Tx,
  b: BreakRow,
  p: PendingAction,
  approverId: string | null,
): Promise<{ postingRefId?: string | undefined }> {
  const before = { ...b, pending_action: undefined };
  let postingRefId: string | undefined;

  if (p.action === 'reclassify_to_account' || p.action === 'write_off') {
    if (b.suspense_ref_id !== null) {
      const pos = await suspensePosition(tx, b.suspense_ref_id);
      const target = p.action === 'write_off' ? FEE_REVENUE : (p.targetAccountId as string);
      postingRefId = deriveReconRef('resolution', `${b.id}:${p.action}`);
      if (await claimPosting(tx, {
        refId: postingRefId, kind: 'resolution', amountCents: pos.amountCents, breakId: b.id,
      })) {
        // Empty suspense of the position and hand it to the named account.
        await postEntries(tx, {
          refId: postingRefId,
          legs: [
            { accountId: SUSPENSE, direction: pos.suspenseSide === 'credit' ? 'debit' : 'credit', amountCents: pos.amountCents },
            { accountId: target, direction: pos.suspenseSide, amountCents: pos.amountCents },
          ],
        });
      }
    }
  } else if (p.action === 'match_to_expectation') {
    const { rows: exps } = await tx.query<ExpectationRow & { state: string }>(
      `SELECT id, ref_id, clearing_account_id, rail, amount_cents::text AS amount_cents, direction, state
         FROM settlement_expectations WHERE ref_id = $1 FOR UPDATE`,
      [p.targetRefId ?? ''],
    );
    const exp = exps[0];
    if (exp === undefined || exp.state !== 'open') {
      throw new ResolutionActionInvalidForClass('match_to_expectation', 'no open expectation for that ref');
    }
    // A break is explained only by an expectation on its own rail: settling another rail's
    // expectation would mark money arrived that no file of that rail ever showed. Checked here
    // too, not only at propose, because an approval executes a stored pending action.
    if (exp.rail !== b.rail) {
      throw new ResolutionActionInvalidForClass('match_to_expectation', `${b.rail} ${b.classification} (expectation on ${exp.rail})`);
    }
    // Unwind the suspense parking (back to the clearing account it came from), then
    // settle the named expectation — the operator doing by hand what P5 refused to guess.
    if (b.suspense_ref_id !== null) {
      const pos = await suspensePosition(tx, b.suspense_ref_id);
      postingRefId = deriveReconRef('resolution', `${b.id}:${p.action}`);
      if (await claimPosting(tx, {
        refId: postingRefId, kind: 'resolution', amountCents: pos.amountCents,
        breakId: b.id, expectationId: exp.id,
      })) {
        await postEntries(tx, {
          refId: postingRefId,
          legs: [
            { accountId: SUSPENSE, direction: pos.suspenseSide === 'credit' ? 'debit' : 'credit', amountCents: pos.amountCents },
            { accountId: pos.counterAccountId, direction: pos.suspenseSide, amountCents: pos.amountCents },
          ],
        });
      }
    }
    await settleExpectation(tx, exp, {
      recordIds: b.record_id !== null ? [b.record_id] : [], pass: 'manual',
    });
    if (b.record_id !== null) {
      await tx.query(
        `UPDATE recon_records SET match_state = 'matched', matched_pass = 'P5'
          WHERE id = $1 AND match_state IN ('unmatched', 'broken')`,
        [b.record_id],
      );
    }
  }
  // route_to_returns, dismiss_duplicate, no_action_required: queue bookkeeping only.

  const resolutionId = newId('rrs');
  try {
    await tx.query(
      `INSERT INTO recon_resolutions
         (id, break_id, action, actor_id, approver_id, target_account_id, target_ref_id,
          amount_cents, posting_ref_id, before_state, after_state, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        resolutionId, b.id, p.action, p.actorId, approverId,
        p.targetAccountId ?? null, p.targetRefId ?? null, p.amountCents ?? null,
        postingRefId ?? null, JSON.stringify(before),
        JSON.stringify({ ...before, state: 'resolved' }), p.note,
      ],
    );
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new BreakAlreadyResolved(b.id);
    throw e;
  }
  await tx.query(
    `UPDATE recon_breaks
        SET state = 'resolved', resolved_at = now(), version = version + 1, pending_action = NULL
      WHERE id = $1`,
    [b.id],
  );
  await enqueueEvent(tx, {
    type: 'recon.break.resolved',
    aggregateId: b.id,
    payload: {
      breakId: b.id, classification: b.classification, action: p.action,
      actorId: p.actorId, approverId, postingRefId: postingRefId ?? null,
      amountCents: Number(b.amount_cents),
    },
  });
  return { postingRefId };
}

export async function assignBreak(
  args: { breakId: string; assigneeId: string; actorId: string; expectedVersion: number },
): Promise<{ breakId: string; state: BreakState; version: number }> {
  return withTransaction(async (tx) => {
    const b = await lockBreak(tx, args.breakId);
    if (b === undefined || b.state === 'resolved' || b.state === 'auto_resolved') {
      throw new BreakAlreadyResolved(args.breakId);
    }
    if (b.version !== args.expectedVersion) throw new BreakVersionConflict(args.breakId);
    await tx.query(
      `UPDATE recon_breaks SET assignee_id = $2, state = 'assigned', version = version + 1
        WHERE id = $1`,
      [args.breakId, args.assigneeId],
    );
    return { breakId: args.breakId, state: 'assigned' as const, version: b.version + 1 };
  }, { isolation: 'serializable' });
}

export async function resolveBreak(
  args: {
    breakId: string;
    action: ResolutionAction;
    actorId: string;
    expectedVersion: number;
    targetAccountId?: string | undefined;
    targetRefId?: string | undefined;
    amountCents?: Money | undefined;
    note: string;
  },
): Promise<{ breakId: string; state: 'resolved' | 'pending_approval'; postingRefId?: string | undefined }> {
  return withTransaction(async (tx) => {
    const b = await lockBreak(tx, args.breakId);
    if (b === undefined || b.state === 'resolved' || b.state === 'auto_resolved' || b.state === 'pending_approval') {
      throw new BreakAlreadyResolved(args.breakId);
    }
    if (b.version !== args.expectedVersion) throw new BreakVersionConflict(args.breakId);
    assertLegal(b, args.action);
    if (args.action === 'match_to_expectation') {
      // Refuse another rail's expectation at proposal too, so it never waits for a second operator.
      const { rows } = await tx.query<{ rail: string }>(
        `SELECT rail FROM settlement_expectations WHERE ref_id = $1`, [args.targetRefId ?? ''],
      );
      const rail = rows[0]?.rail;
      if (rail !== undefined && rail !== b.rail) {
        throw new ResolutionActionInvalidForClass(args.action, `${b.rail} ${b.classification} (expectation on ${rail})`);
      }
    }
    const pending: PendingAction = {
      action: args.action, actorId: args.actorId, targetAccountId: args.targetAccountId,
      targetRefId: args.targetRefId, amountCents: args.amountCents, note: args.note,
    };
    if (await needsFourEyes(tx, b, args.action, args.targetAccountId)) {
      await tx.query(
        `UPDATE recon_breaks
            SET state = 'pending_approval', pending_action = $2, version = version + 1
          WHERE id = $1`,
        [b.id, JSON.stringify(pending)],
      );
      return { breakId: b.id, state: 'pending_approval' as const };
    }
    const { postingRefId } = await executeResolution(tx, b, pending, null);
    return { breakId: b.id, state: 'resolved' as const, postingRefId };
  }, { isolation: 'serializable' });
}

export async function approveResolution(
  args: { breakId: string; approverId: string; expectedVersion: number; note: string },
): Promise<{ breakId: string; state: 'resolved'; postingRefId?: string | undefined }> {
  return withTransaction(async (tx) => {
    const b = await lockBreak(tx, args.breakId);
    if (b === undefined || b.state !== 'pending_approval' || b.pending_action === null) {
      throw new BreakAlreadyResolved(args.breakId);
    }
    if (b.version !== args.expectedVersion) throw new BreakVersionConflict(args.breakId);
    if (b.pending_action.actorId === args.approverId) throw new ApproverMustDiffer();
    const { postingRefId } = await executeResolution(tx, b, b.pending_action, args.approverId);
    return { breakId: b.id, state: 'resolved' as const, postingRefId };
  }, { isolation: 'serializable' });
}

export interface BreakSummary {
  breakId: string;
  classification: BreakClassification;
  rail: string;
  businessDate: string;
  amountCents: number;
  deltaCents: number | null;
  severity: string;
  state: BreakState;
  assigneeId: string | null;
  version: number;
  ageDays: number;
  suspenseRefId: string | null;
}

const summarize = (r: BreakRow & { age_days: string }): BreakSummary => ({
  breakId: r.id, classification: r.classification, rail: r.rail, businessDate: r.business_date,
  amountCents: Number(r.amount_cents),
  deltaCents: r.delta_cents === null ? null : Number(r.delta_cents),
  severity: r.severity, state: r.state, assigneeId: r.assignee_id, version: r.version,
  ageDays: Number(r.age_days), suspenseRefId: r.suspense_ref_id,
});

/** §6.7 — oldest high-severity first; aging from business_date, always. */
export async function listBreaks(q: {
  state?: BreakState[] | undefined;
  classification?: BreakClassification[] | undefined;
  rail?: string | undefined;
  assigneeId?: string | undefined;
  minAgeDays?: number | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}): Promise<{ items: BreakSummary[]; nextCursor?: string | undefined }> {
  const limit = Math.min(q.limit ?? 50, 200);
  const offset = q.cursor !== undefined ? Number(q.cursor) : 0;
  const { rows } = await withTransaction((tx) =>
    tx.query<BreakRow & { age_days: string }>(
      `SELECT id, classification, rail, business_date::text AS business_date, record_id,
              expectation_id, amount_cents::text AS amount_cents, delta_cents::text AS delta_cents,
              suspense_ref_id, severity, state, assignee_id, version, pending_action,
              opened_at, resolved_at,
              GREATEST(EXTRACT(DAY FROM now() - business_date::timestamptz), 0)::text AS age_days
         FROM recon_breaks
        WHERE ($1::text[] IS NULL OR state = ANY($1))
          AND ($2::text[] IS NULL OR classification = ANY($2))
          AND ($3::text IS NULL OR rail = $3)
          AND ($4::text IS NULL OR assignee_id = $4)
          AND ($5::int IS NULL OR business_date <= (now() - make_interval(days => $5::int))::date)
        ORDER BY CASE severity WHEN 'high' THEN 0 ELSE 1 END, recon_breaks.business_date ASC, id
        LIMIT $6 OFFSET $7`,
      [
        q.state ?? null, q.classification ?? null, q.rail ?? null, q.assigneeId ?? null,
        q.minAgeDays ?? null, limit + 1, offset,
      ],
    ));
  const items = rows.slice(0, limit).map(summarize);
  return {
    items,
    nextCursor: rows.length > limit ? String(offset + limit) : undefined,
  };
}

/** Break detail: both sides plus P5-style candidates (reason 'ambiguous' when >1). */
export async function getBreak(breakId: string): Promise<
  | (BreakSummary & {
      record: Record<string, unknown> | null;
      expectation: Record<string, unknown> | null;
      candidates: Array<{ expectationId: string; refId: string; amountCents: number; reason: string }>;
    })
  | undefined
> {
  return withTransaction(async (tx) => {
    const { rows } = await tx.query<BreakRow & { age_days: string }>(
      `SELECT id, classification, rail, business_date::text AS business_date, record_id,
              expectation_id, amount_cents::text AS amount_cents, delta_cents::text AS delta_cents,
              suspense_ref_id, severity, state, assignee_id, version, pending_action,
              opened_at, resolved_at,
              GREATEST(EXTRACT(DAY FROM now() - business_date::timestamptz), 0)::text AS age_days
         FROM recon_breaks WHERE id = $1`,
      [breakId],
    );
    const b = rows[0];
    if (b === undefined) return undefined;
    const [record, expectation] = await Promise.all([
      b.record_id === null
        ? null
        : tx.query<Record<string, unknown>>(`SELECT * FROM recon_records WHERE id = $1`, [b.record_id])
          .then((r) => r.rows[0] ?? null),
      b.expectation_id === null
        ? null
        : tx.query<Record<string, unknown>>(`SELECT * FROM settlement_expectations WHERE id = $1`, [b.expectation_id])
          .then((r) => r.rows[0] ?? null),
    ]);
    let candidates: Array<{ expectationId: string; refId: string; amountCents: number; reason: string }> = [];
    if (b.record_id !== null) {
      const { rows: cands } = await tx.query<{ id: string; ref_id: string; amount_cents: string }>(
        `SELECT e.id, e.ref_id, e.amount_cents::text AS amount_cents
           FROM settlement_expectations e, recon_records r
          WHERE r.id = $1 AND e.state = 'open' AND e.rail = r.rail
            AND e.direction = r.direction AND e.amount_cents = r.gross_amount_cents
          ORDER BY e.initiated_at`,
        [b.record_id],
      );
      candidates = cands.map((c) => ({
        expectationId: c.id, refId: c.ref_id, amountCents: Number(c.amount_cents),
        reason: cands.length > 1 ? 'ambiguous' : 'unambiguous',
      }));
    }
    return { ...summarize(b), record, expectation, candidates };
  });
}
