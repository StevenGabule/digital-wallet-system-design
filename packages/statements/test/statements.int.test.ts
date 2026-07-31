/** §9.7 — statements from Postgres, self-checking, idempotent, presigned at download. */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { s3 } from '@app/config';
import { getConfig } from '@app/config';
import { newId, runWithContext, type Money } from '@app/core';
import { withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { ensureChartOfAccounts, executeP2PTransferInTx, postEntries } from '@app/ledger';
import { LogNotificationProvider, handleEvent } from '@app/notifications';
import {
  ensureStatementsBucket,
  generateStatement,
  getStatementJob,
  requestStatement,
} from '../src/statements.ts';

const db = useTestSchema();

const run = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ correlationId: newId('req'), requestId: newId('req') }, fn);

interface Party {
  userId: string;
  walletId: string;
}

async function party(funded = 0): Promise<Party> {
  const userId = newId('usr');
  await db.pool.query(`INSERT INTO users (id) VALUES ($1)`, [userId]);
  const walletId = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [walletId, userId],
  );
  if (funded > 0) {
    // Funded WITH a header, as 05's real top-up path posts it — headerless postings are
    // 11's internal corrections and deliberately absent from statements.
    const refId = newId('ref');
    await run(() =>
      withTransaction(
        async (tx) => {
          await postEntries(tx, {
            refId,
            legs: [
              { accountId: walletId, direction: 'credit', amountCents: funded as Money },
              { accountId: 'acc_funding_clearing_usd', direction: 'debit', amountCents: funded as Money },
            ],
          });
          await tx.query(
            `INSERT INTO transactions (id, type, status, initiator_id, amount_cents, currency, ref_id)
             VALUES ($1, 'topup', 'completed', $2, $3, 'USD', $4)`,
            [newId('txn'), userId, funded, refId],
          );
        },
        { isolation: 'serializable' },
      ),
    );
  }
  return { userId, walletId };
}

const thisPeriod = new Date().toISOString().slice(0, 7);

async function fetchCsv(jobId: string): Promise<string> {
  const job = await getStatementJob(jobId);
  const { rows } = await db.pool.query<{ s3_key: string }>(
    `SELECT s3_key FROM statement_jobs WHERE id = $1`,
    [jobId],
  );
  expect(job?.status).toBe('ready');
  const out = await s3().send(
    new GetObjectCommand({ Bucket: getConfig().readSide.statementsBucket, Key: rows[0]?.s3_key ?? '' }),
  );
  return (await out.Body?.transformToString('utf8')) ?? '';
}

beforeAll(async () => {
  await ensureStatementsBucket();
});

beforeEach(async () => {
  await ensureChartOfAccounts(db.pool);
});

