/**
 * Split 03 Stage A — the schema is the first line of defence and it is tested as shipped
 * behaviour, not as documentation: constraints reject, triggers raise, partitions exist.
 */
import { describe, expect, it } from 'vitest';
import { newId } from '@app/core';
import { useTestSchema } from '@app/test-support';

const db = useTestSchema();

async function insertProfile(
  subjectId: string,
  subjectType: 'user' | 'merchant' = 'user',
): Promise<void> {
  await db.pool.query(
    `INSERT INTO kyc_profiles (subject_id, subject_type) VALUES ($1, $2)`,
    [subjectId, subjectType],
  );
}

describe('kyc_profiles', () => {
  it('rejects a user profile whose id is not usr_*', async () => {
    await expect(insertProfile(newId('kyd'), 'user')).rejects.toThrow(/kyc_profiles_prefix/);
  });

  it('rejects a merchant profile whose id is not mer_*', async () => {
    await expect(insertProfile(newId('usr'), 'merchant')).rejects.toThrow(/kyc_profiles_prefix/);
  });

  it('rejects attempt outside 1..3', async () => {
    const id = newId('usr');
    await insertProfile(id);
    await expect(
      db.pool.query(`UPDATE kyc_profiles SET attempt = 4 WHERE subject_id = $1`, [id]),
    ).rejects.toThrow(/kyc_profiles_attempt/);
  });

  it('rejects approved without a screened_list_version', async () => {
    const id = newId('usr');
    await insertProfile(id);
    await expect(
      db.pool.query(
        `UPDATE kyc_profiles SET status = 'approved', decided_at = now() WHERE subject_id = $1`,
        [id],
      ),
    ).rejects.toThrow(/kyc_profiles_screened/);
  });

  it('rejects a terminal status without decided_at', async () => {
    const id = newId('usr');
    await insertProfile(id);
    await expect(
      db.pool.query(`UPDATE kyc_profiles SET status = 'rejected' WHERE subject_id = $1`, [id]),
    ).rejects.toThrow(/kyc_profiles_decided/);
  });

  it('enforces one profile per (provider_name, provider_ref)', async () => {
    const a = newId('usr');
    const b = newId('usr');
    await insertProfile(a);
    await insertProfile(b);
    const bind = (subject: string) =>
      db.pool.query(
        `UPDATE kyc_profiles SET provider_name = 'sim', provider_ref = 'ref-1' WHERE subject_id = $1`,
        [subject],
      );
    await bind(a);
    await expect(bind(b)).rejects.toThrow(/kyc_profiles_provider_ref_key/);
  });
});

describe('kyc_status_history is append-only', () => {
  it('rejects UPDATE and DELETE via trigger', async () => {
    const id = newId('usr');
    await insertProfile(id);
    await db.pool.query(
      `INSERT INTO kyc_status_history (subject_id, to_status, event, actor_type, correlation_id)
       VALUES ($1, 'unverified', 'profile.created', 'system', 'req_test')`,
      [id],
    );
    await expect(
      db.pool.query(`UPDATE kyc_status_history SET event = 'x' WHERE subject_id = $1`, [id]),
    ).rejects.toThrow(/append-only/);
    await expect(
      db.pool.query(`DELETE FROM kyc_status_history WHERE subject_id = $1`, [id]),
    ).rejects.toThrow(/append-only/);
  });
});

describe('kyc_cip_records envelope shape', () => {
  it('rejects wrong iv/tag/fingerprint lengths', async () => {
    const id = newId('usr');
    await insertProfile(id);
    const insert = (iv: number, tag: number, fp: number) =>
      db.pool.query(
        `INSERT INTO kyc_cip_records
           (subject_id, attempt, kms_key_id, dek_wrapped, iv, auth_tag, ciphertext,
            gov_id_fingerprint, name_fingerprint)
         VALUES ($1, 1, 'k', '\\x00', $2, $3, '\\x00', $4, $5)`,
        [
          id,
          Buffer.alloc(iv),
          Buffer.alloc(tag),
          Buffer.alloc(fp),
          Buffer.alloc(32),
        ],
      );
    await expect(insert(11, 16, 32)).rejects.toThrow(/kyc_cip_iv_len/);
    await expect(insert(12, 15, 32)).rejects.toThrow(/kyc_cip_tag_len/);
    await expect(insert(12, 16, 31)).rejects.toThrow(/kyc_cip_fp_len/);
    await expect(insert(12, 16, 32)).resolves.toBeDefined();
  });

  it('rejects a second live row with the same gov_id_fingerprint across subjects', async () => {
    const a = newId('usr');
    const b = newId('usr');
    await insertProfile(a);
    await insertProfile(b);
    const fp = Buffer.alloc(32, 7);
    const insert = (subject: string) =>
      db.pool.query(
        `INSERT INTO kyc_cip_records
           (subject_id, attempt, kms_key_id, dek_wrapped, iv, auth_tag, ciphertext,
            gov_id_fingerprint, name_fingerprint)
         VALUES ($1, 1, 'k', '\\x00', $2, $3, '\\x00', $4, $5)`,
        [subject, Buffer.alloc(12), Buffer.alloc(16), fp, Buffer.alloc(32)],
      );
    await insert(a);
    await expect(insert(b)).rejects.toThrow(/kyc_cip_gov_id_unique/);
    // Superseding the live row frees the fingerprint.
    await db.pool.query(
      `UPDATE kyc_cip_records SET superseded_at = now() WHERE subject_id = $1`,
      [a],
    );
    await expect(insert(b)).resolves.toBeDefined();
  });
});

