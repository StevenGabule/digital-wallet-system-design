/**
 * Split 16 §6.6 — chargeback and representment lines on 15's issuer report: each settles
 * against its own movement in 15's two shapes, and payout_clearing moves by the declared net.
 */
import {
  IssuingNetworkDriver,
  renderIssuerSettlementReport,
  requestChargeback,
  SimulatedCardIssuingProcessor,
} from '@app/cards';
import { newId, runWithContext } from '@app/core';
import { ensureChartOfAccounts } from '@app/ledger';
import { ensureSettlementBucket } from '@app/rails';
import { openCustomerDispute } from '@app/support-ops';
import { useTestSchema } from '@app/test-support';
import { withTransaction } from '@app/db';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliver } from '../../cards/test/helpers.ts';
import {
  balances,
  cashPostedBy,
  declaredNet,
  ingestReport,
  lineFor,
  movement,
  purchase,
  spender,
  type Movement,
  type Spender,
} from './card-helpers.ts';

vi.setConfig({ testTimeout: 90_000 });

const db = useTestSchema();
const network = new IssuingNetworkDriver();
const ctx = <T>(fn: () => Promise<T>): Promise<T> => runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

beforeAll(async () => {
  await ensureSettlementBucket();
});

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

/** Purchase, dispute and charge back `chargeCents`; optionally the merchant represents `representCents`. */
async function chargedBack(
  s: Spender,
  amountCents: number,
  chargeCents: number,
  representCents?: number,
): Promise<{ capture: Movement; chargeback: Movement; representment?: Movement }> {
  const capture = await purchase(db, s, amountCents);
  const { rows } = await db.pool.query<{ ref_id: string }>(`SELECT ref_id FROM card_transactions WHERE id = $1`, [
    capture.cardTxnId,
  ]);
  const { dispute } = await ctx(() =>
    withTransaction(
      (tx) => openCustomerDispute(tx, s.holder.principal, { refId: rows[0]?.ref_id as string, reasonCode: 'unauthorized' }),
      { isolation: 'serializable' },
    ),
  );
  const agentPrincipal = { userId: newId('agt'), scopes: ['support:dispute:write'] };
  const cb = await ctx(() =>
    requestChargeback(agentPrincipal, dispute.id, { reason: 'fraud', amountCents: chargeCents }, {
      processor: new SimulatedCardIssuingProcessor(),
    }),
  );
  const { rows: cbRows } = await db.pool.query<{ network_txn_id: string }>(
    `SELECT ct.network_txn_id FROM card_chargebacks c JOIN card_transactions ct ON ct.id = c.chargeback_card_txn_id
      WHERE c.id = $1`,
    [cb.id],
  );
  const chargeback = await movement(db, cbRows[0]?.network_txn_id as string);
  if (representCents === undefined) return { capture, chargeback };
  const signed = await network.representChargeback(s.token, {
    networkCaseId: cb.networkCaseId as string,
    disputedNetworkTxnId: capture.networkTxnId,
    amountCents: representCents,
  });
  await deliver(signed);
  return { capture, chargeback, representment: await movement(db, signed.message.networkTxnId) };
}

describe('§6.6 settlement through 15', () => {
  it('chargeback and representment lines settle against their movements; payout moves by the declared net', async () => {
    const s = await spender(db);
    const { capture, chargeback, representment } = await chargedBack(s, 5_000, 5_000, 2_000);
    expect(chargeback.kind).toBe('chargeback');
    expect(representment?.kind).toBe('representment');
    const before = await balances(db);
    // What 14 and 16 left owing the network: the purchase, less the chargeback, plus the representment.
    expect(before.settlement).toBe(2_000);

    const lines = [lineFor(capture), lineFor(chargeback), lineFor(representment as Movement)];
    const res = await ingestReport(lines);
    expect(res).toMatchObject({ outcome: 'completed', recordsParsed: 3, recordsMatched: 3, breaksOpened: 0, postingsMade: 3 });

    const after = await balances(db);
    expect(after.settlement).toBe(0);
    expect(after.payout - before.payout).toBe(declaredNet(lines));
    expect(after.suspense - before.suspense).toBe(0);
    expect(await cashPostedBy(db, res.fileId)).toBe(declaredNet(lines));
    const { rows } = await db.pool.query<{ card_txn_id: string }>(`SELECT card_txn_id FROM card_settlement_matches`);
    expect(rows.map((r) => r.card_txn_id).sort()).toEqual(
      [capture.cardTxnId, chargeback.cardTxnId, (representment as Movement).cardTxnId].sort(),
    );
  });

  it('a chargeback line naming a refund, or reported as a refund, is a break, never a settle', async () => {
    const s = await spender(db);
    const { chargeback } = await chargedBack(s, 3_000, 3_000);
    const before = await balances(db);
    const res = await ingestReport([lineFor(chargeback, { type: 'refund' })]);
    expect(res).toMatchObject({ outcome: 'completed', recordsMatched: 0, breaksOpened: 1 });
    expect((await balances(db)).settlement).toBe(before.settlement);
  });

  it("a trailer that omits the new totals (15's seven fields) is rejected whole", async () => {
    const s = await spender(db);
    const p = await purchase(db, s, 1_000);
    const nine = renderIssuerSettlementReport('2026-12-06', [lineFor(p)]).toString('utf8');
    const seven = nine.replace(/^T,([^,]+),(\d+),(\d+),0,0,0,/m, 'T,$1,$2,$3,0,');
    expect(seven).not.toBe(nine);
    const before = await balances(db);
    const res = await ingestReport([lineFor(p)], { bytes: Buffer.from(seven, 'utf8') });
    expect(res).toMatchObject({ outcome: 'failed', recordsParsed: 0, postingsMade: 0 });
    expect(await balances(db)).toEqual(before);
  });
});
