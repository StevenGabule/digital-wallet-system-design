/**
 * §9.5's chargeback half — ingestion over 05's relay shape, the empty-wallet freeze, the
 * representment-restore chain ref_A ← ref_C ← ref_D, and duplicate delivery.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { resetConfigWith, sqs } from '@app/config';
import { newId, type Money } from '@app/core';
import { withTransaction, type Tx } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import { ingestChargeback, ingestChargebackOutcome } from '../src/disputes.ts';
import { CHARGEBACK_QUEUE, consumeChargebacksOnce, ensureSupportQueues } from '../src/consumer.ts';
import { getCorrectionHistory } from '../src/audit.ts';
import { balanceOf, ledgerSum, run, wallet } from './helpers.ts';

const db = useTestSchema();

const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  run(() => withTransaction(fn, { isolation: 'serializable' }));

beforeAll(async () => {
  await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: `-${db.schema.replaceAll('_', '')}` });
  await ensureSupportQueues();
  return async () => {
    await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: '' });
  };
});

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

/** A settled card top-up: credit wallet / debit clearing, plus its header. */
async function topup(owner: Awaited<ReturnType<typeof wallet>>, cents: number) {
  const refId = newId('ref');
  const txnId = newId('txn');
  await inTx(async (tx) => {
    await postEntries(tx, {
      refId,
      legs: [
        { accountId: owner.walletId, direction: 'credit', amountCents: cents as Money },
        { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: cents as Money },
      ],
    });
    await tx.query(
      `INSERT INTO transactions (id, type, status, initiator_id, amount_cents, currency, ref_id)
       VALUES ($1, 'topup', 'completed', $2, $3, 'USD', $4)`,
      [txnId, owner.userId, cents, refId],
    );
  });
  return { refId, txnId };
}

const chargebackEvent = (
  owner: Awaited<ReturnType<typeof wallet>>,
  original: { refId: string; txnId: string },
  cents: number,
) => ({
  providerEventId: newId('evt'),
  networkCaseId: newId('evt'),
  originalRefId: original.refId,
  txnId: original.txnId,
  userId: owner.userId,
  amountCents: cents as Money,
  networkReasonCode: 'fraud',
  respondByAt: null,
  receivedAt: new Date().toISOString(),
});

