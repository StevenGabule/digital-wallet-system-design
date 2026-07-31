import { newId, runWithContext } from '@app/core';
import type { TestDb } from '@app/test-support';
import type { KycStatus, KycSubjectType } from '../src/types.ts';

/** Seed a profile at an arbitrary status, satisfying every CHECK on the way. */
export async function seedProfile(
  db: TestDb,
  opts: { status?: KycStatus; subjectType?: KycSubjectType; attempt?: number; statusReason?: string } = {},
): Promise<string> {
  const subjectType = opts.subjectType ?? 'user';
  const id = newId(subjectType === 'user' ? 'usr' : 'mer');
  const status = opts.status ?? 'unverified';
  const decided = ['approved', 'rejected', 'suspended'].includes(status) ? 'now()' : 'NULL';
  const listVersion = status === 'approved' || status === 'suspended' ? `'v-seed'` : 'NULL';
  await db.pool.query(
    `INSERT INTO kyc_profiles
       (subject_id, subject_type, status, status_reason, attempt, decided_at, screened_list_version)
     VALUES ($1, $2, $3, $4, $5, ${decided}, ${listVersion})`,
    [id, subjectType, status, opts.statusReason ?? null, opts.attempt ?? 1],
  );
  return id;
}

/** Every transition needs ambient RequestContext for the history row and the outbox. */
export function ctx<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext(
    { correlationId: `req_${newId('evt').slice(4)}`, requestId: newId('evt') },
    fn,
  );
}

export async function historyOf(
  db: TestDb,
  subjectId: string,
): Promise<{ from_status: string | null; to_status: string; event: string }[]> {
  const { rows } = await db.pool.query<{
    from_status: string | null;
    to_status: string;
    event: string;
  }>(
    `SELECT from_status, to_status, event FROM kyc_status_history
      WHERE subject_id = $1 ORDER BY id`,
    [subjectId],
  );
  return rows;
}

export async function outboxEventsFor(
  db: TestDb,
  aggregateId: string,
): Promise<{ type: string; payload: Record<string, unknown> }[]> {
  const { rows } = await db.pool.query<{ type: string; payload: Record<string, unknown> }>(
    `SELECT type, payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY created_at, event_id`,
    [aggregateId],
  );
  return rows;
}
