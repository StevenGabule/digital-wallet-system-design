/** §9.2 immutability, §9.4 suspense, §9.6 freeze, §9.7 audit core, §9.3 remainder. */
import { beforeEach, describe, expect, it } from 'vitest';
import { newId, type Money } from '@app/core';
import { withTransaction, type Tx } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { ensureChartOfAccounts, executeP2PTransferInTx, postEntries } from '@app/ledger';
import { approveReversal, requestReversal } from '../src/reversals.ts';
import { assertNotFrozen, freezeAccount, listFreezes, releaseFreeze } from '../src/freeze.ts';
import { appRoleCanReadAudit, getBalanceAsOf, getCorrectionHistory, verifyAuditChain } from '../src/audit.ts';
import { agent, balanceOf, codeOf, ledgerSum, originalPayment, run, wallet } from './helpers.ts';

const db = useTestSchema();

const inTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  run(() => withTransaction(fn, { isolation: 'serializable' }));

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

describe('§9.2 a reversal never mutates the original entries', () => {
  it('row-hash before and after a full reversal: byte-identical, same count; sums to zero; header flips', async () => {
    const payer = await wallet(db, 100_000);
    const merchant = await wallet(db, 0, 'merchant_payout');
    const { refId, txnId } = await originalPayment(db, payer, merchant, 10_000, 300);

    const snapshot = () =>
      db.pool.query<{ h: string }>(
        `SELECT md5(CAST((e.*) AS text)) AS h FROM ledger_entries e WHERE ref_id = $1 ORDER BY id`,
        [refId],
      );
    const before = await snapshot();

    const request = await inTx((tx) =>
      requestReversal(tx, agent(), { shape: 'full_reversal', originalRefId: refId, reasonCode: 'x' }),
    );
    expect(request.status).toBe('executed'); // $100, fully covered: no approval needed

    const after = await snapshot();
    expect(after.rows).toEqual(before.rows); // byte-identical, same count, same order

    // UPDATE and DELETE are rejected by 02's immutability rule.
    await expect(
      db.pool.query(`UPDATE ledger_entries SET amount_cents = 1 WHERE ref_id = $1`, [refId]),
    ).rejects.toThrow();
    await expect(db.pool.query(`DELETE FROM ledger_entries WHERE ref_id = $1`, [refId])).rejects.toThrow();

    // Σ(original ∪ reversal) = 0 and the header reads 'reversed'.
    const { rows: sums } = await db.pool.query<{ s: string }>(
      `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0)::text AS s
         FROM ledger_entries WHERE ref_id = $1 OR reverses_ref_id = $1`,
      [refId],
    );
    expect(Number(sums[0]?.s)).toBe(0);
    const { rows: header } = await db.pool.query<{ status: string }>(
      `SELECT status FROM transactions WHERE id = $1`,
      [txnId],
    );
    expect(header[0]?.status).toBe('reversed');
  });

  it('a partial flips the header to partially_reversed and reverses_ref_id rides every leg', async () => {
    const payer = await wallet(db, 100_000);
    const merchant = await wallet(db, 0, 'merchant_payout');
    const { refId, txnId } = await originalPayment(db, payer, merchant, 10_000, 300);
    const request = await inTx((tx) =>
      requestReversal(tx, agent(), {
        shape: 'partial_reversal', originalRefId: refId, amountCents: 3_333 as Money, reasonCode: 'x',
      }),
    );
    expect(request.status).toBe('executed');
    const { rows: header } = await db.pool.query<{ status: string }>(
      `SELECT status FROM transactions WHERE id = $1`,
      [txnId],
    );
    expect(header[0]?.status).toBe('partially_reversed');
    const { rows: legs } = await db.pool.query<{ reverses_ref_id: string | null }>(
      `SELECT reverses_ref_id FROM ledger_entries WHERE ref_id = $1`,
      [request.executedRefId],
    );
    expect(legs.length).toBeGreaterThanOrEqual(2);
    expect(legs.every((l) => l.reverses_ref_id === refId)).toBe(true);
  });
});

