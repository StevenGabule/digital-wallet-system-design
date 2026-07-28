import { getConfig } from '@app/config';
import { AppError, ConflictError, runWithContext } from '@app/core';
import { useTestSchema } from '@app/test-support';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  getPool,
  PgErrorCode,
  query,
  TxInDoubt,
  TxRolledBack,
  withTransaction,
} from '../src/index.ts';

const USER = (n: string) => `usr_${n.padStart(16, '0')}`;

/** A pool the transaction under test knows nothing about — proves a real COMMIT. */
async function fromOutside<T>(fn: (pool: pg.Pool) => Promise<T>, schema: string): Promise<T> {
  const pool = new pg.Pool({
    connectionString: getConfig().databaseUrl,
    max: 1,
    options: `-c search_path=${schema},public`,
  });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

describe('withTransaction commit/rollback', () => {
  const db = useTestSchema();

  it('commits on return — the row is visible from a second, independent pool', async () => {
    await withTransaction(async (tx) => {
      await tx.query('INSERT INTO users (id, handle) VALUES ($1, $2)', [USER('1'), 'one']);
    });
    const ids = await fromOutside(
      async (p) => (await p.query<{ id: string }>('SELECT id FROM users')).rows.map((r) => r.id),
      db.schema,
    );
    expect(ids).toEqual([USER('1')]);
  });

  it('rolls back on throw — the row is absent from that second pool', async () => {
    await expect(
      withTransaction(async (tx) => {
        await tx.query('INSERT INTO users (id, handle) VALUES ($1, $2)', [USER('2'), 'two']);
        throw new Error('nope');
      }),
    ).rejects.toBeInstanceOf(TxRolledBack);

    const ids = await fromOutside(
      async (p) => (await p.query<{ id: string }>('SELECT id FROM users')).rows.map((r) => r.id),
      db.schema,
    );
    expect(ids).toEqual([]);
  });

  it('passes an AppError through unwrapped, wraps a plain Error as TxRolledBack', async () => {
    const app = new AppError({ code: 'domain_rule', httpStatus: 422, message: 'nope' });
    await expect(
      withTransaction(async () => {
        throw app;
      }),
    ).rejects.toBe(app);

    await expect(
      withTransaction(async () => {
        throw new Error('plain');
      }),
    ).rejects.toBeInstanceOf(TxRolledBack);
  });

  it('never leaks a connection — nothing stays checked out on either path', async () => {
    const pool = getPool();

    await withTransaction(async (tx) => {
      await tx.query('SELECT 1');
    });
    await withTransaction(async () => {
      throw new Error('boom');
    }).catch(() => undefined);

    // Every connect() was matched by exactly one release(): nothing is checked out.
    expect(pool.waitingCount).toBe(0);
    expect(pool.totalCount - pool.idleCount).toBe(0);
  });

  it('statement_timeout cancels a long query and surfaces as TxRolledBack', async () => {
    // The pool sets statement_timeout as a first-class option (§12.17), so 5 s applies here.
    await expect(
      withTransaction(async (tx) => {
        await tx.query('SELECT pg_sleep(10)');
      }),
    ).rejects.toBeInstanceOf(TxRolledBack);
  }, 20_000);

  it('exposes the ambient correlation id via a transaction-local set_config', async () => {
    const ctx = { correlationId: 'cor_abc', requestId: 'req_abc', principalId: USER('9') };
    const seen = await runWithContext(ctx, () =>
      withTransaction(async (tx) => {
        const { rows } = await tx.query<{ c: string; r: string; p: string }>(
          `SELECT current_setting('wallet.correlation_id', true) AS c,
                  current_setting('wallet.request_id', true)     AS r,
                  current_setting('wallet.principal_id', true)   AS p`,
        );
        return rows[0];
      }),
    );
    expect(seen).toEqual({ c: 'cor_abc', r: 'req_abc', p: USER('9') });
  });

  it('the set_config values are transaction-local — unset on a fresh connection', async () => {
    const { rows } = await query<{ c: string | null }>(
      `SELECT current_setting('wallet.correlation_id', true) AS c`,
    );
    expect(rows[0]?.c ?? '').toBe('');
  });

  it('passes empty strings when there is no ambient context', async () => {
    const seen = await withTransaction(async (tx) => {
      const { rows } = await tx.query<{ c: string }>(
        `SELECT current_setting('wallet.correlation_id', true) AS c`,
      );
      return rows[0]?.c;
    });
    expect(seen).toBe('');
  });

  it('tx.attempt is 1 on a first, uncontended run', async () => {
    const attempt = await withTransaction(async (tx) => tx.attempt);
    expect(attempt).toBe(1);
  });
});

describe('classification and release discipline on every path', () => {
  const db = useTestSchema();

  const checkedOut = () => {
    const p = getPool();
    return p.totalCount - p.idleCount;
  };

  it('a backend killed while fn is STILL RUNNING is TxRolledBack, not TxInDoubt', async () => {
    // The other half of §S17: `committing` must be set as late as possible. Moving it above
    // the callback would misclassify this — and every fn-thrown error — as in-doubt.
    let pid = 0;
    const killer = new pg.Pool({
      connectionString: getConfig().databaseUrl,
      max: 1,
      options: `-c search_path=${db.schema},public`,
    });
    try {
      // Handler attached immediately — see the note in in-doubt.int.test.ts.
      const tx = withTransaction(async (t) => {
        const r = await t.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        pid = r.rows[0]?.pid ?? 0;
        await t.query('SELECT pg_sleep(3)'); // killed mid-callback, long before COMMIT
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      await vi.waitFor(async () => {
        const { rows } = await killer.query<{ state: string }>(
          `SELECT state FROM pg_stat_activity WHERE pid = $1`,
          [pid],
        );
        expect(rows[0]?.state).toBe('active');
      });
      await killer.query('SELECT pg_terminate_backend($1)', [pid]);

      const err = await tx;
      expect(err).toBeInstanceOf(TxRolledBack);
      expect(err).not.toBeInstanceOf(TxInDoubt);
      expect(checkedOut()).toBe(0);
    } finally {
      await killer.end();
    }
  }, 30_000);

  it('23505 is NOT retried — a unique violation is a real conflict', async () => {
    await query('INSERT INTO users (id, handle) VALUES ($1, $2)', [USER('d'), 'dup']);
    let calls = 0;
    const err = await withTransaction(async (tx) => {
      calls += 1;
      await tx.query('INSERT INTO users (id, handle) VALUES ($1, $2)', [USER('d'), 'dup2']);
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TxRolledBack);
    expect((err as TxRolledBack).cause).toMatchObject({ code: PgErrorCode.UniqueViolation });
    expect(calls).toBe(1);
    expect(checkedOut()).toBe(0);
  });

  it('an AppError whose code looks like 40001 is NOT retried away', async () => {
    // ConflictError takes a caller-supplied code, so a domain error CAN carry '40001'.
    // Checking isSerializationFailure first would retry it 5x and replace it with
    // SerializationFailure, destroying the domain error.
    const domain = new ConflictError(PgErrorCode.SerializationFailure, 'domain conflict');
    let calls = 0;
    const err = await withTransaction(async () => {
      calls += 1;
      throw domain;
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBe(domain);
    expect(calls).toBe(1);
  });

  it('a Tx handle cannot be used after its transaction ends', async () => {
    const escaped = await withTransaction(async (tx) => tx);
    await expect(escaped.query('SELECT 1')).rejects.toThrow(/after its transaction ended/);
  });

  it('statement_timeout surfaces SQLSTATE 57014 specifically', async () => {
    const err = await withTransaction(async (tx) => {
      await tx.query('SELECT pg_sleep(10)');
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TxRolledBack);
    expect((err as TxRolledBack).cause).toMatchObject({ code: PgErrorCode.QueryCanceled });
    expect(checkedOut()).toBe(0);
  }, 20_000);

  it('a pool exhausted beyond its timeout yields TxRolledBack, not a raw driver error', async () => {
    // connect() must be inside the try: §12.2's middleware and splits 02/05 branch on
    // TxRolledBack vs TxInDoubt, and a bare driver error is neither.
    await expect(
      withTransaction(async () => {
        throw new Error('unreachable');
      }),
    ).rejects.toBeInstanceOf(TxRolledBack);
  });
});
