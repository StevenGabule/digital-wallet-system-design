/**
 * §6.5/§6.6 e2e against real KMS + Postgres: every drivable provider outcome, every
 * drivable screener outcome, verdict idempotency, four-eyes, the three-timeout rule, and
 * the 72-hour review that resolves in milliseconds on TestClock.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@app/core';
import { useTestSchema } from '@app/test-support';
import { TestClock } from '@app/clock';
import {
  applyProviderVerdict,
  createVerdictPoller,
  submitApplication,
  type KycDeps,
} from '../src/application.ts';
import { decideReview, rescreenBatch } from '../src/reviews.ts';
import { submitCip } from '../src/cip.ts';
import { requireKycApproved } from '../src/gate.ts';
import { SimulatedKycProvider } from '../src/providers.ts';
import { SimulatedSanctionsScreener } from '../src/screeners.ts';
import { ensureKycKmsKey } from '../src/bootstrap.ts';
import type { ConflictLike } from './helpers.ts';
import {
  ctx,
  historyOf,
  outboxEventsFor,
  person,
  seedProfile,
  seedUploadedDocs,
} from './helpers.ts';
import { KycProviderTimeoutError, ScreeningUnavailableError } from '../src/errors.ts';

const db = useTestSchema();

beforeAll(async () => {
  await ensureKycKmsKey();
});

function freshDeps(): KycDeps & {
  provider: SimulatedKycProvider;
  screener: SimulatedSanctionsScreener;
  clock: TestClock;
} {
  const clock = new TestClock(new Date('2026-07-05T12:00:00Z'));
  return {
    clock,
    provider: new SimulatedKycProvider({ clock }),
    screener: new SimulatedSanctionsScreener({ clock }),
  };
}

/** unverified subject with live CIP + a satisfying document set. */
async function readySubject(name?: { first: string; last: string }): Promise<string> {
  const id = await seedProfile(db);
  await ctx(() =>
    submitCip(
      id,
      person(
        name !== undefined ? { legalFirstName: name.first, legalLastName: name.last } : {},
      ),
    ),
  );
  await seedUploadedDocs(db, id);
  return id;
}

async function statusOf(id: string): Promise<string> {
  const { rows } = await db.pool.query<{ status: string }>(
    `SELECT status FROM kyc_profiles WHERE subject_id = $1`,
    [id],
  );
  return rows[0]?.status ?? 'missing';
}

