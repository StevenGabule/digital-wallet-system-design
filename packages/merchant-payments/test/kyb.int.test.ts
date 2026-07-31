/** §9 tests 53–58 — KYB as a projection over 03's REAL pipeline (plan D2). */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '@app/core';
import { useTestSchema } from '@app/test-support';
import { allowAllRiskGate, ensureChartOfAccounts } from '@app/ledger';
import { TestClock } from '@app/clock';
import {
  createVerdictPoller,
  ensureKycKmsKey,
  SimulatedKycProvider,
  SimulatedSanctionsScreener,
  type KycDeps,
} from '@app/kyc';
import {
  createMerchant,
  getMerchant,
  submitMerchantKyb,
  syncMerchantKybStatus,
  type KybSubmissionInput,
  type Merchant,
} from '../src/merchants.ts';
import { captureIntent, confirmIntent, createIntent } from '../src/intents.ts';
import { payer, run, type Payer } from './helpers.ts';

const db = useTestSchema();
const clock = new TestClock(new Date('2026-08-04T00:00:00Z'));

function freshDeps(): KycDeps & { provider: SimulatedKycProvider; screener: SimulatedSanctionsScreener } {
  return {
    clock,
    provider: new SimulatedKycProvider({ clock }),
    screener: new SimulatedSanctionsScreener({ clock }),
  };
}

beforeAll(async () => {
  await ensureKycKmsKey();
});

let owner: Payer;

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
  owner = await payer(db, { funded: 0 });
});

const kybBody = (over: Partial<KybSubmissionInput> = {}): KybSubmissionInput => ({
  taxId: '12-3456789',
  registeredAddress: { line1: '1 Market St', city: 'Springfield', region: 'IL', postalCode: '62701' },
  formationState: 'IL',
  expectedMonthlyVolumeCents: 1_000_000,
  principals: [
    { role: 'control_person', ownershipBps: 5_000, fullName: 'Casey Founder', dob: '1985-03-04', ssnLast4: '1234' },
  ],
  ...over,
});

async function draftMerchant(): Promise<Merchant> {
  return run(() =>
    createMerchant(
      { userId: owner.userId, scopes: ['merchant:write'] },
      { legalName: 'Real Goods LLC', displayName: 'Real Goods', entityType: 'llc', mcc: '5812' },
    ),
  );
}

async function approveKyb(merchantId: string, deps: ReturnType<typeof freshDeps>): Promise<void> {
  deps.provider.control.program(merchantId, { outcome: 'approved' });
  const merchant = (await getMerchant(merchantId)) as Merchant;
  expect(merchant.status).toBe('draft');
  await run(() => submitMerchantKyb({ userId: owner.userId, scopes: [] }, merchantId, kybBody(), deps));
  await run(async () => void (await createVerdictPoller(deps).tick()));
  await run(() => syncMerchantKybStatus());
}

