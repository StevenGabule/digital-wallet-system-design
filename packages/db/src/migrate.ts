import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '@app/core';
import { MigrationChecksumMismatch } from './errors.ts';
import { getPool } from './pool.ts';

export interface MigrationResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

/**
 * Resolved from this module, not the cwd: every `useTestSchema()` suite calls
 * `migrate({ schema })` with no `dir`, and a service migrating at boot may run from
 * anywhere.
 */
const DEFAULT_DIR = fileURLToPath(new URL('../../../infra/migrations', import.meta.url));
const FILENAME_RE = /^\d{4}_.+\.sql$/;
const SCHEMA_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A migration file must not manage its own transaction: the runner already wraps each file
 * in BEGIN/COMMIT, and an embedded COMMIT would commit the runner's transaction early — the
 * `schema_migrations` INSERT could then fail while the file's DDL stayed applied, and the
 * runner's own COMMIT would degrade to a warning rather than an error.
 */
const TX_CONTROL_RE = /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK)\s*;/im;
/** plpgsql bodies are full of BEGIN/END; strip them before looking for SQL-level control. */
const DOLLAR_QUOTED_RE = /\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$/g;

function managesOwnTransaction(sql: string): boolean {
  return TX_CONTROL_RE.test(sql.replace(DOLLAR_QUOTED_RE, ''));
}

/**
 * Two-arg advisory lock, keyed on the target schema, so parallel test workers migrating
 * different schemas do not contend globally (§12.11).
 *
 * The spec's literal classid `4919170001` does not fit int4, and Postgres has no
 * `pg_advisory_lock(bigint, integer)` overload — it fails at runtime with
 * "function does not exist". `hashtext('wallet_migrations')` is a stable int4 that preserves
 * the intent without a magic number.
 */
const LOCK_CLASS_SQL = "hashtext('wallet_migrations')";

