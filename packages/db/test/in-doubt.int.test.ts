import { getConfig } from '@app/config';
import { useTestSchema } from '@app/test-support';
import pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { getPool, query, TxInDoubt, withTransaction } from '../src/index.ts';

/**
 * The deterministic §S17 mechanism — no fault injection, no mocks.
 *
 * A DEFERRABLE INITIALLY DEFERRED constraint trigger fires during COMMIT, so a pg_sleep in
 * its function puts the backend provably *inside* COMMIT for a full second. Terminating it
 * from a second connection during that window is the only way to observe the genuine
 * "commit outcome unknown" state.
 */
describe('TxInDoubt', () => {
  const db = useTestSchema();

  beforeAll(async () => {
    await query(`CREATE TABLE slow_commit (id INT PRIMARY KEY)`);
    await query(`
      CREATE FUNCTION slow_commit_trigger() RETURNS trigger AS $$
      BEGIN
        PERFORM pg_sleep(1);
        RETURN NULL;
      END;
      $$ LANGUAGE plpgsql`);
    await query(`
      CREATE CONSTRAINT TRIGGER slow_commit_check
        AFTER INSERT ON slow_commit
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION slow_commit_trigger()`);
  });

  it('a connection killed DURING COMMIT yields TxInDoubt, not TxRolledBack, with no retry', async () => {
    let calls = 0;
    let backendPid = 0;
    const killer = new pg.Pool({
      connectionString: getConfig().databaseUrl,
      max: 1,
      options: `-c search_path=${db.schema},public`,
    });

    try {
      // Settled into a value immediately: creating the promise and attaching the handler
      // only after the polling loop below leaves it briefly unhandled, which Node reports
      // (PromiseRejectionHandledWarning) and vitest surfaces as a spurious error.
      const tx = withTransaction(async (t) => {
        calls += 1;
        // Capture the exact backend rather than pattern-matching pg_stat_activity: the
        // killer's own query text contains 'slow_commit', so a LIKE would match itself.
        const { rows } = await t.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        backendPid = rows[0]?.pid ?? 0;
        await t.query('INSERT INTO slow_commit (id) VALUES (1)');
        // Returning triggers COMMIT; the deferred trigger then sleeps 1 s inside it.
      }).then(
        () => undefined,
        (e: unknown) => e,
      );

      // Wait until that backend is provably executing COMMIT, then kill it mid-flight.
      const deadline = Date.now() + 5_000;
      let inCommit = false;
      while (Date.now() < deadline && !inCommit) {
        const { rows } = await killer.query<{ query: string; state: string }>(
          `SELECT query, state FROM pg_stat_activity WHERE pid = $1`,
          [backendPid],
        );
        inCommit = rows[0]?.query === 'COMMIT' && rows[0]?.state === 'active';
        if (!inCommit) await new Promise((r) => setTimeout(r, 20));
      }
      expect(inCommit, 'never observed the backend inside COMMIT').toBe(true);

      await killer.query('SELECT pg_terminate_backend($1)', [backendPid]);

      const err = await tx;

      expect(err, 'the transaction should not have succeeded').toBeDefined();
      expect(err).toBeInstanceOf(TxInDoubt);
      // No retry: the outcome is unknown, so re-running could double-apply.
      expect(calls).toBe(1);
      // The in-doubt path is the likeliest place for a double-release regression.
      const pool = getPool();
      expect(pool.totalCount - pool.idleCount).toBe(0);
      expect(pool.waitingCount).toBe(0);
    } finally {
      await killer.end();
    }
  }, 30_000);
});
