/**
 * §8's concurrency claims, proven with `Promise.all` — genuinely concurrent, never
 * sequential calls in a suggestive order (non-negotiable 4).
 */
import { describe, expect, it } from 'vitest';
import { newId } from '@app/core';
import { withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { applyTransition } from '../src/transitions.ts';
import { requireKycApproved } from '../src/gate.ts';
import { suspendSubject } from '../src/lifecycle.ts';
import { InvalidKycTransitionError, KycNotApprovedError } from '../src/errors.ts';
import { ctx, historyOf, outboxEventsFor, seedProfile } from './helpers.ts';

const db = useTestSchema();

const agent = { userId: newId('usr'), scopes: [] as never[] };

describe('concurrent transitions', () => {
  it('concurrent approve and reject from pending: exactly one applies, single chain', async () => {
    const id = await seedProfile(db, { status: 'pending' });
    const race = await Promise.all(
      (
        [
          ['provider.approved', { screenedListVersion: 'v-test' }],
          ['provider.rejected', {}],
        ] as const
      ).map(([event, set]) =>
        ctx(() =>
          withTransaction(
            (tx) => applyTransition(tx, { subjectId: id, event, actorType: 'provider', set }),
            { isolation: 'serializable' },
          ),
        ).then(
          () => 'applied' as const,
          (e: unknown) => e,
        ),
      ),
    );
    const applied = race.filter((r) => r === 'applied');
    const refused = race.filter((r) => r instanceof InvalidKycTransitionError);
    expect(applied).toHaveLength(1);
    expect(refused).toHaveLength(1);
    const history = await historyOf(db, id);
    expect(history).toHaveLength(1);
    expect(history[0]?.from_status).toBe('pending');
  });

  it('two identical concurrent approvals apply once: one history row, one event', async () => {
    const id = await seedProfile(db, { status: 'pending' });
    const results = await Promise.all(
      [0, 1].map(() =>
        ctx(() =>
          withTransaction(
            (tx) =>
              applyTransition(tx, {
                subjectId: id,
                event: 'provider.approved',
                actorType: 'provider',
                set: { screenedListVersion: 'v-test' },
              }),
            { isolation: 'serializable' },
          ),
        ).then(
          () => 'applied' as const,
          (e: unknown) => e,
        ),
      ),
    );
    expect(results.filter((r) => r === 'applied')).toHaveLength(1);
    expect(await historyOf(db, id)).toHaveLength(1);
    expect((await outboxEventsFor(db, id)).filter((e) => e.type === 'kyc.approved')).toHaveLength(1);
  });

  it('gate inside a SERIALIZABLE transaction serializes against suspend (marker table)', async () => {
    await db.pool.query(`CREATE TABLE IF NOT EXISTS gate_markers (subject_id text NOT NULL)`);
    const id = await seedProfile(db, { status: 'approved' });

    const gateTx = ctx(() =>
      withTransaction(
        async (tx) => {
          await requireKycApproved(id, { tx });
          await tx.query(`INSERT INTO gate_markers (subject_id) VALUES ($1)`, [id]);
        },
        { isolation: 'serializable' },
      ),
    ).then(
      () => 'committed' as const,
      (e: unknown) => e,
    );

    const suspend = ctx(() => suspendSubject(id, 'ops_request', agent)).then(
      () => 'suspended' as const,
      (e: unknown) => e,
    );

    const [gateResult, suspendResult] = await Promise.all([gateTx, suspend]);

    // The suspend always lands (it may retry past a serialization failure internally).
    expect(suspendResult).toBe('suspended');
    const { rows } = await db.pool.query(`SELECT status FROM kyc_profiles WHERE subject_id = $1`, [id]);
    expect(rows[0]).toMatchObject({ status: 'suspended' });

    const { rows: markers } = await db.pool.query(
      `SELECT count(*)::int AS n FROM gate_markers WHERE subject_id = $1`,
      [id],
    );
    if (gateResult === 'committed') {
      // The gate serialized BEFORE the suspend: its marker exists.
      expect(markers[0]).toMatchObject({ n: 1 });
    } else {
      // The gate serialized AFTER: its retry saw `suspended` and threw; nothing committed.
      expect(gateResult).toBeInstanceOf(KycNotApprovedError);
      expect(markers[0]).toMatchObject({ n: 0 });
    }
  });

  it('concurrent suspends: exactly one history row (the loser refuses cleanly)', async () => {
    const id = await seedProfile(db, { status: 'approved' });
    const results = await Promise.all(
      [0, 1].map(() =>
        ctx(() => suspendSubject(id, 'ops_request', agent)).then(
          () => 'ok' as const,
          (e: unknown) => e,
        ),
      ),
    );
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r instanceof InvalidKycTransitionError)).toHaveLength(1);
    expect(await historyOf(db, id)).toHaveLength(1);
    expect(await outboxEventsFor(db, id)).toHaveLength(1);
  });
});