describe('§9.4 suspense end to end', () => {
  it('the hard case: swept merchant → 2000/7700 split, position opened, write-off closes it four-eyed', async () => {
    const payer = await wallet(db, 100_000);
    const merchant = await wallet(db, 0, 'merchant_payout');
    const { refId } = await originalPayment(db, payer, merchant, 10_000, 300);
    // 07 swept: drain the merchant to 2000.
    await inTx((tx) =>
      postEntries(tx, {
        refId: newId('ref'),
        legs: [
          { accountId: merchant.walletId, direction: 'debit', amountCents: 7_700 as Money },
          { accountId: 'acc_payout_clearing_usd', direction: 'credit', amountCents: 7_700 as Money },
        ],
      }),
    );

    const request = await inTx((tx) =>
      requestReversal(tx, agent(), { shape: 'full_reversal', originalRefId: refId, reasonCode: 'dispute_upheld' }),
    );
    expect(request.requiresApproval).toBe(true); // opens a position
    const executed = await inTx((tx) => approveReversal(tx, agent(), request.id));
    expect(executed.status).toBe('executed');

    expect(await balanceOf(db, payer.walletId)).toBe(100_000); // whole again, in full
    expect(await balanceOf(db, merchant.walletId)).toBe(0); // never negative
    const { rows: positions } = await db.pool.query<{ id: string; amount_cents: string; status: string }>(
      `SELECT id, amount_cents::text AS amount_cents, status FROM suspense_positions
        WHERE original_ref_id = $1`,
      [refId],
    );
    expect(positions[0]).toMatchObject({ status: 'open' });
    expect(Number(positions[0]?.amount_cents)).toBe(7_700);
    expect(await ledgerSum(db)).toBe(0);

    // The write-off: always four-eyes, closes the position, suspense nets to zero.
    const writeOff = await inTx((tx) =>
      requestReversal(tx, agent(), {
        shape: 'suspense_write_off', suspensePositionId: positions[0]?.id as string, reasonCode: 'loss_recognised',
      }),
    );
    expect(writeOff.requiresApproval).toBe(true);
    await inTx((tx) => approveReversal(tx, agent(), writeOff.id));
    const { rows: closed } = await db.pool.query<{ status: string }>(
      `SELECT status FROM suspense_positions WHERE id = $1`,
      [positions[0]?.id],
    );
    expect(closed[0]?.status).toBe('written_off');
    expect(await balanceOf(db, 'acc_suspense_usd')).toBe(0); // netted
    expect(await ledgerSum(db)).toBe(0);
  });
});

