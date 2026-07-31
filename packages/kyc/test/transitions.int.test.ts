/**
 * §6.2, tested as behaviour: every legal transition applies and writes exactly one history
 * row; every illegal (event × status) pair throws and writes NOTHING; history forms an
 * unbroken chain; each transition enqueues exactly the §7 events, inside the transaction.
 *
 * The test carries ITS OWN copy of the legality table, transcribed from the spec — asserting
 * the code's table against itself would be the vacuous-assertion shape 02's reviews keep
 * finding.
 */
import { describe, expect, it } from 'vitest';
import { withTransaction } from '@app/db';
import { useTestSchema } from '@app/test-support';
import { applyTransition, TRANSITIONS, type TransitionEvent } from '../src/transitions.ts';
import { InvalidKycTransitionError, SubjectNotFoundError } from '../src/errors.ts';
import type { KycStatus } from '../src/types.ts';
import { ctx, historyOf, outboxEventsFor, seedProfile } from './helpers.ts';

const db = useTestSchema();

const STATUSES: readonly KycStatus[] = [
  'unverified',
  'pending',
  'manual_review',
  'approved',
  'rejected',
  'suspended',
];

const EVENTS: readonly TransitionEvent[] = [
  'profile.created',
  'cip.submitted',
  'application.submitted',
  'screening.hit',
  'screening.fuzzy',
  'provider.approved',
  'provider.rejected',
  'provider.manual_review',
  'provider.timeout',
  'review.approved',
  'review.rejected',
  'admin.suspend',
  'admin.reinstate',
  'admin.reopen',
];

/** §6.2 transcribed. (event, from) → to. */
const SPEC_TABLE: readonly [TransitionEvent, KycStatus, KycStatus][] = [
  ['cip.submitted', 'unverified', 'unverified'],
  ['application.submitted', 'unverified', 'pending'],
  ['screening.hit', 'unverified', 'rejected'],
  ['screening.fuzzy', 'unverified', 'manual_review'],
  ['provider.approved', 'pending', 'approved'],
  ['provider.rejected', 'pending', 'rejected'],
  ['provider.manual_review', 'pending', 'manual_review'],
  ['provider.timeout', 'pending', 'manual_review'],
  ['review.approved', 'manual_review', 'approved'],
  ['review.rejected', 'manual_review', 'rejected'],
  ['screening.hit', 'approved', 'suspended'],
  ['screening.fuzzy', 'approved', 'suspended'],
  ['admin.suspend', 'approved', 'suspended'],
  ['review.approved', 'suspended', 'approved'],
  ['admin.reinstate', 'suspended', 'approved'],
  ['review.rejected', 'suspended', 'rejected'],
  ['admin.reopen', 'rejected', 'unverified'],
];

function apply(subjectId: string, event: TransitionEvent, to: KycStatus) {
  return ctx(() =>
    withTransaction(
      (tx) =>
        applyTransition(tx, {
          subjectId,
          event,
          actorType: 'system',
          // approved rows must carry a screened_list_version (DB CHECK); the real flows
          // always stamp it on the way in.
          ...(to === 'approved' ? { set: { screenedListVersion: 'v-test' } } : {}),
        }),
      { isolation: 'serializable' },
    ),
  );
}

describe('the transition table', () => {
  it('the exported TRANSITIONS table matches §6.2 exactly', () => {
    const norm = (rows: readonly { event: string; from: string; to: string }[]) =>
      [...rows.map((r) => `${r.event}|${r.from}|${r.to}`)].sort();
    expect(norm(TRANSITIONS)).toEqual(
      norm(SPEC_TABLE.map(([event, from, to]) => ({ event, from, to }))),
    );
  });

  it('every legal transition applies and writes exactly one history row', async () => {
    for (const [event, from, to] of SPEC_TABLE) {
      const id = await seedProfile(db, { status: from });
      const result = await apply(id, event, to);
      expect(result.from, `${event} from ${from}`).toBe(from);
      expect(result.to, `${event} from ${from}`).toBe(to);
      const history = await historyOf(db, id);
      expect(history, `${event} from ${from}`).toHaveLength(1);
      expect(history[0]).toMatchObject({ from_status: from, to_status: to, event });
      const { rows } = await db.pool.query<{ status: KycStatus }>(
        `SELECT status FROM kyc_profiles WHERE subject_id = $1`,
        [id],
      );
      expect(rows[0]?.status, `${event} from ${from}`).toBe(to);
    }
  });

  it('every illegal (event × status) pair throws InvalidKycTransitionError and writes nothing', async () => {
    const legal = new Set(SPEC_TABLE.map(([e, f]) => `${e}|${f}`));
    let checked = 0;
    for (const event of EVENTS) {
      for (const from of STATUSES) {
        if (legal.has(`${event}|${from}`)) continue;
        checked += 1;
        const id = await seedProfile(db, { status: from });
        await expect(apply(id, event, 'approved'), `${event} from ${from}`).rejects.toThrow(
          InvalidKycTransitionError,
        );
        expect(await historyOf(db, id), `${event} from ${from}`).toHaveLength(0);
        expect(await outboxEventsFor(db, id), `${event} from ${from}`).toHaveLength(0);
        const { rows } = await db.pool.query<{ status: KycStatus }>(
          `SELECT status FROM kyc_profiles WHERE subject_id = $1`,
          [id],
        );
        expect(rows[0]?.status, `${event} from ${from}`).toBe(from);
      }
    }
    // Vacuity guard: 14 events × 6 statuses − 17 legal = 67 illegal pairs.
    expect(checked).toBe(EVENTS.length * STATUSES.length - SPEC_TABLE.length);
  });

  it('a transition on a missing subject throws SubjectNotFoundError', async () => {
    await expect(apply('usr_0000000000000000', 'cip.submitted', 'unverified')).rejects.toThrow(
      SubjectNotFoundError,
    );
  });
});

