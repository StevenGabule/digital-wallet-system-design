import { newId } from '@app/core';
import { query, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  allowAllRiskGate,
  assessWithDeadline,
  AccountNotFoundError,
  getAccount,
  getBalance,
  openAccount,
  postgresWalletDirectory,
  resumAccount,
  type RiskContext,
  type RiskGate,
  RiskUnavailableError,
} from '../src/index.ts';
import { cents, fundedWallet, withCtx } from './helpers.ts';

const db = useTestSchema();

function tx<T>(fn: (t: Parameters<typeof openAccount>[0]) => Promise<T>): Promise<T> {
  return withCtx(() => withTransaction(fn, { isolation: 'serializable' }));
}

async function createUser(handle: string, phone: string): Promise<string> {
  const id = newId('usr');
  await db.pool.query('INSERT INTO users (id, handle, phone_e164) VALUES ($1, $2, $3)', [
    id,
    handle,
    phone,
  ]);
  return id;
}

describe('§4.7 accounts', () => {
  it('opens an account and emits account.opened', async () => {
    const ownerId = newId('usr');
    const account = await tx((t) => openAccount(t, { kind: 'user_wallet', ownerId, currency: 'USD' }));

    expect(account.kind).toBe('user_wallet');
    expect(account.balanceCents).toBe(0n);
    const events = await query('SELECT 1 FROM outbox_events WHERE aggregate_id = $1', [account.id]);
    expect(events.rows).toHaveLength(1);
  });

  it('is idempotent on (kind, ownerId, currency)', async () => {
    const ownerId = newId('usr');
    const first = await tx((t) => openAccount(t, { kind: 'user_wallet', ownerId, currency: 'USD' }));
    const second = await tx((t) => openAccount(t, { kind: 'user_wallet', ownerId, currency: 'USD' }));
    expect(second.id).toBe(first.id);
  });

  it('is idempotent under genuinely concurrent calls', async () => {
    // 03 will call this on KYC approval and retry. Check-then-insert would let two
    // concurrent calls both see "no account" and both insert; the loser would surface a
    // unique violation that reads like a bug rather than a race.
    const ownerId = newId('usr');
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        tx((t) => openAccount(t, { kind: 'user_wallet', ownerId, currency: 'USD' })),
      ),
    );

    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok.length).toBeGreaterThan(0);
    const ids = new Set(ok.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id));
    expect(ids.size).toBe(1);

    const rows = await query('SELECT 1 FROM accounts WHERE owner_id = $1', [ownerId]);
    expect(rows.rows).toHaveLength(1);
  }, 30_000);

  it('getAccount returns null for an unknown id', async () => {
    expect(await getAccount(newId('acc'))).toBeNull();
  });
});

describe('§4.5 reads', () => {
  let wallet = '';

  beforeEach(async () => {
    wallet = await fundedWallet(db.pool, 8_000);
  });

  it('getBalance reports available net of negative pending', async () => {
    await db.pool.query('UPDATE accounts SET pending_cents = -3000 WHERE id = $1', [wallet]);
    expect(await getBalance(wallet)).toEqual({ availableCents: 5_000n, pendingCents: -3_000n });
  });

  it('getBalance ignores POSITIVE pending — it is not spendable-in-advance', async () => {
    await db.pool.query('UPDATE accounts SET pending_cents = 2000 WHERE id = $1', [wallet]);
    // available = balance + LEAST(pending, 0), so incoming pending does not inflate it.
    expect((await getBalance(wallet)).availableCents).toBe(8_000n);
  });

  it('getBalance throws for an unknown account rather than returning zero', async () => {
    // Returning {0, 0} would let a caller treat a typo'd id as an empty wallet.
    await expect(getBalance(newId('acc'))).rejects.toBeInstanceOf(AccountNotFoundError);
  });

  it('resumAccount equals the materialized row', async () => {
    const resummed = await resumAccount(wallet);
    expect(resummed.balanceCents).toBe(8_000n);
    const { rows } = await query<{ b: string; p: string }>(
      'SELECT balance_cents::text AS b, pending_cents::text AS p FROM accounts WHERE id = $1',
      [wallet],
    );
    expect(resummed.balanceCents).toBe(BigInt(rows[0]?.b ?? '0'));
    expect(resummed.pendingCents).toBe(BigInt(rows[0]?.p ?? '0'));
  });
});

