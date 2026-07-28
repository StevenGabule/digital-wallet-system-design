import { getConfig } from '@app/config';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import { getPool, SerializationFailure, withTransaction } from '../src/index.ts';

describe('retry exhaustion', () => {
  useTestSchema();

  it('raises SerializationFailure after exactly txMaxRetries attempts', async () => {
    // A REAL database error, not a mock: plpgsql raises 40001 on every attempt.
    const seen: number[] = [];
    const promise = withTransaction(async (tx) => {
      seen.push(tx.attempt);
      await tx.query(`DO $$ BEGIN RAISE EXCEPTION 'forced' USING ERRCODE = '40001'; END $$;`);
    });

    await expect(promise).rejects.toBeInstanceOf(SerializationFailure);

    const max = getConfig().db.txMaxRetries;
    expect(seen).toEqual(Array.from({ length: max }, (_, i) => i + 1));
  }, 30_000);

  it('carries the attempt count and a 503 write_conflict', async () => {
    try {
      await withTransaction(async (tx) => {
        await tx.query(`DO $$ BEGIN RAISE EXCEPTION 'forced' USING ERRCODE = '40001'; END $$;`);
      });
      expect.unreachable();
    } catch (e) {
      const err = e as SerializationFailure;
      expect(err.httpStatus).toBe(503);
      expect(err.code).toBe('write_conflict');
      expect(err.details).toEqual({ attempts: getConfig().db.txMaxRetries });
    }
  }, 30_000);

  it('drains back to idle — no connection leaked across the retries', async () => {
    const pool = getPool();
    await withTransaction(async (tx) => {
      await tx.query(`DO $$ BEGIN RAISE EXCEPTION 'forced' USING ERRCODE = '40001'; END $$;`);
    }).catch(() => undefined);
    expect(pool.waitingCount).toBe(0);
    expect(pool.totalCount - pool.idleCount).toBe(0);
  }, 30_000);
});