describe('history and events', () => {
  it('history forms an unbroken chain over 6 transitions', async () => {
    const id = await seedProfile(db, { status: 'unverified' });
    await apply(id, 'cip.submitted', 'unverified');
    await apply(id, 'application.submitted', 'pending');
    await apply(id, 'provider.manual_review', 'manual_review');
    await apply(id, 'review.approved', 'approved');
    await apply(id, 'admin.suspend', 'suspended');
    await apply(id, 'admin.reinstate', 'approved');
    const history = await historyOf(db, id);
    expect(history).toHaveLength(6);
    for (let n = 1; n < history.length; n += 1) {
      expect(history[n]?.from_status, `row ${n}`).toBe(history[n - 1]?.to_status);
    }
  });

  it('emits exactly the §7 events, inside the transaction', async () => {
    // provider.approved from pending → kyc.approved with decidedBy 'provider'.
    const a = await seedProfile(db, { status: 'pending' });
    await ctx(() =>
      withTransaction(
        (tx) =>
          applyTransition(tx, {
            subjectId: a,
            event: 'provider.approved',
            actorType: 'provider',
            set: { screenedListVersion: 'v-test' },
          }),
        { isolation: 'serializable' },
      ),
    );
    expect(await outboxEventsFor(db, a)).toMatchObject([
      { type: 'kyc.approved', payload: { decidedBy: 'provider' } },
    ]);

    // admin.suspend → kyc.suspended with the reason code; reinstate → kyc.reinstated.
    const b = await seedProfile(db, { status: 'approved' });
    await ctx(() =>
      withTransaction(
        (tx) =>
          applyTransition(tx, {
            subjectId: b,
            event: 'admin.suspend',
            actorType: 'agent',
            reasonCode: 'ops_request',
          }),
        { isolation: 'serializable' },
      ),
    );
    await apply(b, 'admin.reinstate', 'approved');
    expect(await outboxEventsFor(db, b)).toMatchObject([
      { type: 'kyc.suspended', payload: { reasonCode: 'ops_request' } },
      { type: 'kyc.reinstated', payload: {} },
    ]);

    // reaching approved from suspended is a reinstatement even via review.approved.
    const c = await seedProfile(db, { status: 'suspended' });
    await apply(c, 'review.approved', 'approved');
    expect((await outboxEventsFor(db, c)).map((e) => e.type)).toEqual(['kyc.reinstated']);

    // cip.submitted and admin.reopen emit nothing.
    const d = await seedProfile(db, { status: 'rejected' });
    await apply(d, 'admin.reopen', 'unverified');
    expect(await outboxEventsFor(db, d)).toHaveLength(0);
  });

  it('a rolled-back transition leaves no history row and no outbox row', async () => {
    const id = await seedProfile(db, { status: 'pending' });
    await expect(
      ctx(() =>
        withTransaction(
          async (tx) => {
            await applyTransition(tx, {
              subjectId: id,
              event: 'provider.approved',
              actorType: 'provider',
              set: { screenedListVersion: 'v-test' },
            });
            throw new Error('boom');
          },
          { isolation: 'serializable' },
        ),
      ),
      // 01's withTransaction surfaces a rollback as TxRolledBack with the cause attached.
    ).rejects.toThrow(/rolled back/);
    expect(await historyOf(db, id)).toHaveLength(0);
    expect(await outboxEventsFor(db, id)).toHaveLength(0);
    const { rows } = await db.pool.query(
      `SELECT status FROM kyc_profiles WHERE subject_id = $1`,
      [id],
    );
    expect(rows[0]).toMatchObject({ status: 'pending' });
  });
});
