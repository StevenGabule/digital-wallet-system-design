/**
 * Split 14 §6.6 / plan D10 — read-only mode. A decision DECLINES (system_read_only); an
 * obligation (clearing, refund, reversal) is DEFERRED with a 503 that records nothing, so the
 * processor's redelivery of the same bytes posts it once the system is back to full.
 */
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { IssuingNetworkDriver } from '../src/network-driver.ts';
import { cardholder, countRows, decision, deliver, issued, receipt, setMode, wallet } from './helpers.ts';

const db = useTestSchema();
const network = new IssuingNetworkDriver();

beforeEach(async () => {
  await setMode(db, 'full');
});

describe('read-only mode (§6.6)', () => {
  it('a clearing is deferred (503, nothing kept) and posts on redelivery after recovery', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    expect(decision(await deliver(await network.authorize(token, { amountCents: 2_000, authorizationId: 'nau_ro0001' }))).approved).toBe(
      true,
    );
    const clearing = await network.clear(token, { authorizationId: 'nau_ro0001', amountCents: 2_000 });
    await setMode(db, 'read_only');
    await expect(deliver(clearing)).rejects.toMatchObject({ code: 'system_read_only', httpStatus: 503 });
    expect(await countRows(db, 'card_transactions')).toBe(0);
    expect(await countRows(db, 'card_network_events')).toBe(1); // the authorization's only

    await setMode(db, 'full');
    expect(receipt(await deliver(clearing)).outcome).toBe('captured');
    expect((await wallet(db, holder.walletId)).balance).toBe(8_000);
  });

  it('a refund is deferred the same way', async () => {
    const holder = await cardholder(db, 0);
    const { token } = await issued(db, holder);
    const refund = await network.refund(token, { amountCents: 900 });
    await setMode(db, 'read_only');
    await expect(deliver(refund)).rejects.toMatchObject({ code: 'system_read_only', httpStatus: 503 });
    await setMode(db, 'full');
    expect(receipt(await deliver(refund)).outcome).toBe('refunded');
    expect((await wallet(db, holder.walletId)).balance).toBe(900);
  });

  it('a reversal of an open authorization is deferred; one with nothing to release is still answered', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    await deliver(await network.authorize(token, { amountCents: 2_000, authorizationId: 'nau_ro0002' }));
    await setMode(db, 'read_only');
    const reversal = await network.reverse(token, 'nau_ro0002');
    await expect(deliver(reversal)).rejects.toMatchObject({ code: 'system_read_only', httpStatus: 503 });
    expect(receipt(await deliver(await network.reverse(token, 'nau_unknown'))).outcome).toBe('ignored');
    await setMode(db, 'full');
    expect(receipt(await deliver(reversal)).outcome).toBe('released');
    expect((await wallet(db, holder.walletId)).available).toBe(10_000);
  });

  it('a duplicate of an already-posted clearing is answered even in read-only mode', async () => {
    const holder = await cardholder(db, 10_000);
    const { token } = await issued(db, holder);
    await deliver(await network.authorize(token, { amountCents: 2_000, authorizationId: 'nau_ro0003' }));
    const first = receipt(
      await deliver(await network.clear(token, { authorizationId: 'nau_ro0003', amountCents: 2_000, clearingId: 'ncl_ro0003' })),
    );
    await setMode(db, 'read_only');
    const dup = receipt(
      await deliver(await network.clear(token, { authorizationId: 'nau_ro0003', amountCents: 2_000, clearingId: 'ncl_ro0003' })),
    );
    expect(dup).toEqual({ outcome: 'duplicate_clearing', cardTransactionId: first.cardTransactionId });
  });
});