describe('provider outcomes (§8 of the requirements: all four drivable)', () => {
  it('approve: submit → pending → poller → approved; gate passes; one kyc.approved', async () => {
    const deps = freshDeps();
    const id = await readySubject();
    deps.provider.control.program(id, { outcome: 'approved' });

    const view = await ctx(() => submitApplication(id, deps));
    expect(view.status).toBe('pending');

    const poller = createVerdictPoller(deps);
    await ctx(async () => void (await poller.tick()));
    expect(await statusOf(id)).toBe('approved');
    await expect(requireKycApproved(id)).resolves.toBeUndefined();

    const events = await outboxEventsFor(db, id);
    expect(events.filter((e) => e.type === 'kyc.approved')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'kyc.submitted')).toHaveLength(1);
  });

  it('reject: the provider reason code lands in history and the event', async () => {
    const deps = freshDeps();
    const id = await readySubject();
    deps.provider.control.program(id, { outcome: 'rejected', reasonCode: 'document_expired' });

    await ctx(() => submitApplication(id, deps));
    await ctx(async () => void (await createVerdictPoller(deps).tick()));
    expect(await statusOf(id)).toBe('rejected');
    const rejected = (await outboxEventsFor(db, id)).find((e) => e.type === 'kyc.rejected');
    expect(rejected?.payload).toMatchObject({ reasonCode: 'document_expired' });
  });

  it('manual_review: review opens with 1 approval; one agent vote approves', async () => {
    const deps = freshDeps();
    const id = await readySubject();
    deps.provider.control.program(id, { outcome: 'manual_review', reasonCode: 'document_quality' });

    await ctx(() => submitApplication(id, deps));
    await ctx(async () => void (await createVerdictPoller(deps).tick()));
    expect(await statusOf(id)).toBe('manual_review');

    const { rows: reviews } = await db.pool.query<{ id: string; kind: string; required_approvals: number }>(
      `SELECT id, kind, required_approvals FROM kyc_reviews WHERE subject_id = $1 AND state = 'open'`,
      [id],
    );
    expect(reviews[0]).toMatchObject({ kind: 'provider_pend', required_approvals: 1 });

    const out = await ctx(() =>
      decideReview(reviews[0]?.id ?? '', { userId: newId('usr'), scopes: [] }, 'approve'),
    );
    expect(out).toMatchObject({ reviewState: 'decided', status: 'approved' });
    await expect(requireKycApproved(id)).resolves.toBeUndefined();
  });

  it('timeout: three consecutive polls then manual_review, never approved or rejected', async () => {
    const deps = freshDeps();
    const id = await readySubject();
    deps.provider.control.program(id, { outcome: 'timeout' });

    await ctx(() => submitApplication(id, deps));
    const poller = createVerdictPoller(deps);
    for (let i = 0; i < 3; i += 1) {
      await ctx(async () => void (await poller.tick()));
      deps.clock.advance(31_000); // past the longest backoff
    }
    expect(await statusOf(id)).toBe('manual_review');
    const { rows } = await db.pool.query(
      `SELECT kind FROM kyc_reviews WHERE subject_id = $1 AND state = 'open'`,
      [id],
    );
    expect(rows[0]).toMatchObject({ kind: 'provider_timeout' });
    const history = await historyOf(db, id);
    expect(history.map((h) => h.to_status)).not.toContain('approved');
    expect(history.map((h) => h.to_status)).not.toContain('rejected');
  });

  it('timeout onSubmit: 503, no provider_ref stored, still unverified', async () => {
    const deps = freshDeps();
    const id = await readySubject();
    deps.provider.control.program(id, { outcome: 'timeout', onSubmit: true });

    await expect(ctx(() => submitApplication(id, deps))).rejects.toThrow(KycProviderTimeoutError);
    expect(await statusOf(id)).toBe('unverified');
    const { rows } = await db.pool.query(
      `SELECT provider_ref FROM kyc_profiles WHERE subject_id = $1`,
      [id],
    );
    expect(rows[0]).toMatchObject({ provider_ref: null });
  });

  it('a 72-hour manual review resolves in milliseconds of wall clock (TestClock)', async () => {
    const started = Date.now();
    const deps = freshDeps();
    const id = await readySubject();
    deps.provider.control.program(id, {
      outcome: 'manual_review',
      reasonCode: 'name_variant',
      resolveAfterMs: 72 * 3600_000,
      resolveAs: 'approved',
    });

    await ctx(() => submitApplication(id, deps));
    const poller = createVerdictPoller(deps);
    await ctx(async () => void (await poller.tick()));
    expect(await statusOf(id)).toBe('manual_review');
    expect(deps.provider.control.parked()).toHaveLength(1);

    deps.clock.advance(72 * 3600_000 + 1);
    await ctx(async () => void (await poller.tick()));
    expect(await statusOf(id)).toBe('approved');
    // The open provider review was withdrawn by the vendor-side resolution.
    const { rows } = await db.pool.query(
      `SELECT state FROM kyc_reviews WHERE subject_id = $1`,
      [id],
    );
    expect(rows[0]).toMatchObject({ state: 'withdrawn' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('out-of-order and duplicate verdicts are no-ops; concurrent identical verdicts apply once', async () => {
    const deps = freshDeps();
    const id = await readySubject();
    deps.provider.control.program(id, { outcome: 'approved' });
    await ctx(() => submitApplication(id, deps));
    const { rows } = await db.pool.query<{ provider_ref: string }>(
      `SELECT provider_ref FROM kyc_profiles WHERE subject_id = $1`,
      [id],
    );
    const providerRef = rows[0]?.provider_ref ?? '';

    const verdict = {
      outcome: 'approved' as const,
      providerRef,
      verdictSeq: 5,
      decidedAt: deps.clock.now(),
    };
    await Promise.all([
      ctx(() => applyProviderVerdict(verdict, deps)),
      ctx(() => applyProviderVerdict(verdict, deps)),
    ]);
    // A LOWER seq afterwards is a no-op.
    await ctx(() =>
      applyProviderVerdict({ ...verdict, verdictSeq: 1, outcome: 'rejected', reasonCode: 'deceased' }, deps),
    );
    expect(await statusOf(id)).toBe('approved');
    const history = await historyOf(db, id);
    expect(history.filter((h) => h.to_status === 'approved')).toHaveLength(1);
    expect((await outboxEventsFor(db, id)).filter((e) => e.type === 'kyc.approved')).toHaveLength(1);
  });

  it('a verdict for an unknown provider_ref is dropped, creating nothing', async () => {
    const deps = freshDeps();
    await ctx(() =>
      applyProviderVerdict(
        { outcome: 'approved', providerRef: 'sim_nope', verdictSeq: 1, decidedAt: deps.clock.now() },
        deps,
      ),
    );
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM kyc_profiles`);
    expect(rows[0]).toMatchObject({ n: 0 });
  });
});

describe('screener outcomes at onboarding', () => {
  it('hit → rejected, aml case opened, sanctions.hit emitted, reason never in the view', async () => {
    const deps = freshDeps();
    const id = await readySubject();
    deps.screener.control.program(id, 'hit');

    const view = await ctx(() => submitApplication(id, deps));
    expect(view.status).toBe('rejected');
    expect(JSON.stringify(view)).not.toContain('sanction');

    const { rows: cases } = await db.pool.query(
      `SELECT trigger FROM aml_cases WHERE subject_id = $1`,
      [id],
    );
    expect(cases[0]).toMatchObject({ trigger: 'sanctions_hit' });
    const types = (await outboxEventsFor(db, id)).map((e) => e.type).sort();
    expect(types).toEqual(['aml.case_opened', 'kyc.rejected', 'sanctions.hit']);
    // status_reason carries the truth for kyc:review eyes only.
    const { rows } = await db.pool.query(
      `SELECT status_reason FROM kyc_profiles WHERE subject_id = $1`,
      [id],
    );
    expect(rows[0]).toMatchObject({ status_reason: 'sanctions_hit' });
  });

  it('fuzzy → manual_review with TWO required approvals; one vote does not decide', async () => {
    const deps = freshDeps();
    const id = await readySubject();
    deps.screener.control.program(id, 'fuzzy', { score: 0.83 });

    await ctx(() => submitApplication(id, deps));
    expect(await statusOf(id)).toBe('manual_review');
    const { rows: reviews } = await db.pool.query<{ id: string; required_approvals: number }>(
      `SELECT id, required_approvals FROM kyc_reviews WHERE subject_id = $1 AND state = 'open'`,
      [id],
    );
    expect(reviews[0]?.required_approvals).toBe(2);

    const first = await ctx(() =>
      decideReview(reviews[0]?.id ?? '', { userId: newId('usr'), scopes: [] }, 'approve'),
    );
    expect(first).toMatchObject({ reviewState: 'open', approvalsRecorded: 1 });
    expect(await statusOf(id)).toBe('manual_review');

    const second = await ctx(() =>
      decideReview(reviews[0]?.id ?? '', { userId: newId('usr'), scopes: [] }, 'approve'),
    );
    expect(second).toMatchObject({ reviewState: 'decided', status: 'approved' });
  });

  it('screener timeout → 503, no clear-decision evidence written, still unverified', async () => {
    const deps = freshDeps();
    const id = await readySubject();
    deps.screener.control.program(id, 'timeout');

    await expect(ctx(() => submitApplication(id, deps))).rejects.toThrow(
      ScreeningUnavailableError,
    );
    expect(await statusOf(id)).toBe('unverified');
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM sanctions_screenings WHERE subject_id = $1`,
      [id],
    );
    expect(rows[0]).toMatchObject({ n: 0 });
  });

  it('incomplete documents → 409 documents_incomplete before any screen', async () => {
    const deps = freshDeps();
    const id = await seedProfile(db);
    await ctx(() => submitCip(id, person()));
    const err = await ctx(() => submitApplication(id, deps)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as ConflictLike).code).toBe('documents_incomplete');
    expect(deps.screener.callCount).toBe(0);
  });
});

describe('four-eyes mechanics', () => {
  async function fuzzyReview(deps: ReturnType<typeof freshDeps>): Promise<string> {
    const id = await readySubject();
    deps.screener.control.program(id, 'fuzzy');
    await ctx(() => submitApplication(id, deps));
    const { rows } = await db.pool.query<{ id: string }>(
      `SELECT id FROM kyc_reviews WHERE subject_id = $1 AND state = 'open'`,
      [id],
    );
    return rows[0]?.id ?? '';
  }

  it('the same agent voting twice concurrently yields one vote and one 409', async () => {
    const deps = freshDeps();
    const reviewId = await fuzzyReview(deps);
    const agent = { userId: newId('usr'), scopes: [] as never[] };
    const results = await Promise.all(
      [0, 1].map(() =>
        ctx(() => decideReview(reviewId, agent, 'approve')).then(
          () => 'ok' as const,
          (e: unknown) => e,
        ),
      ),
    );
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(
      results.filter((r) => (r as ConflictLike).code === 'duplicate_agent_vote'),
    ).toHaveLength(1);
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM kyc_review_votes WHERE review_id = $1`,
      [reviewId],
    );
    expect(rows[0]).toMatchObject({ n: 1 });
  });

  it('two agents voting simultaneously on a 2-approval review produce ONE transition', async () => {
    const deps = freshDeps();
    const reviewId = await fuzzyReview(deps);
    const results = await Promise.all(
      [0, 1].map(() =>
        ctx(() => decideReview(reviewId, { userId: newId('usr'), scopes: [] }, 'approve')),
      ),
    );
    expect(results.filter((r) => r.reviewState === 'decided')).toHaveLength(1);
    const { rows } = await db.pool.query<{ subject_id: string }>(
      `SELECT subject_id FROM kyc_reviews WHERE id = $1`,
      [reviewId],
    );
    const history = await historyOf(db, rows[0]?.subject_id ?? '');
    expect(history.filter((h) => h.to_status === 'approved')).toHaveLength(1);
  });

  it('a decided review refuses further votes with 409 review_already_decided', async () => {
    const deps = freshDeps();
    const id = await readySubject();
    deps.provider.control.program(id, { outcome: 'manual_review', reasonCode: 'document_quality' });
    await ctx(() => submitApplication(id, deps));
    await ctx(async () => void (await createVerdictPoller(deps).tick()));
    const { rows } = await db.pool.query<{ id: string }>(
      `SELECT id FROM kyc_reviews WHERE subject_id = $1`,
      [id],
    );
    const reviewId = rows[0]?.id ?? '';
    await ctx(() => decideReview(reviewId, { userId: newId('usr'), scopes: [] }, 'reject'));
    const err = await ctx(() =>
      decideReview(reviewId, { userId: newId('usr'), scopes: [] }, 'approve'),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as ConflictLike).code).toBe('review_already_decided');
  });
});

describe('list refresh (rescreenBatch)', () => {
  async function approvedSubject(deps: ReturnType<typeof freshDeps>, name: { first: string; last: string }): Promise<string> {
    const id = await readySubject(name);
    deps.provider.control.program(id, { outcome: 'approved' });
    await ctx(() => submitApplication(id, deps));
    await ctx(async () => void (await createVerdictPoller(deps).tick()));
    expect(await statusOf(id)).toBe('approved');
    return id;
  }

  it('a list-version bump makes approved subjects due; a hit suspends with a 2-approval review', async () => {
    const deps = freshDeps();
    const hitSubject = await approvedSubject(deps, { first: 'Norm', last: 'Sanctioned' });
    const clearSubject = await approvedSubject(deps, { first: 'Clear', last: 'Person' });

    deps.screener.control.setListVersion('v2');
    deps.screener.control.program(hitSubject, 'hit');

    const out = await ctx(() => rescreenBatch(10, deps));
    expect(out).toMatchObject({ screened: 2, suspended: 1 });

    expect(await statusOf(hitSubject)).toBe('suspended');
    expect(await statusOf(clearSubject)).toBe('approved');

    const { rows } = await db.pool.query(
      `SELECT screened_list_version FROM kyc_profiles WHERE subject_id = $1`,
      [clearSubject],
    );
    expect(rows[0]).toMatchObject({ screened_list_version: 'v2' });

    const types = (await outboxEventsFor(db, hitSubject)).map((e) => e.type);
    expect(types).toContain('kyc.suspended');
    expect(types).toContain('sanctions.hit');
    expect(types).toContain('aml.case_opened');

    // The suspended subject is now blocked at the gate.
    await expect(requireKycApproved(hitSubject)).rejects.toThrow(/verify/);

    // A second run finds nothing due — re-runs are harmless (§8).
    expect(await ctx(() => rescreenBatch(10, deps))).toMatchObject({ screened: 0 });
  });
});