describe('kyc_documents', () => {
  it('one live slot per (subject, attempt, docType); abandoned rows free it', async () => {
    const id = newId('usr');
    await insertProfile(id);
    const insert = (docId: string) =>
      db.pool.query(
        `INSERT INTO kyc_documents
           (id, subject_id, attempt, doc_type, s3_bucket, s3_key, content_type, upload_expires_at)
         VALUES ($1, $2, 1, 'selfie', 'b', $1, 'image/png', now() + interval '15 minutes')`,
        [docId, id],
      );
    await insert(newId('kyd'));
    await expect(insert(newId('kyd'))).rejects.toThrow(/kyc_doc_slot_uniq/);
    await db.pool.query(
      `UPDATE kyc_documents SET state = 'abandoned' WHERE subject_id = $1`,
      [id],
    );
    await expect(insert(newId('kyd'))).resolves.toBeDefined();
  });

  it('uploaded state requires uploaded_at and sha256, and vice versa', async () => {
    const id = newId('usr');
    await insertProfile(id);
    const docId = newId('kyd');
    await db.pool.query(
      `INSERT INTO kyc_documents
         (id, subject_id, attempt, doc_type, s3_bucket, s3_key, content_type, upload_expires_at)
       VALUES ($1, $2, 1, 'selfie', 'b', $1, 'image/png', now())`,
      [docId, id],
    );
    await expect(
      db.pool.query(`UPDATE kyc_documents SET state = 'uploaded' WHERE id = $1`, [docId]),
    ).rejects.toThrow(/kyc_doc_uploaded/);
    await expect(
      db.pool.query(
        `UPDATE kyc_documents SET uploaded_at = now(), sha256 = '\\x00' WHERE id = $1`,
        [docId],
      ),
    ).rejects.toThrow(/kyc_doc_uploaded/);
  });
});

describe('kyc_reviews and votes', () => {
  it('sanctions reviews demand two approvals; the vote PK is the four-eyes rule', async () => {
    const id = newId('usr');
    await insertProfile(id);
    await expect(
      db.pool.query(
        `INSERT INTO kyc_reviews (id, subject_id, kind, required_approvals, sla_due_at)
         VALUES ($1, $2, 'sanctions_hit', 1, now())`,
        [newId('kyr'), id],
      ),
    ).rejects.toThrow(/kyc_review_sanctions/);

    const reviewId = newId('kyr');
    await db.pool.query(
      `INSERT INTO kyc_reviews (id, subject_id, kind, required_approvals, sla_due_at)
       VALUES ($1, $2, 'sanctions_hit', 2, now())`,
      [reviewId, id],
    );
    await db.pool.query(
      `INSERT INTO kyc_review_votes (review_id, agent_id, vote) VALUES ($1, 'agent-1', 'approve')`,
      [reviewId],
    );
    await expect(
      db.pool.query(
        `INSERT INTO kyc_review_votes (review_id, agent_id, vote) VALUES ($1, 'agent-1', 'approve')`,
        [reviewId],
      ),
    ).rejects.toThrow(/kyc_review_votes_pkey/);
  });

  it('at most one open review per subject', async () => {
    const id = newId('usr');
    await insertProfile(id);
    const insert = () =>
      db.pool.query(
        `INSERT INTO kyc_reviews (id, subject_id, kind, required_approvals, sla_due_at)
         VALUES ($1, $2, 'provider_pend', 1, now())`,
        [newId('kyr'), id],
      );
    await insert();
    await expect(insert()).rejects.toThrow(/kyc_review_one_open_idx/);
  });
});