const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
    version     TEXT        PRIMARY KEY,
    checksum    TEXT        NOT NULL,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    duration_ms INTEGER     NOT NULL
)`;

function quoteIdent(schema: string): string {
  if (!SCHEMA_RE.test(schema)) throw new Error(`unsafe schema identifier: ${schema}`);
  return `"${schema}"`;
}

export async function migrate(
  opts: { readonly dir?: string; readonly schema?: string } = {},
): Promise<MigrationResult> {
  const dir = opts.dir ?? DEFAULT_DIR;
  const schema = opts.schema ?? 'public';

  const client = await getPool().connect();
  const onClientError = (err: Error): void => {
    log.error({ err }, 'postgres client error during migration');
  };
  client.on('error', onClientError);

  let lockKey: number | undefined;
  try {
    // `SET search_path TO "typo", public` SUCCEEDS: Postgres skips entries that do not
    // exist, so current_schema() falls through to `public` and every migration silently
    // creates money-adjacent tables in the shared schema while reporting success.
    const { rowCount } = await client.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [
      schema,
    ]);
    if (rowCount === 0) throw new Error(`schema "${schema}" does not exist`);

    await client.query(`SET search_path TO ${quoteIdent(schema)}, public`);
    // This connection only. Without it, a migration waiting on the advisory lock is killed
    // by the pool's statement_timeout and surfaces as 57014.
    await client.query('SET statement_timeout = 0');

    // Resolve the key ONCE. Recomputing `hashtext(current_schema)` at unlock time would use
    // a different key if any migration file changed search_path — pg_advisory_unlock then
    // returns false with only a WARNING, and the connection goes back to the pool still
    // holding a session-level lock that (with statement_timeout = 0) blocks forever.
    const keyRow = await client.query<{ cls: number; obj: number }>(
      `SELECT ${LOCK_CLASS_SQL} AS cls, hashtext(current_schema) AS obj`,
    );
    const cls = keyRow.rows[0]?.cls;
    const obj = keyRow.rows[0]?.obj;
    if (cls === undefined || obj === undefined) throw new Error('could not derive lock key');
    await client.query('SELECT pg_advisory_lock($1, $2)', [cls, obj]);
    lockKey = obj;

    await client.query(SCHEMA_MIGRATIONS_DDL);
    const { rows } = await client.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations',
    );
    const already = new Map(rows.map((r) => [r.version, r.checksum]));

    // Four-digit zero-padded prefixes make lexicographic order numeric order.
    const files = readdirSync(dir)
      .filter((f) => FILENAME_RE.test(f))
      .sort();

    const digests = new Map<string, { version: string; checksum: string; sql: string }>();
    for (const file of files) {
      const version = file.replace(/\.sql$/, '');
      // Checksums are over file BYTES; .gitattributes pins *.sql to LF so they are stable
      // across platforms.
      const bytes = readFileSync(join(dir, file));
      digests.set(file, {
        version,
        checksum: createHash('sha256').update(bytes).digest('hex'),
        sql: bytes.toString('utf8'),
      });
    }

    // Verify EVERY already-applied checksum before applying anything, so a tampered later
    // file cannot leave the schema half-migrated behind a newly applied earlier one.
    for (const { version, checksum } of digests.values()) {
      const previous = already.get(version);
      if (previous !== undefined && previous !== checksum) {
        throw new MigrationChecksumMismatch(version);
      }
    }

    const applied: string[] = [];
    const skipped: string[] = [];

    for (const file of files) {
      const entry = digests.get(file);
      /* c8 ignore next */
      if (entry === undefined) continue;
      const { version, checksum, sql } = entry;

      if (already.has(version)) {
        skipped.push(version);
        continue;
      }
      if (managesOwnTransaction(sql)) {
        throw new Error(
          `migration ${version} manages its own transaction; the runner already wraps each file`,
        );
      }

      // One transaction per file: Postgres DDL is transactional, so a failing migration
      // leaves no half-applied schema and no schema_migrations row — which is also what
      // makes the retry below safe: a failed attempt left nothing.
      //
      // The retry exists for ONE error: "tuple concurrently updated". Each worker migrates
      // its own schema, but GRANT-class DDL updates SHARED catalog tuples (role ACLs), and
      // the per-schema advisory lock deliberately does not serialize cross-schema runs — so
      // two workers' GRANTs can collide and Postgres surfaces it as this internal error
      // rather than a serialization failure. 0003 hardened CREATE ROLE for the same family;
      // this closes the GRANT arm. Bounded and jittered; anything else still throws on the
      // first attempt.
      const CATALOG_RACE_ATTEMPTS = 3;
      for (let attempt = 1; ; attempt += 1) {
        const startedAt = Date.now();
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query(
            'INSERT INTO schema_migrations (version, checksum, duration_ms) VALUES ($1, $2, $3)',
            [version, checksum, Date.now() - startedAt],
          );
          await client.query('COMMIT');
          break;
        } catch (e) {
          await client.query('ROLLBACK').catch(() => undefined);
          const isCatalogRace =
            e instanceof Error && e.message.includes('tuple concurrently updated');
          if (!isCatalogRace || attempt >= CATALOG_RACE_ATTEMPTS) throw e;
          await new Promise((r) => setTimeout(r, Math.random() * 50 * attempt));
        }
      }
      applied.push(version);
    }

    return { applied, skipped };
  } finally {
    if (lockKey !== undefined) {
      await client
        .query(`SELECT pg_advisory_unlock(${LOCK_CLASS_SQL}, $1)`, [lockKey])
        .catch(() => undefined);
    }
    // `SET` is SESSION-scoped, and this is a POOLED connection: without this, both
    // `statement_timeout = 0` and the migration's `search_path` ride the connection back
    // into the pool and silently reconfigure whoever gets it next. RESET ALL rather than two
    // hand-picked names, because a migration file may SET anything (role, lock_timeout,
    // timezone…). It restores the values from the startup packet — the Pool's own settings.
    await client.query('RESET ALL').catch(() => undefined);
    client.removeListener('error', onClientError);
    client.release();
  }
}
