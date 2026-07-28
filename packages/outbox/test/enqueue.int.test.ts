import { getConfig } from '@app/config';
import { runWithContext, ValidationError } from '@app/core';
import { query, TxRolledBack, withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { enqueueEvent } from '../src/index.ts';

const CTX = { correlationId: 'cor_enqueue', requestId: 'req_enqueue' };
const EVENT = { type: 'wallet.created', aggregateId: 'wal_1', payload: { a: 1 } };

const countRows = async (pool: pg.Pool): Promise<number> => {
  const { rows } = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM outbox_events');
  return Number(rows[0]?.n ?? -1);
};

describe('enqueueEvent transactionality', () => {
  const db = useTestSchema();

  function outsidePool(): pg.Pool {
    return new pg.Pool({
      connectionString: getConfig().databaseUrl,
      max: 1,
      options: `-c search_path=${db.schema},public`,
    });
  }

  it('is invisible to another connection before commit, and present after', async () => {
    const outside = outsidePool();
    try {
      await runWithContext(CTX, () =>
        withTransaction(async (tx) => {
          await enqueueEvent(tx, EVENT);
          // The whole point of the outbox: the row does not exist for anyone else yet.
          expect(await countRows(outside)).toBe(0);
        }),
      );
      expect(await countRows(outside)).toBe(1);
    } finally {
      await outside.end();
    }
  });

  it('is ABSENT after rollback — an event can never outlive a failed ledger write', async () => {
    const outside = outsidePool();
    try {
      await expect(
        runWithContext(CTX, () =>
          withTransaction(async (tx) => {
            await enqueueEvent(tx, EVENT);
            throw new Error('ledger write failed');
          }),
        ),
      ).rejects.toBeInstanceOf(TxRolledBack);
      expect(await countRows(outside)).toBe(0);
    } finally {
      await outside.end();
    }
  });
});

describe('enqueueEvent correlation id', () => {
  useTestSchema();

  it('is populated from the ambient RequestContext, never from arguments', async () => {
    await runWithContext(CTX, () => withTransaction((tx) => enqueueEvent(tx, EVENT)));
    const { rows } = await query<{ correlation_id: string }>(
      'SELECT correlation_id FROM outbox_events',
    );
    expect(rows[0]?.correlation_id).toBe('cor_enqueue');
  });

  it('throws ValidationError when there is no ambient context', async () => {
    await expect(withTransaction((tx) => enqueueEvent(tx, EVENT))).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('a >64-char ambient correlation id is rejected by the DB CHECK (§12.16)', async () => {
    const long = { correlationId: 'c'.repeat(65), requestId: 'req_x' };
    const err = await runWithContext(long, () =>
      withTransaction((tx) => enqueueEvent(tx, EVENT)),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    // Specifically the CHECK, not merely "something threw".
    expect(err).toBeInstanceOf(TxRolledBack);
    expect(String((err as TxRolledBack).cause)).toMatch(/outbox_events_correlation_len/);
  });
});

describe('enqueueEvent validates BEFORE the INSERT', () => {
  useTestSchema();

  const bad: [string, { type: string; aggregateId: string; payload: unknown }][] = [
    ['a type with no dot', { ...EVENT, type: 'walletcreated' }],
    ['a type with uppercase', { ...EVENT, type: 'Wallet.Created' }],
    ['a type with a trailing dot', { ...EVENT, type: 'wallet.' }],
    ['an array payload', { ...EVENT, payload: [1, 2] }],
    ['a string payload', { ...EVENT, payload: 'nope' }],
    ['a null payload', { ...EVENT, payload: null }],
    ['a number payload', { ...EVENT, payload: 1 }],
    ['an empty aggregateId', { ...EVENT, aggregateId: '' }],
    ['an over-64-char aggregateId', { ...EVENT, aggregateId: 'a'.repeat(65) }],
    // These four pass a naive isPlainObject check and are then rejected by jsonb or by the
    // payload CHECK — INSIDE the caller's transaction, which is the opaque-TxRolledBack
    // outcome validate-first exists to prevent. Verified against postgres:16.
    ['a payload whose toJSON returns a number', { ...EVENT, payload: { toJSON: () => 5 } }],
    ['a payload containing a NUL byte', { ...EVENT, payload: { n: `a${String.fromCharCode(0)}b` } }],
    ['a payload containing a lone surrogate', { ...EVENT, payload: { n: '\uD800' } }],
    ['a payload containing a BigInt', { ...EVENT, payload: { n: 1n } }],
    ['a payload over the size bound', { ...EVENT, payload: { n: 'x'.repeat(300_000) } }],
  ];

  it.each(bad)('rejects %s with ValidationError', async (_label, e) => {
    await runWithContext(CTX, async () => {
      await expect(withTransaction((tx) => enqueueEvent(tx, e))).rejects.toBeInstanceOf(
        ValidationError,
      );
    });
  });

  it('leaves the caller transaction ALIVE — it can still commit other work', async () => {
    // Letting a CHECK constraint fire would abort the caller's ledger transaction and
    // surface as an opaque TxRolledBack. Validating first keeps the transaction usable.
    await runWithContext(CTX, () =>
      withTransaction(async (tx) => {
        await expect(enqueueEvent(tx, { ...EVENT, type: 'nope' })).rejects.toBeInstanceOf(
          ValidationError,
        );
        await tx.query('INSERT INTO users (id, handle) VALUES ($1, $2)', [
          'usr_0000000000000001',
          'survivor',
        ]);
        await enqueueEvent(tx, EVENT);
      }),
    );
    const users = await query('SELECT * FROM users');
    const events = await query('SELECT * FROM outbox_events');
    expect(users.rows).toHaveLength(1);
    expect(events.rows).toHaveLength(1);
  });
});

describe('outbox_events content is immutable', () => {
  useTestSchema();

  it('rejects an UPDATE of payload', async () => {
    await runWithContext(CTX, () => withTransaction((tx) => enqueueEvent(tx, EVENT)));
    await expect(
      query(`UPDATE outbox_events SET payload = '{"b":2}'::jsonb`),
    ).rejects.toThrow(/immutable/);
  });

  it('allows the publisher to rewrite claim/publish columns', async () => {
    await runWithContext(CTX, () => withTransaction((tx) => enqueueEvent(tx, EVENT)));
    await expect(
      query(`UPDATE outbox_events SET claimed_at = now(), claimed_by = 'x', attempts = 1`),
    ).resolves.toBeDefined();
  });
});
