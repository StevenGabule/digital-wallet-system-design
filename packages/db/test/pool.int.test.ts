import { initConfig } from '@app/config';
import { useTestSchema } from '@app/test-support';
import { afterAll, describe, expect, it } from 'vitest';
import { closePool, query } from '../src/index.ts';

describe('the OID-20 BIGINT parser', () => {
  useTestSchema();

  it('returns a number, not a string', async () => {
    // outbox_events.seq is BIGINT and section 06 puts it on the wire (§12.6).
    const { rows } = await query<{ n: number }>('SELECT 42::bigint AS n');
    expect(rows[0]?.n).toBe(42);
    expect(typeof rows[0]?.n).toBe('number');
  });

  it('THROWS rather than silently losing precision above MAX_SAFE_INTEGER', async () => {
    // Money is integer cents. This is non-negotiable 1's enforcement at the driver boundary:
    // a silent Number() would return 9007199254740992 for this value.
    await expect(query('SELECT 9007199254740993::bigint AS n')).rejects.toThrow(
      /MAX_SAFE_INTEGER/,
    );
  });

  it('accepts the boundary exactly', async () => {
    const { rows } = await query<{ n: number }>('SELECT 9007199254740991::bigint AS n');
    expect(rows[0]?.n).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('leaves NUMERIC as a string', async () => {
    const { rows } = await query<{ n: string }>('SELECT 1.5::numeric AS n');
    expect(typeof rows[0]?.n).toBe('string');
  });

  it('is per-pool: the global pg.types registry is untouched', async () => {
    const pg = (await import('pg')).default;
    // If the parser had been installed with pg.types.setTypeParser it would have mutated the
    // shared module instance for every consumer in the monorepo.
    expect(pg.types.getTypeParser(20)('42')).toBe('42');
  });
});

describe('closePool', () => {
  afterAll(async () => {
    await closePool();
  });

  it('lets getPool rebuild from current config', async () => {
    await initConfig();
    await closePool();
    const { rows } = await query<{ ok: number }>('SELECT 1 AS ok');
    expect(rows[0]?.ok).toBe(1);
  });
});
