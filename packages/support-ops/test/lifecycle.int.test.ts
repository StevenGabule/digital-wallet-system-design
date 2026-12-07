/** §9.5 — the transition table and its complement, deadlines, representment guards. */
import { beforeEach, describe, expect, it } from 'vitest';
import { newId, type Money } from '@app/core';
import { withTransaction, type Tx } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import {
  ingestChargeback,
  openCustomerDispute,
  submitRepresentment,
  sweepDisputeDeadlines,
  transitionDispute,
} from '../src/disputes.ts';
import { requestReversal } from '../src/reversals.ts';
import { TRANSITIONS, transitionAllowed } from '../src/transitions.ts';
import type { DisputeStatus } from '../src/transitions.ts';
import { agent, run, wallet } from './helpers.ts';

const db = useTestSchema();

const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  run(() => withTransaction(fn, { isolation: 'serializable' }));

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

async function customerDispute(funded = 10_000) {
  const owner = await wallet(db, funded);
  const refId = newId('ref');
  const txnId = newId('txn');
  await inTx(async (tx) => {
    await postEntries(tx, {
      refId,
      legs: [
        { accountId: owner.walletId, direction: 'debit', amountCents: 2_000 as Money },
        { accountId: 'acc_payout_clearing_usd', direction: 'credit', amountCents: 2_000 as Money },
      ],
    });
    await tx.query(
      `INSERT INTO transactions (id, type, status, initiator_id, amount_cents, currency, ref_id)
       VALUES ($1, 'merchant_payment', 'completed', $2, 2000, 'USD', $3)`,
      [txnId, owner.userId, refId],
    );
  });
  const { dispute } = await inTx((tx) =>
    openCustomerDispute(tx, { userId: owner.userId, scopes: [] }, { refId, reasonCode: 'unauthorized' }),
  );
  return { owner, refId, dispute };
}

async function networkDispute(respondInMs = 86_400_000) {
  const owner = await wallet(db, 0);
  const refId = newId('ref');
  const txnId = newId('txn');
  await inTx(async (tx) => {
    await postEntries(tx, {
      refId,
      legs: [
        { accountId: owner.walletId, direction: 'credit', amountCents: 3_000 as Money },
        { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: 3_000 as Money },
      ],
    });
    await tx.query(
      `INSERT INTO transactions (id, type, status, initiator_id, amount_cents, currency, ref_id)
       VALUES ($1, 'topup', 'completed', $2, 3000, 'USD', $3)`,
      [txnId, owner.userId, refId],
    );
  });
  const dispute = await inTx((tx) =>
    ingestChargeback(tx, {
      providerEventId: newId('evt'),
      networkCaseId: newId('evt'),
      originalRefId: refId,
      txnId,
      userId: owner.userId,
      amountCents: 3_000 as Money,
      networkReasonCode: '10.4',
      respondByAt: new Date(Date.now() + respondInMs).toISOString(),
      receivedAt: new Date().toISOString(),
    }),
  );
  return { owner, refId, dispute };
}