describe('§6.5 chargeback ingestion', () => {
  it('a covered chargeback reverses immediately, opens no position, freezes nobody', async () => {
    const owner = await wallet(db, 0);
    const original = await topup(owner, 10_000); // wallet now 10 000
    const dispute = await inTx((tx) => ingestChargeback(tx, chargebackEvent(owner, original, 10_000)));

    expect(dispute.source).toBe('network');
    expect(dispute.respondByAt).not.toBeNull();
    expect(await balanceOf(db, owner.walletId)).toBe(0); // clawed back in full
    const { rows: positions } = await db.pool.query(`SELECT id FROM suspense_positions`);
    expect(positions).toHaveLength(0);
    const { rows: account } = await db.pool.query<{ status: string }>(
      `SELECT status FROM accounts WHERE id = $1`,
      [owner.walletId],
    );
    expect(account[0]?.status).toBe('active'); // a covered chargeback is not a fraud signal
    expect(await ledgerSum(db)).toBe(0);
  });

  it('the compound case: wallet spent onward → suspense takes the rest, the account freezes', async () => {
    const owner = await wallet(db, 0);
    const original = await topup(owner, 10_000);
    // Spent onward: 8 000 left the wallet before the chargeback landed.
    await inTx((tx) =>
      postEntries(tx, {
        refId: newId('ref'),
        legs: [
          { accountId: owner.walletId, direction: 'debit', amountCents: 8_000 as Money },
          { accountId: 'acc_payout_clearing_usd', direction: 'credit', amountCents: 8_000 as Money },
        ],
      }),
    );

    await inTx((tx) => ingestChargeback(tx, chargebackEvent(owner, original, 10_000)));
    expect(await balanceOf(db, owner.walletId)).toBe(0); // everything they had (2 000) taken
    const { rows: positions } = await db.pool.query<{ amount_cents: string }>(
      `SELECT amount_cents::text AS amount_cents FROM suspense_positions WHERE shortfall_account_id = $1`,
      [owner.walletId],
    );
    expect(Number(positions[0]?.amount_cents)).toBe(8_000);
    const { rows: account } = await db.pool.query<{ status: string }>(
      `SELECT status FROM accounts WHERE id = $1`,
      [owner.walletId],
    );
    expect(account[0]?.status).toBe('frozen'); // origin: dispute
    expect(await ledgerSum(db)).toBe(0);
  });

  it('a network resend returns the existing dispute and posts NOTHING (both layers)', async () => {
    const owner = await wallet(db, 0);
    const original = await topup(owner, 5_000);
    const event = chargebackEvent(owner, original, 5_000);
    const first = await inTx((tx) => ingestChargeback(tx, event));
    const again = await inTx((tx) => ingestChargeback(tx, event));
    expect(again.id).toBe(first.id);
    const { rows: groups } = await db.pool.query<{ ref_id: string }>(
      `SELECT DISTINCT ref_id FROM ledger_entries WHERE reverses_ref_id = $1`,
      [original.refId],
    );
    expect(groups).toHaveLength(1);
  });

  it('CONCURRENT duplicate delivery: one dispute, one reversing group (Promise.all)', async () => {
    const owner = await wallet(db, 0);
    const original = await topup(owner, 5_000);
    const event = chargebackEvent(owner, original, 5_000);
    const results = await Promise.allSettled([
      inTx((tx) => ingestChargeback(tx, event)),
      inTx((tx) => ingestChargeback(tx, event)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    const { rows: disputes } = await db.pool.query(`SELECT id FROM disputes WHERE network_case_id = $1`, [
      event.networkCaseId,
    ]);
    expect(disputes).toHaveLength(1);
    const { rows: groups } = await db.pool.query<{ ref_id: string }>(
      `SELECT DISTINCT ref_id FROM ledger_entries WHERE reverses_ref_id = $1`,
      [original.refId],
    );
    expect(groups).toHaveLength(1);
    expect(await ledgerSum(db)).toBe(0);
  });

  it('the relay consumer end to end: SQS message → dispute + reversal; redelivery is a no-op', async () => {
    const owner = await wallet(db, 0);
    const original = await topup(owner, 4_000);
    const caseId = newId('evt');
    const body = JSON.stringify({
      // The EventBridge wrapper shape 05's relay produces on the bus.
      detail: {
        eventId: newId('evt'),
        type: 'card.chargeback.opened',
        occurredAt: new Date().toISOString(),
        payload: {
          sagaId: 'sag_x',
          txnId: original.txnId,
          refId: original.refId,
          userId: owner.userId,
          amountCents: 4_000,
          reasonCode: '10.4',
          providerEventId: caseId,
          networkCaseId: caseId,
        },
      },
    });
    const { GetQueueUrlCommand } = await import('@aws-sdk/client-sqs');
    const { QueueUrl } = await sqs().send(new GetQueueUrlCommand({ QueueName: CHARGEBACK_QUEUE() }));
    await sqs().send(new SendMessageCommand({ QueueUrl: QueueUrl as string, MessageBody: body }));
    const outcome = await run(() => consumeChargebacksOnce({ waitSeconds: 1 }));
    expect(outcome.ingested).toBe(1);
    const { rows: disputes } = await db.pool.query<{ status: string }>(
      `SELECT status FROM disputes WHERE network_case_id = $1`,
      [caseId],
    );
    expect(disputes).toHaveLength(1);
    expect(await balanceOf(db, owner.walletId)).toBe(0);

    // Redelivery: the same body again → consumed, ingested as a resend, still one dispute.
    await sqs().send(new SendMessageCommand({ QueueUrl: QueueUrl as string, MessageBody: body }));
    await run(() => consumeChargebacksOnce({ waitSeconds: 1 }));
    const { rows: still } = await db.pool.query(`SELECT id FROM disputes WHERE network_case_id = $1`, [caseId]);
    expect(still).toHaveLength(1);
  });
});

describe('§6.6 representment restore — ref_A ← ref_C ← ref_D', () => {
  it('a won representment reverses the REVERSAL; the wallet returns to the cent; the chain walks', async () => {
    const owner = await wallet(db, 0);
    const original = await topup(owner, 6_000);
    const event = chargebackEvent(owner, original, 6_000);
    const dispute = await inTx((tx) => ingestChargeback(tx, event));
    expect(await balanceOf(db, owner.walletId)).toBe(0);

    // Evidence + representment (direct transitions — the HTTP layer has its own suite).
    await db.pool.query(
      `INSERT INTO dispute_evidence (id, dispute_id, submitted_by_kind, submitted_by_id, s3_key, content_type, byte_size, sha256)
       VALUES ($1, $2, 'agent', 'agt_x', 'k', 'application/pdf', 10, $3)`,
      [newId('evd'), dispute.id, '0'.repeat(64)],
    );
    await db.pool.query(
      `UPDATE disputes SET status = 'evidence_submitted', updated_at = now() WHERE id = $1`,
      [dispute.id],
    );

    const won = await inTx((tx) =>
      ingestChargebackOutcome(tx, {
        providerEventId: newId('evt'),
        networkCaseId: event.networkCaseId,
        outcome: 'reversed',
      }),
    );
    expect(won.status).toBe('closed'); // won → closed in the same transaction (no pending postings)
    expect(won.resolution).toBe('network_reversed');
    expect(await balanceOf(db, owner.walletId)).toBe(6_000); // restored to the cent
    expect(await ledgerSum(db)).toBe(0);

    // ref_A ← ref_C: the ingestion reversal; ref_C ← ref_D: the restore.
    const chainC = await getCorrectionHistory(original.refId);
    expect(chainC).toHaveLength(1);
    const chainD = await getCorrectionHistory(chainC[0]?.reversalRefId as string);
    expect(chainD).toHaveLength(1);
    expect(chainD[0]?.shape).toBe('representment_restore');
  });

  it('an upheld outcome stands: no ledger effect, lost → closed', async () => {
    const owner = await wallet(db, 0);
    const original = await topup(owner, 2_000);
    const event = chargebackEvent(owner, original, 2_000);
    const dispute = await inTx((tx) => ingestChargeback(tx, event));
    await db.pool.query(`UPDATE disputes SET status = 'evidence_submitted' WHERE id = $1`, [dispute.id]);

    const lost = await inTx((tx) =>
      ingestChargebackOutcome(tx, {
        providerEventId: newId('evt'),
        networkCaseId: event.networkCaseId,
        outcome: 'upheld',
      }),
    );
    expect(lost.status).toBe('closed');
    expect(lost.resolution).toBe('network_upheld');
    expect(await balanceOf(db, owner.walletId)).toBe(0); // the day-one loss stands
  });
});
