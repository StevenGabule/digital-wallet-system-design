import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';
import { NestedTransactionError, withTransaction } from '../src/index.ts';

describe('withTransaction nesting', () => {
  useTestSchema();

  it('throws NestedTransactionError inside a callback', async () => {
    // A silent join would make the retry loop re-run only the inner half of the work.
    await expect(
      withTransaction(async () => {
        await withTransaction(async () => 1);
      }),
    ).rejects.toBeInstanceOf(NestedTransactionError);
  });

  it('nesting detection survives await boundaries', async () => {
    await expect(
      withTransaction(async () => {
        await new Promise((r) => setTimeout(r, 5));
        await withTransaction(async () => 1);
      }),
    ).rejects.toBeInstanceOf(NestedTransactionError);
  });

  it('a sequential second transaction is fine', async () => {
    await withTransaction(async (tx) => tx.query('SELECT 1'));
    await expect(withTransaction(async (tx) => tx.attempt)).resolves.toBe(1);
  });
});
