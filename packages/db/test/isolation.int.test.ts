import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import { withTransaction } from '../src/index.ts';

/**
 * `Tx.isolation` exists so split 02's `postEntries` can refuse to run outside SERIALIZABLE
 * without paying a `SHOW transaction_isolation` round trip on every posting.
 *
 * That only works if the field is TRUE. A field derived from the options object but never
 * checked against the database would be worse than no field at all — it would make a wrong
 * answer look authoritative. So each case asserts the field against Postgres' own view of
 * the transaction it is running in.
 */
describe('Tx.isolation reports the transaction it actually opened', () => {
  useTestSchema();

  it('is "serializable" when the caller asked for it', async () => {
    const seen = await withTransaction(
      async (tx) => {
        const { rows } = await tx.query<{ transaction_isolation: string }>(
          'SHOW transaction_isolation',
        );
        return { field: tx.isolation, actual: rows[0]?.transaction_isolation };
      },
      { isolation: 'serializable' },
    );

    expect(seen.field).toBe('serializable');
    expect(seen.actual).toBe('serializable');
  });

  it('is "read committed" by default, matching the bare BEGIN', async () => {
    const seen = await withTransaction(async (tx) => {
      const { rows } = await tx.query<{ transaction_isolation: string }>(
        'SHOW transaction_isolation',
      );
      return { field: tx.isolation, actual: rows[0]?.transaction_isolation };
    });

    expect(seen.field).toBe('read committed');
    expect(seen.actual).toBe('read committed');
  });

  it('survives a retry with the same value', async () => {
    // `fn` may run more than once, and each attempt gets a fresh connection and a fresh
    // BEGIN. An isolation captured once outside the retry loop would be right by accident.
    const levels: string[] = [];
    let attempts = 0;

    await withTransaction(
      async (tx) => {
        attempts += 1;
        levels.push(tx.isolation);
        if (attempts === 1) {
          // 40001 is retryable, so this drives a genuine second attempt.
          const err = new Error('forced') as Error & { code: string };
          err.code = '40001';
          throw err;
        }
      },
      { isolation: 'serializable' },
    );

    expect(attempts).toBe(2);
    expect(levels).toEqual(['serializable', 'serializable']);
  });
});