describe('§6.6 the transition table and its complement', () => {
  it('every LEGAL customer-side pair moves; every ILLEGAL pair is rejected with no transition row', async () => {
    const statuses: DisputeStatus[] = ['open', 'under_review', 'evidence_submitted', 'won', 'lost', 'closed'];
    // Table-driven over the complement for a customer dispute with an agent actor.
    for (const from of statuses) {
      for (const to of statuses) {
        if (from === to) continue;
        const allowed = transitionAllowed(from, to, 'agent', 'customer');
        const { dispute } = await customerDispute();
        // Force the starting state (resolution/closed shapes satisfied for terminals).
        await db.pool.query(
          `UPDATE disputes SET status = $2::dispute_status,
                  resolution = CASE WHEN $2::text IN ('won','lost','closed') THEN 'denied'::dispute_resolution ELSE NULL END,
                  closed_at  = CASE WHEN $2::text = 'closed' THEN now() ELSE NULL END
            WHERE id = $1`,
          [dispute.id, from],
        );
        const attempt = inTx((tx) =>
          transitionDispute(tx, { kind: 'agent', principal: agent() }, dispute.id, to, { reasonCode: 'test' }),
        );
        if (allowed && to === 'lost') {
          // uphold demands a reversal request exists — the guard beyond the table.
          await expect(attempt).rejects.toMatchObject({ code: 'evidence_required' });
        } else if (allowed) {
          await expect(attempt, `${from}→${to}`).resolves.toBeDefined();
        } else {
          await expect(attempt, `${from}→${to}`).rejects.toMatchObject({ code: 'illegal_transition' });
          const { rows } = await db.pool.query(
            `SELECT 1 FROM dispute_transitions WHERE dispute_id = $1 AND to_status = $2`,
            [dispute.id, to],
          );
          expect(rows, `${from}→${to} wrote a row`).toHaveLength(0);
        }
      }
    }
  });

  it('uphold with a reversal request posts and closes in the executing transaction', async () => {
    const { refId, dispute } = await customerDispute();
    await inTx(async (tx) => {
      await transitionDispute(tx, { kind: 'agent', principal: agent() }, dispute.id, 'under_review', {
        reasonCode: 'review',
      });
    });
    const request = await inTx((tx) =>
      requestReversal(tx, agent(), {
        shape: 'full_reversal', originalRefId: refId, disputeId: dispute.id, reasonCode: 'dispute_upheld',
      }),
    );
    expect(request.status).toBe('executed'); // $20, covered
    const lost = await inTx((tx) =>
      transitionDispute(tx, { kind: 'agent', principal: agent() }, dispute.id, 'lost', {
        reasonCode: 'upheld',
      }),
    );
    expect(lost.status).toBe('closed'); // no pending reversal → closed in the same tx
  });

  it('won/lost does NOT close while a reversal request is pending approval', async () => {
    const { refId, dispute } = await customerDispute(200_000);
    // A high-value pending request blocks the close.
    await inTx(async (tx) => {
      await postEntries(tx, {
        refId: newId('ref'),
        legs: [
          { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: 60_000 as Money },
          { accountId: (await tx.query<{ subject_account_id: string }>(`SELECT subject_account_id FROM disputes WHERE id = $1`, [dispute.id])).rows[0]?.subject_account_id as string, direction: 'credit', amountCents: 60_000 as Money },
        ],
      });
    });
    await db.pool.query(`UPDATE disputes SET amount_cents = 60000 WHERE id = $1`, [dispute.id]);
    await db.pool.query(`UPDATE transactions SET amount_cents = 60000 WHERE ref_id = $1`, [refId]);
    await inTx((tx) =>
      transitionDispute(tx, { kind: 'agent', principal: agent() }, dispute.id, 'under_review', { reasonCode: 'r' }),
    );
    const pending = await inTx((tx) =>
      requestReversal(tx, agent(), {
        shape: 'full_reversal', originalRefId: refId, disputeId: dispute.id, reasonCode: 'dispute_upheld',
      }),
    );
    expect(pending.status).toBe('pending_approval');
    const lost = await inTx((tx) =>
      transitionDispute(tx, { kind: 'agent', principal: agent() }, dispute.id, 'lost', { reasonCode: 'upheld' }),
    );
    expect(lost.status).toBe('lost'); // NOT closed — a posting is still owed

    const { approveReversal } = await import('../src/reversals.ts');
    await inTx((tx) => approveReversal(tx, agent(), pending.id));
    const { closeIfSettled } = await import('../src/disputes.ts');
    await inTx((tx) => closeIfSettled(tx, dispute.id));
    const { rows } = await db.pool.query<{ status: string }>(`SELECT status FROM disputes WHERE id = $1`, [dispute.id]);
    expect(rows[0]?.status).toBe('closed');
  });
});

