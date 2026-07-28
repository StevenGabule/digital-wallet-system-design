/**
 * COMPILE FIXTURE — not a runtime test (the filename deliberately does not match vitest's
 * `*.test.ts` glob). `tsc --noEmit`, which `npm run typecheck` and therefore `npm run verify`
 * run, fails if either `@ts-expect-error` below ever stops being an error.
 *
 * The compiler IS the enforcement mechanism for "events only via enqueueEvent(tx, …) inside
 * withTransaction": `@app/db` exports the `Tx` type but neither its brand symbol nor any
 * constructor, so nothing outside `withTransaction` can produce one.
 */
import { getPool } from '@app/db';
import { enqueueEvent } from '../src/index.ts';

const e = { type: 'wallet.created', aggregateId: 'wal_1', payload: {} };

export async function neverCalled(): Promise<void> {
  // @ts-expect-error a Pool is not a Tx
  await enqueueEvent(getPool(), e);

  const client = await getPool().connect();
  // @ts-expect-error a PoolClient is not a Tx
  await enqueueEvent(client, e);

  // @ts-expect-error a hand-rolled object cannot forge the brand
  await enqueueEvent({ attempt: 1, query: async () => ({ rows: [] }) }, e);
}
