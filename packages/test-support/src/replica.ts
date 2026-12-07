import type { Pool } from 'pg';

/**
 * Run one statement with ordinary triggers OFF for that statement's transaction on ONE
 * connection (`SET LOCAL session_replication_role = replica`). It is how a test plays the
 * out-of-band superuser: tampering with an audit record past its no-update guard, or
 * writing a row the chain trigger would otherwise renumber.
 *
 * Never use `ALTER TABLE … DISABLE TRIGGER` on a table outside the suite's own schema
 * (the `audit` schema is GLOBAL). That switches the trigger off for every suite running in
 * parallel. With `ledger_mutations_chain` off, each concurrent posting's audit appends all
 * land at chain_seq 0, collide with one another, and exhaust their retries. Split 14's
 * verify run failed an unrelated hot-accounts suite exactly that way.
 */
export async function asReplicaSession(pool: Pool, sql: string, params: unknown[] = []): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(sql, params);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}
