import { useTestSchema } from '@app/test-support';
import { beforeEach, describe, expect, it } from 'vitest';
import { query, withTransaction } from '../src/index.ts';

const U = (n: string) => `usr_${n.padStart(16, '0')}`;

/**
 * A two-party rendezvous. Not a sleep and not a sequencing of the two withTransaction calls
 * — it only guarantees that both transactions have taken their SIReadLocks before either
 * writes, which is what makes the dangerous structure (and therefore the 40001) reliable
 * rather than timing-dependent. It is a no-op on retries, so the retry path is unhindered.
 */
function rendezvous(parties: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let open = false;
  return async () => {
    if (open) return;
    arrived += 1;
    if (arrived >= parties) {
      open = true;
      release();
      return;
    }
    // Bounded: if the other party fails before reaching the gate, the survivor must not
    // await forever and die at the suite timeout with an uninformative message.
    await Promise.race([
      gate,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error('rendezvous timed out: the other party never arrived')), 5_000),
      ),
    ]);
  };
}

describe('serializable retry', () => {
  useTestSchema();

  beforeEach(async () => {
    await query('INSERT INTO users (id, handle) VALUES ($1, $2), ($3, $4)', [
      U('a'),
      'aaa',
      U('b'),
      'bbb',
    ]);
  });

  it('two crossing serializable transactions both succeed, at least one retried', async () => {
    // Classic write-skew shape: each reads both rows, then writes the one the other read.
    // Under SERIALIZABLE that is an rw-antidependency cycle; one transaction is aborted with
    // 40001 and must be retried transparently by withTransaction.
    const attempts: number[] = [];
    const meet = rendezvous(2);

    const cross = (readFirst: string, writeTarget: string) =>
      withTransaction(
        async (tx) => {
          attempts.push(tx.attempt);
          await tx.query('SELECT handle FROM users WHERE id = $1', [readFirst]);
          await tx.query('SELECT handle FROM users WHERE id = $1', [writeTarget]);
          await meet();
          await tx.query('UPDATE users SET handle = $2 WHERE id = $1', [
            writeTarget,
            `${writeTarget.slice(-1)}_touched`,
          ]);
          return tx.attempt;
        },
        { isolation: 'serializable' },
      );

    const [one, two] = await Promise.all([cross(U('a'), U('b')), cross(U('b'), U('a'))]);

    // Both returned, and at least one of them ran more than once.
    expect(Math.max(one, two)).toBeGreaterThan(1);
    expect(attempts.filter((a) => a > 1).length).toBeGreaterThan(0);

    const { rows } = await query<{ id: string; handle: string }>(
      'SELECT id, handle FROM users ORDER BY id',
    );
    // Final state reflects BOTH writes.
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.handle.endsWith('_touched'))).toBe(true);
  }, 30_000);
});
