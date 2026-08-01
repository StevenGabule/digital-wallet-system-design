/**
 * The privileged access paths, in 10's SET LOCAL ROLE shape. Every query 13 issues runs
 * under the role whose grants §3.2/§3.4 name — never the session superuser masking a
 * missing grant. NOLOGIN roles, dedicated connections, transaction-scoped role.
 */
import { getPool } from '@app/db';
import type { QueryResult, QueryResultRow } from 'pg';

async function roleQuery<R extends QueryResultRow>(
  role: 'wallet_ops' | 'wallet_audit_reader',
  text: string,
  params: readonly unknown[],
): Promise<QueryResult<R>> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    const res = await client.query<R>(text, params as unknown[]);
    await client.query('COMMIT');
    return res;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** One statement as wallet_ops. */
export function opsQuery<R extends QueryResultRow = QueryResultRow>(
  text: string,
  params: readonly unknown[] = [],
): Promise<QueryResult<R>> {
  return roleQuery<R>('wallet_ops', text, params);
}

/** One statement as wallet_audit_reader. */
export function auditReaderQuery<R extends QueryResultRow = QueryResultRow>(
  text: string,
  params: readonly unknown[] = [],
): Promise<QueryResult<R>> {
  return roleQuery<R>('wallet_audit_reader', text, params);
}
