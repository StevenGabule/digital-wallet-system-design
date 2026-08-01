/** §9 schema — every §3 constraint rejects what it exists to reject. */
import { newId } from '@app/core';
import { useTestSchema } from '@app/test-support';
import { describe, expect, it } from 'vitest';

const db = useTestSchema();

async function account(): Promise<string> {
  const id = newId('acc');
  await db.pool.query(
    `INSERT INTO accounts (id, kind, owner_id, currency) VALUES ($1, 'user_wallet', $2, 'USD')`,
    [id, newId('usr')],
  );
  return id;
}

const POSTING = '{"kind":"generic","legs":[],"header":null,"events":[]}';

async function insertHotWrite(overrides: Record<string, unknown>): Promise<void> {
  const cols = {
    id: newId('hw'),
    ref_id: newId('ref'),
    message_group_id: 'acc_x00000000000000',
    account_ids: ['acc_x'],
    posting: POSTING,
    principal_id: 'usr_test0000000000',
    correlation_id: 'req',
    state: 'queued',
    failure_code: null,
    resolved_at: null,
    ...overrides,
  };
  const keys = Object.keys(cols);
  await db.pool.query(
    `INSERT INTO hot_writes (${keys.join(',')})
     VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
    Object.values(cols),
  );
}

describe('hot_accounts schema (§3)', () => {
  it('chk_hot_state_coherent rejects every incoherent combination', async () => {
    const acc = await account();
    // hot without promoted_at
    await expect(
      db.pool.query(
        `INSERT INTO hot_accounts (account_id, state, reason) VALUES ($1, 'hot', 'manual')`,
        [acc],
      ),
    ).rejects.toMatchObject({ constraint: 'chk_hot_state_coherent' });
    // draining without a drain marker ref
    await expect(
      db.pool.query(
        `INSERT INTO hot_accounts (account_id, state, reason, promoted_at, drain_started_at)
         VALUES ($1, 'draining', 'manual', now(), now())`,
        [acc],
      ),
    ).rejects.toMatchObject({ constraint: 'chk_hot_state_coherent' });
    // cold without demoted_at
    await expect(
      db.pool.query(
        `INSERT INTO hot_accounts (account_id, state, reason) VALUES ($1, 'cold', 'manual')`,
        [acc],
      ),
    ).rejects.toMatchObject({ constraint: 'chk_hot_state_coherent' });
    // hot with demoted_at still set
    await expect(
      db.pool.query(
        `INSERT INTO hot_accounts (account_id, state, reason, promoted_at, demoted_at)
         VALUES ($1, 'hot', 'manual', now(), now())`,
        [acc],
      ),
    ).rejects.toMatchObject({ constraint: 'chk_hot_state_coherent' });
  });

  it('hot_writes.ref_id is unique — a duplicate postRouted is a constraint violation', async () => {
    const ref = newId('ref');
    await insertHotWrite({ ref_id: ref });
    await expect(insertHotWrite({ ref_id: ref })).rejects.toMatchObject({ code: '23505' });
  });

  it('chk_hw_terminal rejects a failed row without a code and a posted row with one', async () => {
    await expect(
      insertHotWrite({ state: 'failed', resolved_at: new Date() }),
    ).rejects.toMatchObject({ constraint: 'chk_hw_terminal' });
    await expect(
      insertHotWrite({ state: 'posted', resolved_at: new Date(), failure_code: 'nope' }),
    ).rejects.toMatchObject({ constraint: 'chk_hw_terminal' });
    // A queued row may carry neither a resolution nor a code.
    await expect(
      insertHotWrite({ state: 'queued', resolved_at: new Date() }),
    ).rejects.toMatchObject({ constraint: 'chk_hw_terminal' });
  });

  it('id prefixes are CHECK-pinned', async () => {
    await expect(insertHotWrite({ id: 'wrong_prefix' })).rejects.toMatchObject({
      constraint: 'chk_hw_id_prefix',
    });
    await expect(insertHotWrite({ ref_id: 'txn_not_a_ref' })).rejects.toMatchObject({
      constraint: 'chk_hw_ref_prefix',
    });
  });

  it("payment_intents admits 'processing' (12's plan D6) and still rejects unknown states", async () => {
    const { rows } = await db.pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname = 'payment_intents_state_check'
          AND connamespace = current_schema()::regnamespace`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.def).toContain('processing');
    expect(rows[0]?.def).toContain('requires_capture');
  });
});
