import { resetConfigWith } from '@app/config';
import { Money, newId, runWithContext } from '@app/core';
import { query, withTransaction } from '@app/db';
import { ensureChartOfAccounts, postEntries } from '@app/ledger';
import type { Pool } from 'pg';
import { afterAll, beforeAll } from 'vitest';
import { ensureHotWriteQueues } from '../src/bootstrap.ts';
import { consumeHotWritesOnce } from '../src/consumer.ts';
import { promote } from '../src/designation.ts';
import { refreshHotSnapshot, resetHotSnapshotForTests } from '../src/snapshot.ts';
import type { TestDb } from '@app/test-support';

export const FUNDING_CLEARING = 'acc_funding_clearing_usd';

export async function withCtx<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);
}

export const cents = (n: number): Money => Money.fromCents(n);

/**
 * Per-suite FIFO queue pair, isolated by the schema-derived suffix exactly as 09/10 isolate
 * theirs. Registered AFTER useTestSchema() so its beforeAll runs once the schema exists
 * (hooks run in registration order).
 */
export function useHotQueues(db: TestDb): void {
  beforeAll(async () => {
    await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: `-${db.schema.replaceAll('_', '')}` });
    await ensureHotWriteQueues();
    resetHotSnapshotForTests();
  });
  afterAll(async () => {
    resetHotSnapshotForTests();
    await resetConfigWith({ READ_SIDE_QUEUE_SUFFIX: '' });
  });
}

/** A wallet funded THROUGH THE LEDGER (02's helper convention), never a written balance. */
export async function fundedWallet(pool: Pool, balance: number): Promise<string> {
  await ensureChartOfAccounts(pool);
  const id = newId('acc');
  await pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [id, newId('usr')],
  );
  if (balance > 0) {
    await withCtx(() =>
      withTransaction(
        (tx) =>
          postEntries(tx, {
            refId: newId('ref'),
            legs: [
              { accountId: FUNDING_CLEARING, direction: 'debit', amountCents: cents(balance) },
              { accountId: id, direction: 'credit', amountCents: cents(balance) },
            ],
          }),
        { isolation: 'serializable' },
      ),
    );
  }
  return id;
}

export async function promoteHot(accountId: string, reason: 'manual' | 'auto_contention' = 'manual'): Promise<void> {
  await withCtx(() =>
    withTransaction((tx) => promote(tx, { accountId, reason, actorId: newId('usr') }), {
      isolation: 'serializable',
    }),
  );
  await refreshHotSnapshot();
}

/** Consumes until the MAIN queue is empty. A row whose message sits in the DLQ stays
 *  `queued` in hot_writes by design — the DLQ is the operator's inbox, not a failure state. */
export async function drainHotQueue(maxRounds = 200): Promise<void> {
  const { GetQueueAttributesCommand } = await import('@aws-sdk/client-sqs');
  const { sqs } = await import('@app/config');
  const { HOT_QUEUE, hotQueueUrl } = await import('../src/bootstrap.ts');
  for (let round = 0; round < maxRounds; round += 1) {
    const result = await consumeHotWritesOnce();
    if (result.received === 0) {
      const out = await sqs().send(
        new GetQueueAttributesCommand({
          QueueUrl: await hotQueueUrl(HOT_QUEUE()),
          AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
        }),
      );
      const visible = Number(out.Attributes?.ApproximateNumberOfMessages ?? 0);
      const inFlight = Number(out.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0);
      if (visible === 0 && inFlight === 0) return;
    }
  }
  throw new Error('drainHotQueue: backlog did not drain');
}

export async function balanceOf(accountId: string): Promise<bigint> {
  const { rows } = await query<{ balance_cents: string }>(
    'SELECT balance_cents::text FROM accounts WHERE id = $1',
    [accountId],
  );
  return BigInt(rows[0]?.balance_cents ?? '0');
}

/** Ground truth: the settled entry sum `accounts.balance_cents` is only a cache of. */
export async function resumBalance(accountId: string): Promise<bigint> {
  const { rows } = await query<{ s: string }>(
    `SELECT COALESCE(SUM(signed_amount_cents) FILTER (WHERE state = 'settled'), 0)::text AS s
       FROM ledger_entries WHERE account_id = $1`,
    [accountId],
  );
  return BigInt(rows[0]?.s ?? '0');
}

export async function wholeTableSum(): Promise<bigint> {
  const { rows } = await query<{ s: string }>(
    'SELECT COALESCE(SUM(signed_amount_cents), 0)::text AS s FROM ledger_entries',
  );
  return BigInt(rows[0]?.s ?? '0');
}