describe('§9.6 the freeze', () => {
  it('frozen blocks a plain debit at both layers; credits and reversals pass; freezes stack', async () => {
    const alice = await wallet(db, 50_000);
    const bob = await wallet(db, 50_000);
    const { refId } = await originalPayment(db, alice, await wallet(db, 0, 'merchant_payout'), 5_000, 0);

    const frz1 = await inTx((tx) =>
      freezeAccount(tx, { kind: 'system', serviceId: 'risk-scorer' }, {
        accountId: alice.walletId, origin: 'risk', reasonCode: 'velocity',
      }),
    );
    const frz2 = await inTx((tx) =>
      freezeAccount(tx, { kind: 'agent', principal: agent() }, {
        accountId: alice.walletId, origin: 'legal', reasonCode: 'subpoena',
      }),
    );

    // Outbound transfer (a plain debit): blocked with the friendly code.
    await expect(
      inTx((tx) =>
        executeP2PTransferInTx(tx, {
          initiatorId: alice.userId, fromUserId: alice.userId, toUserId: bob.userId,
          amountCents: 100 as Money, currency: 'USD',
        }),
      ),
    ).rejects.toMatchObject({ code: 'account_frozen' });

    // Inbound credit: posts.
    await inTx((tx) =>
      executeP2PTransferInTx(tx, {
        initiatorId: bob.userId, fromUserId: bob.userId, toUserId: alice.userId,
        amountCents: 700 as Money, currency: 'USD',
      }),
    );
    expect(await balanceOf(db, alice.walletId)).toBe(45_700); // 50000 − 5000 payment + 700 in

    // A reversal against the frozen account: the reverses_ref_id bypass, end to end.
    const reversal = await inTx((tx) =>
      requestReversal(tx, agent(), { shape: 'full_reversal', originalRefId: refId, reasonCode: 'x' }),
    );
    expect(reversal.status).toBe('executed'); // $50, no approval; the CREDIT lands on frozen alice
    expect(await balanceOf(db, alice.walletId)).toBe(50_700);

    // The trigger blocks even a direct balanced posting that skips every edge check.
    await expect(
      inTx((tx) =>
        postEntries(tx, {
          refId: newId('ref'),
          legs: [
            { accountId: alice.walletId, direction: 'debit', amountCents: 1 as Money },
            { accountId: 'acc_suspense_usd', direction: 'credit', amountCents: 1 as Money },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: 'account_frozen' });
    await expect(inTx((tx) => assertNotFrozen(tx, alice.walletId))).rejects.toMatchObject({
      code: 'account_frozen',
    });

    // Stacking: releasing one leaves frozen; releasing both restores active.
    const releaser = agent();
    await inTx((tx) =>
      releaseFreeze(tx, releaser, frz1.id, { reasonCode: 'cleared', approvedByAgentId: agent().userId }),
    );
    const { rows: mid } = await db.pool.query<{ status: string }>(
      `SELECT status FROM accounts WHERE id = $1`,
      [alice.walletId],
    );
    expect(mid[0]?.status).toBe('frozen'); // the legal freeze remains
    await inTx((tx) => releaseFreeze(tx, releaser, frz2.id, { reasonCode: 'cleared' }));
    const { rows: end } = await db.pool.query<{ status: string }>(
      `SELECT status FROM accounts WHERE id = $1`,
      [alice.walletId],
    );
    expect(end[0]?.status).toBe('active');
    expect(await listFreezes(alice.walletId, { activeOnly: true })).toHaveLength(0);
  });

  it('risk-origin release needs a second, different agent — service and constraint layers', async () => {
    const alice = await wallet(db, 1_000);
    const frz = await inTx((tx) =>
      freezeAccount(tx, { kind: 'system', serviceId: 'risk-scorer' }, {
        accountId: alice.walletId, origin: 'risk', reasonCode: 'velocity',
      }),
    );
    const releaser = agent();
    await expect(
      inTx((tx) => releaseFreeze(tx, releaser, frz.id, { reasonCode: 'oops' })),
    ).rejects.toMatchObject({ code: 'risk_freeze_requires_second_agent' });
    await expect(
      inTx((tx) => releaseFreeze(tx, releaser, frz.id, { reasonCode: 'oops', approvedByAgentId: releaser.userId })),
    ).rejects.toMatchObject({ code: 'self_approval_forbidden' });
    await expect(
      db.pool.query(
        `UPDATE account_freezes SET released_at = now(), released_by_agent_id = 'agt_x', released_approved_by_agent_id = 'agt_x' WHERE id = $1`,
        [frz.id],
      ),
    ).rejects.toMatchObject({ constraint: 'frz_risk_release_four_eyes' });
  });

  it('CONCURRENT freeze and outbound transfer: the transfer is all-or-nothing', async () => {
    const alice = await wallet(db, 10_000);
    const bob = await wallet(db, 0);
    const results = await Promise.allSettled([
      inTx((tx) =>
        executeP2PTransferInTx(tx, {
          initiatorId: alice.userId, fromUserId: alice.userId, toUserId: bob.userId,
          amountCents: 4_000 as Money, currency: 'USD',
        }),
      ),
      inTx((tx) =>
        freezeAccount(tx, { kind: 'system', serviceId: 'risk-scorer' }, {
          accountId: alice.walletId, origin: 'risk', reasonCode: 'velocity',
        }),
      ),
    ]);
    void results.map(codeOf);
    const balance = await balanceOf(db, alice.walletId);
    expect([10_000, 6_000]).toContain(balance); // exactly two legal outcomes
    expect(await ledgerSum(db)).toBe(0);
  });
});

describe('§9.7 the audit store, core properties', () => {
  it('mutating actions write audit records; app role cannot read; mutation is rejected; chain verifies', async () => {
    const alice = await wallet(db, 5_000);
    const actor = agent();
    const frz = await inTx((tx) =>
      freezeAccount(tx, { kind: 'agent', principal: actor }, {
        accountId: alice.walletId, origin: 'agent', reasonCode: 'review',
      }),
    );
    await inTx((tx) => releaseFreeze(tx, actor, frz.id, { reasonCode: 'done' }));

    // Two actions by one agent: contiguous chain that verifies.
    const chain = await verifyAuditChain(actor.userId);
    expect(chain).toMatchObject({ ok: true, brokenAtSeq: null });
    expect(chain.checked).toBeGreaterThanOrEqual(2);

    // The application role holds INSERT and nothing else.
    expect(await appRoleCanReadAudit()).toBe(false);

    // Append-only, enforced by triggers that raise — never rules that lie.
    await expect(db.pool.query(`UPDATE audit.support_actions SET action = 'x' WHERE chain_key = $1`, [actor.userId]))
      .rejects.toMatchObject({ code: '55006' });
    await expect(db.pool.query(`DELETE FROM audit.support_actions WHERE chain_key = $1`, [actor.userId]))
      .rejects.toMatchObject({ code: '55006' });
    await expect(db.pool.query(`TRUNCATE audit.support_actions`)).rejects.toMatchObject({ code: '55006' });

    // Caller-supplied chain fields are overwritten by the SECURITY DEFINER trigger.
    const { rows } = await db.pool.query<{ chain_seq: string; prev_hash: string }>(
      `SELECT chain_seq::text AS chain_seq, prev_hash FROM audit.support_actions
        WHERE chain_key = $1 ORDER BY chain_seq LIMIT 1`,
      [actor.userId],
    );
    expect(rows[0]?.chain_seq).toBe('1'); // we always INSERT 0 and '' — the trigger assigned these
    expect(rows[0]?.prev_hash).toBe('0'.repeat(64));

    // A tampered record breaks the chain at the right seq (owner disables the guard first).
    await db.pool.query(`ALTER TABLE audit.support_actions DISABLE TRIGGER support_actions_no_update`);
    try {
      await db.pool.query(
        `UPDATE audit.support_actions SET reason_code = 'tampered' WHERE chain_key = $1 AND chain_seq = 1`,
        [actor.userId],
      );
    } finally {
      await db.pool.query(`ALTER TABLE audit.support_actions ENABLE TRIGGER support_actions_no_update`);
    }
    const broken = await verifyAuditChain(actor.userId);
    expect(broken.ok).toBe(false);
    expect(broken.brokenAtSeq).toBe(1n);

    // No foreign keys OUT of the audit schema — the record outlives what it describes.
    // (13 §3.3's coverage tables carry spec'd audit→audit FKs; those stay inside the
    // schema and do not tie an audit record's lifetime to the data it audits.)
    const { rows: fks } = await db.pool.query(
      `SELECT 1
         FROM pg_constraint c
         JOIN pg_class rel ON rel.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = rel.relnamespace
         JOIN pg_class fref ON fref.oid = c.confrelid
         JOIN pg_namespace fn ON fn.oid = fref.relnamespace
        WHERE c.contype = 'f' AND n.nspname = 'audit' AND fn.nspname <> 'audit'`,
    );
    expect(fks).toHaveLength(0);
  });
});

describe('§9.8 the as-of query', () => {
  it('a balance as of a date before the reversal ignores it; as-of-now equals the cache', async () => {
    const payer = await wallet(db, 100_000);
    const merchant = await wallet(db, 0, 'merchant_payout');
    const { refId } = await originalPayment(db, payer, merchant, 10_000, 0);
    // The DB's clock, not the host's — the Docker VM runs ahead (05's lesson).
    const { rows: nowRows } = await db.pool.query<{ now: Date }>(`SELECT now() AS now`);
    const between = nowRows[0]?.now as Date;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const request = await inTx((tx) =>
      requestReversal(tx, agent(), { shape: 'full_reversal', originalRefId: refId, reasonCode: 'x' }),
    );
    expect(request.status).toBe('executed');

    const asOfBetween = await getBalanceAsOf(payer.walletId, between);
    expect(asOfBetween.balanceCents).toBe(90_000); // the reversal had not been learned yet
    const { rows: now2 } = await db.pool.query<{ now: Date }>(`SELECT now() AS now`);
    const asOfNow = await getBalanceAsOf(payer.walletId, now2[0]?.now as Date);
    expect(asOfNow.balanceCents).toBe(await balanceOf(db, payer.walletId));
    await expect(
      getBalanceAsOf(payer.walletId, new Date((now2[0]?.now as Date).getTime() + 60_000)),
    ).rejects.toMatchObject({ code: 'as_of_in_future' });

    const history = await getCorrectionHistory(refId);
    expect(history).toHaveLength(1);
    expect(history[0]?.reversalRefId).toBe(request.executedRefId);
    expect(history[0]?.shape).toBe('full_reversal');
  });
});