describe('§4.6 RiskGate seam', () => {
  const ctx = {
    action: 'p2p_transfer',
    principal: { userId: newId('usr'), scopes: ['wallet:write'] },
    fromAccountId: newId('acc'),
    toAccountId: newId('acc'),
    amountCents: cents(100),
    currency: 'USD',
    idempotencyKey: 'idem_1',
    correlationId: newId('req'),
    occurredAt: new Date(),
  } as RiskContext;

  it('allowAllRiskGate allows, so 02 is buildable with no risk service', async () => {
    expect(await assessWithDeadline(allowAllRiskGate, ctx)).toEqual({ decision: 'allow' });
  });

  it('passes a block decision through with its reason', async () => {
    const blocking: RiskGate = {
      async assess() {
        return { decision: 'block', reason: 'velocity' };
      },
    };
    expect(await assessWithDeadline(blocking, ctx)).toEqual({
      decision: 'block',
      reason: 'velocity',
    });
  });

  it('FAILS CLOSED on a slow gate', async () => {
    const slow: RiskGate = {
      assess: () => new Promise((resolve) => setTimeout(() => resolve({ decision: 'allow' }), 500)),
    };
    // A value-banded fail-open belongs in 06's implementation returning `allow`, never in 02
    // reinterpreting a timeout.
    await expect(assessWithDeadline(slow, ctx, 20)).rejects.toBeInstanceOf(RiskUnavailableError);
  });

  it('FAILS CLOSED on a throwing gate', async () => {
    const broken: RiskGate = {
      async assess() {
        throw new Error('risk service exploded');
      },
    };
    // A gate that throws is as unavailable as one that hangs. Treating an exception as
    // "allow" is how a risk outage becomes a fraud incident.
    await expect(assessWithDeadline(broken, ctx)).rejects.toBeInstanceOf(RiskUnavailableError);
  });
});

describe('§4.6 WalletDirectory', () => {
  it('resolves by handle, case-insensitively and with or without the @', async () => {
    const userId = await createUser('jane', '+14155550123');
    const account = await tx((t) =>
      openAccount(t, { kind: 'user_wallet', ownerId: userId, currency: 'USD' }),
    );

    for (const input of ['jane', '@jane', '@Jane', 'JANE']) {
      expect(await postgresWalletDirectory.resolveByHandle(input), input).toEqual({
        userId,
        accountId: account.id,
      });
    }
  });

  it('resolves by phone', async () => {
    const userId = await createUser('bob', '+14155550999');
    const account = await tx((t) =>
      openAccount(t, { kind: 'user_wallet', ownerId: userId, currency: 'USD' }),
    );
    expect(await postgresWalletDirectory.resolveByPhone('+14155550999')).toEqual({
      userId,
      accountId: account.id,
    });
  });

  it('returns null for an unknown handle or phone', async () => {
    expect(await postgresWalletDirectory.resolveByHandle('nobody')).toBeNull();
    expect(await postgresWalletDirectory.resolveByPhone('+14155550000')).toBeNull();
  });

  it('does not resolve a frozen wallet — it is not a valid transfer target', async () => {
    const userId = await createUser('frozen_user', '+14155550777');
    const account = await tx((t) =>
      openAccount(t, { kind: 'user_wallet', ownerId: userId, currency: 'USD' }),
    );
    await db.pool.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [account.id]);

    expect(await postgresWalletDirectory.resolveByHandle('frozen_user')).toBeNull();
  });
});
