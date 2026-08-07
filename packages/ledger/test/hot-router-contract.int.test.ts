import { newId } from '@app/core';
import { withTransaction } from '@app/db';
import { signToken } from '@app/auth';
import { useTestDynamoTable, useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  allowAllIdentityGate,
  allowAllRiskGate,
  executeTransfer,
  type HotRoutedOutcome,
  type HotRouter,
  postgresWalletDirectory,
} from '../src/index.ts';
import { postEntries } from '../src/post-entries.ts';
import { ensureChartOfAccounts } from '../src/chart-of-accounts.ts';
import { cents, FUNDING_CLEARING, withCtx } from './helpers.ts';

/**
 * The cold-flip half of split 12's router contract, pinned from 02's side of the seam.
 *
 * When `postRouted` reports `outcome: 'posted'` it has itself committed legs for every
 * account in the posting, so each account's post-state balance is part of the contract.
 * The D–G review (finding 12) found the old handling of a violated contract: default the
 * receipt to $0.00 available — a wrong-by-construction number `idempotent()` would replay
 * forever. These two cases pin both sides: the honest receipt when the router honours the
 * contract, and the LOUD failure when it does not.
 */

const db = useTestSchema();
useTestDynamoTable();

interface Party {
  userId: string;
  accountId: string;
  handle: string;
}

let n = 0;
async function makeParty(funded: number): Promise<Party> {
  n += 1;
  const userId = newId('usr');
  const handle = `hotc${n}${Math.floor(Math.random() * 100000)}`;
  await db.pool.query('INSERT INTO users (id, handle, phone_e164) VALUES ($1, $2, $3)', [
    userId,
    handle,
    `+1206555${String(1000 + n).slice(-4)}`,
  ]);
  const accountId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [accountId, userId],
  );
  if (funded > 0) {
    await withCtx(() =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: FUNDING_CLEARING, direction: 'debit', amountCents: cents(funded) },
              { accountId, direction: 'credit', amountCents: cents(funded) },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
  }
  return { userId, accountId, handle };
}

/** Routes everything hot, then reports whatever `posted` outcome the test injects. */
function stubRouter(outcome: (accountIds: string[]) => HotRoutedOutcome): HotRouter {
  return {
    routeFor: () => 'group-under-test',
    postRouted: async (p) => outcome(p.legs.map((l) => l.accountId)),
    recordContention: async () => undefined,
    invalidateBalances: async () => undefined,
  };
}

describe('cold-flip receipts honour the postRouted contract', () => {
  let alice: Party;
  let bob: Party;

  beforeEach(async () => {
    await ensureChartOfAccounts(db.pool);
    alice = await makeParty(10_000);
    bob = await makeParty(0);
  });

  async function transfer(router: HotRouter): Promise<unknown> {
    const principal = { userId: alice.userId, scopes: ['wallet:write'] };
    return withCtx(() =>
      executeTransfer(
        principal,
        { toHandle: bob.handle, amountCents: 700, currency: 'USD' },
        {
          directory: postgresWalletDirectory,
          riskGate: allowAllRiskGate,
          identityGate: allowAllIdentityGate,
          hotRouter: router,
        },
      ),
    );
  }

  it('uses the router-returned balance when the contract is honoured', async () => {
    const router = stubRouter((accountIds) => ({
      outcome: 'posted',
      refId: newId('ref'),
      balances: Object.fromEntries(
        accountIds.map((id) => [id, { availableCents: cents(4_242), pendingCents: cents(0) }]),
      ),
    }));

    const result = (await transfer(router)) as { status: string; newAvailableBalanceCents: number };
    expect(result.status).toBe('completed');
    expect(result.newAvailableBalanceCents).toBe(4_242);
  });

  it('FAILS LOUDLY when the router omits the sender balance — never a $0.00 receipt', async () => {
    const router = stubRouter(() => ({
      outcome: 'posted',
      refId: newId('ref'),
      balances: {}, // contract violation: the router posted legs but returned no balances
    }));

    await expect(transfer(router)).rejects.toThrow(/no balance for sender/);
  });
});