describe('§9.7 statements', () => {
  it('generated from Postgres — opening + Σ = closing, integer cents, both directions', async () => {
    const alice = await party(50_000);
    const bob = await party(10_000);
    await run(() =>
      withTransaction(
        (tx) =>
          executeP2PTransferInTx(tx, {
            initiatorId: alice.userId, fromUserId: alice.userId, toUserId: bob.userId,
            amountCents: 2_500 as Money, currency: 'USD', note: 'simple note',
          }),
        { isolation: 'serializable' },
      ),
    );
    await run(() =>
      withTransaction(
        (tx) =>
          executeP2PTransferInTx(tx, {
            initiatorId: bob.userId, fromUserId: bob.userId, toUserId: alice.userId,
            amountCents: 700 as Money, currency: 'USD',
          }),
        { isolation: 'serializable' },
      ),
    );

    const { job, created } = await run(() =>
      requestStatement({ userId: alice.userId, period: thisPeriod, format: 'csv' }),
    );
    expect(created).toBe(true);
    await run(() => generateStatement(job.id));

    const done = await getStatementJob(job.id);
    expect(done?.status).toBe('ready');
    expect(done?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const csv = await fetchCsv(job.id);
    expect(csv.startsWith('﻿')).toBe(true); // BOM
    const lines = csv.replace('﻿', '').trimEnd().split('\r\n');
    expect(lines[0]).toContain('date,txn_id,ref_id');
    const rows = lines.slice(1).map((l) => l.split(','));
    // funding +50000, out −2500, in +700 = three rows for alice's wallet.
    expect(rows).toHaveLength(3);
    const { rows: jobRow } = await db.pool.query<{ opening_balance_cents: string; closing_balance_cents: string }>(
      `SELECT opening_balance_cents::text AS opening_balance_cents, closing_balance_cents::text AS closing_balance_cents
         FROM statement_jobs WHERE id = $1`,
      [job.id],
    );
    const opening = Number(jobRow[0]?.opening_balance_cents);
    const closing = Number(jobRow[0]?.closing_balance_cents);
    const sum = rows.reduce((a, r) => a + Number(r[6]), 0); // amount_cents column
    expect(opening + sum).toBe(closing); // the self-check
    expect(closing).toBe(48_200);
    for (const r of rows) {
      expect(/^-?\d+$/.test(r[6] as string)).toBe(true); // integer cents, never a dot
      expect(/^-?\d+$/.test(r[8] as string)).toBe(true); // balance_after too
    }
  });

  it('CONCURRENT requests create ONE job; concurrent workers generate once', async () => {
    const alice = await party(5_000);
    const [a, b] = await Promise.all([
      run(() => requestStatement({ userId: alice.userId, period: thisPeriod, format: 'csv' })),
      run(() => requestStatement({ userId: alice.userId, period: thisPeriod, format: 'csv' })),
    ]);
    expect(a.job.id).toBe(b.job.id);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);

    await Promise.all([run(() => generateStatement(a.job.id)), run(() => generateStatement(a.job.id))]);
    const { rows } = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM outbox_events WHERE type = 'statement.ready' AND aggregate_id = $1`,
      [a.job.id],
    );
    expect(Number(rows[0]?.n)).toBe(1); // exactly one ready event → one notification
  });

  it('an empty period is a header-only CSV and ready — never failed', async () => {
    const ghost = await party(0);
    const { job } = await run(() => requestStatement({ userId: ghost.userId, period: thisPeriod, format: 'csv' }));
    await run(() => generateStatement(job.id));
    const done = await getStatementJob(job.id);
    expect(done?.status).toBe('ready');
    expect(done?.rowCount).toBe(0);
    const csv = await fetchCsv(job.id);
    expect(csv.replace('﻿', '').trimEnd().split('\r\n')).toHaveLength(1);
  });

  it('validation: bad periods, future periods, unsupported formats', async () => {
    const alice = await party(0);
    await expect(run(() => requestStatement({ userId: alice.userId, period: '2026-6', format: 'csv' }))).rejects.toMatchObject(
      { code: 'invalid_period' },
    );
    await expect(run(() => requestStatement({ userId: alice.userId, period: '2099-01', format: 'csv' }))).rejects.toMatchObject(
      { code: 'period_in_future' },
    );
    await expect(
      run(() => requestStatement({ userId: alice.userId, period: thisPeriod, format: 'pdf' as 'csv' })),
    ).rejects.toMatchObject({ code: 'unsupported_format' });
  });

  it('statement.ready flows through the notifier and produces the statement_ready notification', async () => {
    const alice = await party(1_000);
    const { job } = await run(() => requestStatement({ userId: alice.userId, period: thisPeriod, format: 'csv' }));
    await run(() => generateStatement(job.id));
    const { rows } = await db.pool.query<{ event_id: string; payload: Record<string, unknown> }>(
      `SELECT event_id, payload FROM outbox_events WHERE type = 'statement.ready' AND aggregate_id = $1`,
      [job.id],
    );
    const provider = new LogNotificationProvider();
    await run(() =>
      handleEvent(
        {
          eventId: rows[0]?.event_id as string,
          type: 'statement.ready',
          aggregateId: job.id,
          occurredAt: new Date().toISOString(),
          eventSeq: 1,
          payload: rows[0]?.payload as Record<string, unknown>,
        },
        provider,
      ),
    );
    expect(provider.sent.some((m) => m.kind === 'statement_ready' && m.userId === alice.userId)).toBe(true);
    // No presigned URL anywhere near the event payload.
    expect(JSON.stringify(rows[0]?.payload)).not.toContain('X-Amz');
  });
});