describe('KYB over 03 (§6.8, plan D2)', () => {
  it('53+54: pending gate blocks intents; approval opens EXACTLY ONE payout account and activates', async () => {
    const deps = freshDeps();
    const merchant = await draftMerchant();

    // draft/kyb_pending cannot create an intent (53).
    await expect(run(() => createIntent(merchant, { amountCents: 1_000 }))).rejects.toMatchObject({
      code: 'merchant_not_active',
    });
    deps.provider.control.program(merchant.id, { outcome: 'approved' });
    await run(() => submitMerchantKyb({ userId: owner.userId, scopes: [] }, merchant.id, kybBody(), deps));
    const pending = (await getMerchant(merchant.id)) as Merchant;
    expect(pending.status).toBe('kyb_pending');
    await expect(run(() => createIntent(pending, { amountCents: 1_000 }))).rejects.toMatchObject({
      code: 'merchant_not_active',
    });

    await run(async () => void (await createVerdictPoller(deps).tick()));
    const sync = await run(() => syncMerchantKybStatus());
    expect(sync.activated).toBe(1);

    const active = (await getMerchant(merchant.id)) as Merchant;
    expect(active.status).toBe('active');
    expect(active.payoutAccountId).not.toBeNull();
    const { rows } = await db.pool.query(
      `SELECT id FROM accounts WHERE kind = 'merchant_payout' AND owner_id = $1`,
      [merchant.id],
    );
    expect(rows).toHaveLength(1); // exactly one (54)

    // Idempotent: a second sync neither re-activates nor opens a second account.
    const again = await run(() => syncMerchantKybStatus());
    expect(again.activated).toBe(0);
  });

  it('55: no control person → 422 kyb_missing_control_person', async () => {
    const deps = freshDeps();
    const merchant = await draftMerchant();
    await expect(
      run(() =>
        submitMerchantKyb(
          { userId: owner.userId, scopes: [] },
          merchant.id,
          kybBody({
            principals: [
              { role: 'beneficial_owner', ownershipBps: 5_000, fullName: 'Sam Owner', dob: '1980-01-01' },
            ],
          }),
          deps,
        ),
      ),
    ).rejects.toMatchObject({ code: 'kyb_missing_control_person' });
  });

  it('56: a beneficial owner at 24% is rejected as incomplete; at 25% it is accepted', async () => {
    const deps = freshDeps();
    const merchant = await draftMerchant();
    const at = (bps: number): KybSubmissionInput =>
      kybBody({
        principals: [
          { role: 'control_person', ownershipBps: 0, fullName: 'Casey Founder', dob: '1985-03-04' },
          { role: 'beneficial_owner', ownershipBps: bps, fullName: 'Riley Holder', dob: '1979-09-09' },
        ],
      });
    await expect(
      run(() => submitMerchantKyb({ userId: owner.userId, scopes: [] }, merchant.id, at(2_400), deps)),
    ).rejects.toMatchObject({ code: 'kyb_ownership_incomplete' });

    deps.provider.control.program(merchant.id, { outcome: 'approved' });
    const submitted = await run(() =>
      submitMerchantKyb({ userId: owner.userId, scopes: [] }, merchant.id, at(2_500), deps),
    );
    expect(submitted.status).toBe('kyb_pending');
  });

  it('57: a suspended 03 profile projects to a suspended, payout-blocked merchant', async () => {
    const deps = freshDeps();
    const merchant = await draftMerchant();
    await approveKyb(merchant.id, deps);

    // 03's ongoing rescreen suspends the profile (03's own suite proves that machinery);
    // 07's contract is the projection.
    await db.pool.query(
      `UPDATE kyc_profiles SET status = 'suspended', status_reason = 'screening_hit' WHERE subject_id = $1`,
      [merchant.id],
    );
    const sync = await run(() => syncMerchantKybStatus());
    expect(sync.changed).toBe(1);
    const suspended = (await getMerchant(merchant.id)) as Merchant;
    expect(suspended.status).toBe('suspended');
    expect(suspended.payoutBlockedReason).toBe('screening_hit');
    const { rows: events } = await db.pool.query<{ type: string }>(
      `SELECT type FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq`,
      [merchant.id],
    );
    expect(events.map((e) => e.type)).toContain('merchant.suspended');
  });

  it('58: a suspended merchant captures an already-confirmed intent but cannot create a new one', async () => {
    const deps = freshDeps();
    const merchant = await draftMerchant();
    await approveKyb(merchant.id, deps);
    const active = (await getMerchant(merchant.id)) as Merchant;

    const buyer = await payer(db, { funded: 10_000 });
    const intent = await run(() => createIntent(active, { amountCents: 5_000, captureMethod: 'manual' }));
    await run(() => confirmIntent(intent.id, { payerUserId: buyer.userId }, { riskGate: allowAllRiskGate }));

    await db.pool.query(
      `UPDATE kyc_profiles SET status = 'suspended', status_reason = 'screening_hit' WHERE subject_id = $1`,
      [merchant.id],
    );
    await run(() => syncMerchantKybStatus());
    const suspended = (await getMerchant(merchant.id)) as Merchant;
    expect(suspended.status).toBe('suspended');

    // The hold is on the payer's wallet; expiring it silently is worse (§6.8).
    const captured = await run(() => captureIntent(suspended, intent.id));
    expect(captured.state).toBe('captured');

    await expect(run(() => createIntent(suspended, { amountCents: 1_000 }))).rejects.toMatchObject({
      code: 'merchant_payments_suspended',
    });
  });

  it('one merchant per owner: the second create → 409 merchant_already_exists', async () => {
    await draftMerchant();
    await expect(draftMerchant()).rejects.toMatchObject({ code: 'merchant_already_exists' });
  });

  it('prohibited MCC → 422 invalid_mcc; unverified owner → kyc gate', async () => {
    await expect(
      run(() =>
        createMerchant(
          { userId: owner.userId, scopes: [] },
          { legalName: 'No Dice', displayName: 'No Dice', entityType: 'llc', mcc: '7995' },
        ),
      ),
    ).rejects.toMatchObject({ code: 'invalid_mcc' });

    const stranger = { userId: newId('usr'), scopes: [] };
    await expect(
      run(() =>
        createMerchant(stranger, {
          legalName: 'Ghost LLC',
          displayName: 'Ghost',
          entityType: 'llc',
          mcc: '5812',
        }),
      ),
    ).rejects.toMatchObject({ httpStatus: 403 });
  });

  it('a repeat KYB submission while one is in flight → 409', async () => {
    const deps = freshDeps();
    const merchant = await draftMerchant();
    deps.provider.control.program(merchant.id, { outcome: 'approved' });
    await run(() => submitMerchantKyb({ userId: owner.userId, scopes: [] }, merchant.id, kybBody(), deps));
    await expect(
      run(() => submitMerchantKyb({ userId: owner.userId, scopes: [] }, merchant.id, kybBody(), deps)),
    ).rejects.toMatchObject({ code: 'merchant_not_in_draft' });
  });
});