describe('sanctions_screenings', () => {
  it('a movement row requires ref_id; a non-clear row requires the match columns', async () => {
    const base = `INSERT INTO sanctions_screenings
        (id, context, counterparty_kind, query_fingerprint, list_version, decision,
         latency_ms, screener_name, created_at`;
    await expect(
      db.pool.query(
        `${base}) VALUES ($1, 'movement', 'user', $2, 'v1', 'clear', 1, 'sim', now())`,
        [newId('scr'), Buffer.alloc(32)],
      ),
    ).rejects.toThrow(/sanctions_movement/);
    await expect(
      db.pool.query(
        `${base}) VALUES ($1, 'onboarding', 'user', $2, 'v1', 'hit', 1, 'sim', now())`,
        [newId('scr'), Buffer.alloc(32)],
      ),
    ).rejects.toThrow(/sanctions_matched/);
  });

  it('has monthly partitions with 4 months of runway and no DEFAULT partition', async () => {
    const { rows } = await db.pool.query<{ relname: string }>(
      `SELECT c.relname FROM pg_inherits i
         JOIN pg_class c ON c.oid = i.inhrelid
         JOIN pg_class p ON p.oid = i.inhparent
        WHERE p.relname = 'sanctions_screenings'
          AND p.relnamespace = current_schema()::regnamespace`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(4);
    const { rows: defaults } = await db.pool.query(
      `SELECT 1 FROM pg_partitioned_table pt
         JOIN pg_class p ON p.oid = pt.partrelid
        WHERE p.relname = 'sanctions_screenings' AND pt.partdefid <> 0
          AND p.relnamespace = current_schema()::regnamespace`,
    );
    expect(defaults).toHaveLength(0);
  });
});

describe('users.email (plan D2)', () => {
  it('accepts a plausible email and rejects garbage', async () => {
    const id = newId('usr');
    await db.pool.query(
      `INSERT INTO users (id, handle, email) VALUES ($1, $2, 'a@b.co')`,
      [id, `h${id.slice(4, 14)}`],
    );
    await expect(
      db.pool.query(`UPDATE users SET email = 'not-an-email' WHERE id = $1`, [id]),
    ).rejects.toThrow(/users_email_shape/);
  });
});

/**
 * §3's schema test, mirroring 04's no-PAN shape: every TEXT-ish column across 03's tables
 * appears in a declared non-PII allow-list. A name, DOB, address or government ID can only
 * be reached through `ciphertext BYTEA`. Derived from information_schema, so a column added
 * without a decision here fails the build.
 */
describe('non-PII allow-list', () => {
  const TABLES = [
    'kyc_profiles',
    'kyc_cip_records',
    'kyb_beneficial_owners',
    'kyc_documents',
    'kyc_status_history',
    'kyc_reviews',
    'kyc_review_votes',
    'sanctions_screenings',
    'aml_cases',
    'sanctions_list_versions',
  ];

  const ALLOWED: Record<string, readonly string[]> = {
    kyc_profiles: ['subject_id', 'status_reason', 'provider_name', 'provider_ref', 'screened_list_version'],
    kyc_cip_records: ['subject_id', 'kms_key_id'],
    kyb_beneficial_owners: ['id', 'merchant_id', 'role', 'kms_key_id'],
    kyc_documents: ['id', 'subject_id', 's3_bucket', 's3_key', 'content_type'],
    kyc_status_history: ['subject_id', 'event', 'actor_id', 'reason_code', 'review_id', 'screening_id', 'correlation_id'],
    kyc_reviews: ['id', 'subject_id', 'screening_id'],
    // `note` is agent-authored free text about a case, never subject-supplied identity data;
    // it is fenced from logs/events by the §6.3 denylist and asserted by the log canary.
    kyc_review_votes: ['review_id', 'agent_id', 'note'],
    sanctions_screenings: ['id', 'subject_id', 'counterparty_kind', 'counterparty_ref', 'list_version', 'matched_list', 'matched_entry_id', 'ref_id', 'screener_name'],
    aml_cases: ['id', 'subject_id', 'trigger', 'screening_id', 'closed_by'],
    sanctions_list_versions: ['version', 'source'],
  };

  it('every text column is on the allow-list', async () => {
    const { rows } = await db.pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = ANY($1)
          AND data_type IN ('text', 'character varying', 'character')`,
      [TABLES],
    );
    // Vacuity guard (02 Stage A lesson): a broken query must not pass an empty loop.
    expect(rows.length).toBeGreaterThan(20);
    const offenders = rows.filter(
      (r) => !(ALLOWED[r.table_name] ?? []).includes(r.column_name),
    );
    expect(offenders, JSON.stringify(offenders)).toHaveLength(0);
  });
});