describe('§6.6 deadlines and representment guards', () => {
  it('the sweeper expires a network dispute to lost and is idempotent — three runs, one transition', async () => {
    const { dispute } = await networkDispute(-1_000); // already past
    for (let i = 0; i < 3; i += 1) await run(() => sweepDisputeDeadlines());
    const { rows } = await db.pool.query<{ status: string; resolution: string }>(
      `SELECT status, resolution FROM disputes WHERE id = $1`,
      [dispute.id],
    );
    expect(rows[0]).toMatchObject({ status: 'closed', resolution: 'response_window_expired' });
    const { rows: transitions } = await db.pool.query(
      `SELECT 1 FROM dispute_transitions WHERE dispute_id = $1 AND to_status = 'lost'`,
      [dispute.id],
    );
    expect(transitions).toHaveLength(1);
  });

  it('the sweeper warns inside the 72 h window with dispute.deadline_approaching — once across ticks', async () => {
    const { dispute } = await networkDispute(24 * 3_600_000); // 24 h out
    const result = await run(() => sweepDisputeDeadlines());
    expect(result.warned).toBeGreaterThanOrEqual(1);
    // Split 16 (review Q3): the deadline_warned_at marker makes the warning fire once.
    for (let i = 0; i < 2; i += 1) await run(() => sweepDisputeDeadlines());
    const { rows } = await db.pool.query(
      `SELECT 1 FROM outbox_events WHERE type = 'dispute.deadline_approaching' AND aggregate_id = $1`,
      [dispute.id],
    );
    expect(rows).toHaveLength(1);
  });

  it('representment: no evidence → 409; past the window → 409; with evidence → evidence_submitted', async () => {
    const { dispute } = await networkDispute();
    await inTx((tx) =>
      transitionDispute(tx, { kind: 'agent', principal: agent() }, dispute.id, 'under_review', { reasonCode: 'r' }),
    );
    await expect(
      inTx((tx) => submitRepresentment(tx, agent(), dispute.id)),
    ).rejects.toMatchObject({ code: 'no_evidence_attached' });

    await db.pool.query(
      `INSERT INTO dispute_evidence (id, dispute_id, submitted_by_kind, submitted_by_id, s3_key, content_type, byte_size, sha256)
       VALUES ($1, $2, 'agent', 'agt_x', 'k', 'application/pdf', 10, $3)`,
      [newId('evd'), dispute.id, '0'.repeat(64)],
    );
    const submitted = await inTx((tx) => submitRepresentment(tx, agent(), dispute.id));
    expect(submitted.status).toBe('evidence_submitted');

    const late = await networkDispute(-1_000);
    await db.pool.query(`UPDATE disputes SET status = 'under_review' WHERE id = $1`, [late.dispute.id]);
    await db.pool.query(
      `INSERT INTO dispute_evidence (id, dispute_id, submitted_by_kind, submitted_by_id, s3_key, content_type, byte_size, sha256)
       VALUES ($1, $2, 'agent', 'agt_x', 'k', 'application/pdf', 10, $3)`,
      [newId('evd'), late.dispute.id, '0'.repeat(64)],
    );
    await expect(
      inTx((tx) => submitRepresentment(tx, agent(), late.dispute.id)),
    ).rejects.toMatchObject({ code: 'response_window_expired' });
  });

  it('duplicate customer dispute returns the existing one; the filing window rejects stale claims', async () => {
    const { owner, refId, dispute } = await customerDispute();
    const { dispute: again, created } = await inTx((tx) =>
      openCustomerDispute(tx, { userId: owner.userId, scopes: [] }, { refId, reasonCode: 'unauthorized' }),
    );
    expect(created).toBe(false);
    expect(again.id).toBe(dispute.id);

    // Age the transaction past the window.
    const { rows } = await db.pool.query<{ ref_id: string }>(
      `UPDATE transactions SET created_at = now() - interval '90 days' WHERE ref_id = $1 RETURNING ref_id`,
      [refId],
    );
    expect(rows).toHaveLength(1);
    const other = await wallet(db, 0);
    void other;
    await db.pool.query(`UPDATE disputes SET status = 'closed', resolution = 'withdrawn', closed_at = now() WHERE id = $1`, [dispute.id]);
    await expect(
      inTx((tx) => openCustomerDispute(tx, { userId: owner.userId, scopes: [] }, { refId, reasonCode: 'unauthorized' })),
    ).rejects.toMatchObject({ code: 'dispute_window_expired' });
  });
});

describe('the table itself', () => {
  it('the TRANSITIONS data matches §6.6 row-for-row (pin)', () => {
    // 10's twelve §6.6 rows, plus split 16 §6.2's five for the cardholder source.
    expect(TRANSITIONS).toHaveLength(17);
    expect(TRANSITIONS.filter((t) => t.source === 'cardholder')).toHaveLength(5);
    expect(transitionAllowed('open', 'closed', 'user', 'customer')).toBe(true); // withdraw
    expect(transitionAllowed('open', 'closed', 'user', 'network')).toBe(false);
    expect(transitionAllowed('won', 'open', 'agent', 'customer')).toBe(false); // terminals have no exits
  });
});
