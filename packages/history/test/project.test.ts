/** §9.2 — projection, pure, no DB. */
import { describe, expect, it } from 'vitest';
import { monthlyIndexName, projectEvent } from '../src/index.ts';
import type { NormalizedTxnEvent } from '../src/types.ts';

const NOW = '2026-07-12T18:42:07Z';

function transferEvent(over: Partial<NormalizedTxnEvent> = {}): NormalizedTxnEvent {
  return {
    eventId: 'e1',
    eventSeq: 100,
    occurredAt: '2026-07-12T18:42:03Z',
    txnId: 'txn_9c1a7d3e00000000',
    refId: 'ref_2f81',
    txnType: 'p2p_transfer',
    txnStatus: 'completed',
    note: 'dinner split',
    parties: [
      { accountId: 'acc_sender', accountKind: 'user_wallet', ownerId: 'usr_a', direction: 'debit', amountCents: 2500 },
      { accountId: 'acc_recip', accountKind: 'user_wallet', ownerId: 'usr_b', direction: 'credit', amountCents: 2500 },
    ],
    display: {
      usr_a: { kind: 'user', handle: 'alice', displayName: 'alice' },
      usr_b: { kind: 'user', handle: 'jane', displayName: 'Jane Okafor' },
    },
    ...over,
  };
}

describe('projectEvent (§9.2)', () => {
  it('transfer produces two documents with opposite signs, each carrying the other party', () => {
    const docs = projectEvent(transferEvent(), NOW);
    expect(docs).toHaveLength(2);
    const sender = docs.find((d) => d.body.wallet_id === 'acc_sender');
    const recip = docs.find((d) => d.body.wallet_id === 'acc_recip');
    expect(sender?.body.amount_cents).toBe(-2500);
    expect(sender?.body.direction).toBe('out');
    expect((sender?.body.counterparty as { handle: string }).handle).toBe('jane');
    expect(recip?.body.amount_cents).toBe(2500);
    expect(recip?.body.direction).toBe('in');
    expect((recip?.body.counterparty as { handle: string }).handle).toBe('alice');
    expect(sender?.body.txn_id).toBe(recip?.body.txn_id);
    expect(sender?.body.ref_id).toBe(recip?.body.ref_id);
    expect(sender?._id).not.toBe(recip?._id);
    expect(sender?.routing).toBe('acc_sender');
    expect(sender?.version).toBe(100);
    expect(sender?.index).toBe('wallet_txn-v1-2026.07');
  });

  it('three-leg merchant payment produces two documents — the fee leg is not a row', () => {
    const docs = projectEvent(
      transferEvent({
        txnType: 'merchant_payment',
        parties: [
          { accountId: 'acc_payer', accountKind: 'user_wallet', ownerId: 'usr_a', direction: 'debit', amountCents: 2500 },
          { accountId: 'acc_mer', accountKind: 'merchant_payout', ownerId: 'mer_x', direction: 'credit', amountCents: 2450 },
          { accountId: 'acc_fee_revenue_usd', accountKind: 'fee_revenue', ownerId: null, direction: 'credit', amountCents: 50 },
        ],
        display: {
          usr_a: { kind: 'user', handle: 'alice', displayName: 'alice' },
          mer_x: { kind: 'merchant', handle: null, displayName: 'Test Shop' },
        },
      }),
      NOW,
    );
    expect(docs).toHaveLength(2);
    expect(docs.map((d) => d.body.amount_cents).sort((a, b) => (a as number) - (b as number))).toEqual([-2500, 2450]);
    expect(docs.every((d) => (d.body.wallet_id as string) !== 'acc_fee_revenue_usd')).toBe(true);
    const payer = docs.find((d) => d.body.wallet_id === 'acc_payer');
    expect((payer?.body.counterparty as { kind: string; display_name: string }).kind).toBe('merchant');
    expect((payer?.body.counterparty as { display_name: string }).display_name).toBe('Test Shop');
  });

  it('internal-only event produces zero documents', () => {
    const docs = projectEvent(
      transferEvent({
        txnType: 'adjustment',
        parties: [
          { accountId: 'acc_funding_clearing_usd', accountKind: 'funding_clearing', ownerId: null, direction: 'debit', amountCents: 100 },
          { accountId: 'acc_suspense_usd', accountKind: 'suspense', ownerId: null, direction: 'credit', amountCents: 100 },
        ],
        display: {},
      }),
      NOW,
    );
    expect(docs).toEqual([]);
  });

  it('a fee-type transaction is not a user-facing row even against a wallet', () => {
    const docs = projectEvent(transferEvent({ txnType: 'fee' }), NOW);
    expect(docs).toEqual([]);
  });

  it('a missing envelope field throws (→ DLQ), naming the field, for each required field', () => {
    const cases: Array<[Partial<NormalizedTxnEvent>, string]> = [
      [{ eventId: '' }, 'eventId'],
      [{ eventSeq: 1.5 }, 'eventSeq'],
      [{ occurredAt: 'not-a-date' }, 'occurredAt'],
      [{ txnId: 'nope' }, 'txnId'],
      [{ refId: '' }, 'refId'],
      [{ txnType: undefined as unknown as string }, 'txnType'],
      [{ txnStatus: undefined as unknown as NormalizedTxnEvent['txnStatus'] }, 'txnStatus'],
      [{ parties: undefined as unknown as NormalizedTxnEvent['parties'] }, 'parties'],
    ];
    for (const [over, field] of cases) {
      expect(() => projectEvent(transferEvent(over), NOW)).toThrow(field);
    }
  });

  it('abs_amount_cents is the magnitude for both signs; amounts are always integers', () => {
    let seed = 0x09_09;
    const rand = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    for (let i = 0; i < 500; i += 1) {
      const amount = 1 + Math.floor(rand() * 10_000_000);
      const docs = projectEvent(
        transferEvent({
          parties: [
            { accountId: 'acc_sender', accountKind: 'user_wallet', ownerId: 'usr_a', direction: 'debit', amountCents: amount },
            { accountId: 'acc_recip', accountKind: 'user_wallet', ownerId: 'usr_b', direction: 'credit', amountCents: amount },
          ],
        }),
        NOW,
      );
      for (const d of docs) {
        expect(Number.isSafeInteger(d.body.amount_cents)).toBe(true);
        expect(d.body.abs_amount_cents).toBe(Math.abs(d.body.amount_cents as number));
      }
    }
  });

  it('topup against an internal clearing account gets a bank counterparty', () => {
    const docs = projectEvent(
      transferEvent({
        txnType: 'topup',
        parties: [
          { accountId: 'acc_wallet', accountKind: 'user_wallet', ownerId: 'usr_a', direction: 'credit', amountCents: 4000 },
          { accountId: 'acc_funding_clearing_usd', accountKind: 'funding_clearing', ownerId: null, direction: 'debit', amountCents: 4000 },
        ],
      }),
      NOW,
    );
    expect(docs).toHaveLength(1);
    expect((docs[0]?.body.counterparty as { kind: string }).kind).toBe('bank');
  });
});

describe('monthlyIndexName', () => {
  it('resolves from the event time, not the wall clock', () => {
    expect(monthlyIndexName('v1', '2026-07-31T23:59:59Z')).toBe('wallet_txn-v1-2026.07');
    expect(monthlyIndexName('v2', '2026-01-01T00:00:00Z')).toBe('wallet_txn-v2-2026.01');
    expect(() => monthlyIndexName('v1', 'garbage')).toThrow();
  });
});
