/**
 * Split 03 §6.5 — `screenMovement`, the single call site for movement screening.
 *
 * Steady state per §6.5: one indexed read per internal party (profile joined to its live
 * CIP fingerprint — clear by construction when `screened_list_version` is current, evidence
 * row written `cached: true`, no decrypt, no vendor call) and one Redis GET per external
 * party. A stale internal party or an external cache miss costs one inline screen under a
 * hard 40 ms budget.
 *
 * Persistence contract: on SUCCESS the rows stay in memory until `persist(tx)` inside the
 * caller's posting transaction — evidence and entries share a fate. On any THROW the
 * evidence is persisted here, in its own transaction, because the caller will never open one
 * and a block must leave a trace.
 */
import { performance } from 'node:perf_hooks';
import type { Clock } from '@app/clock';
import { redis } from '@app/config';
import { newId } from '@app/core';
import { query, withTransaction } from '@app/db';
import type { Tx } from '@app/db';
import { enqueueEvent } from '@app/outbox';
import {
  KycNotApprovedError,
  SanctionsBlockedError,
  SanctionsReviewRequiredError,
  ScreeningUnavailableError,
} from './errors.ts';
import { decryptEnvelope, envelopeAad, externalPartyFingerprint, nameFingerprint } from './crypto.ts';
import { insertScreeningRow, openAmlCase, openReview, type ScreeningRowInput } from './evidence.ts';
import { applyTransition } from './transitions.ts';
import { subjectQueryName } from './screeners.ts';
import type {
  CipPerson,
  KybBusiness,
  MovementCounterparty,
  MovementScreening,
  MovementScreeningInput,
  SanctionsScreener,
  ScreeningOutcome,
  ScreeningSubject,
} from './types.ts';

export const MOVEMENT_SCREEN_TIMEOUT_MS = 40;

export interface ScreeningDeps {
  screener: SanctionsScreener;
  clock: Clock;
}

function withBudget<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ScreeningUnavailableError()), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  }) as Promise<T>;
}

async function redisGetSafe(key: string): Promise<string | null> {
  try {
    const r = redis();
    if (!r.isOpen) await r.connect();
    return await r.get(key);
  } catch {
    return null; // Redis down = cache miss = one inline screen. Degrades toward screening.
  }
}

function redisSetSafe(key: string, ttlSec: number): void {
  void (async () => {
    try {
      const r = redis();
      if (!r.isOpen) await r.connect();
      await r.set(key, '1', { EX: ttlSec });
    } catch {
      // Best-effort cache write; the next movement screens inline again.
    }
  })();
}

interface InternalPartyRow {
  subject_id: string;
  subject_type: 'user' | 'merchant';
  status: string;
  screened_list_version: string | null;
  attempt: number;
  name_fingerprint: Buffer | null;
  enc_version: number | null;
  kms_key_id: string | null;
  dek_wrapped: Buffer | null;
  iv: Buffer | null;
  auth_tag: Buffer | null;
  ciphertext: Buffer | null;
}

async function loadInternalParties(ids: readonly string[]): Promise<Map<string, InternalPartyRow>> {
  if (ids.length === 0) return new Map();
  const { rows } = await query<InternalPartyRow>(
    `SELECT p.subject_id, p.subject_type, p.status, p.screened_list_version, p.attempt,
            c.name_fingerprint, c.enc_version, c.kms_key_id, c.dek_wrapped, c.iv, c.auth_tag,
            c.ciphertext
       FROM kyc_profiles p
       LEFT JOIN kyc_cip_records c
         ON c.subject_id = p.subject_id AND c.attempt = p.attempt AND c.superseded_at IS NULL
      WHERE p.subject_id = ANY($1)`,
    [ids],
  );
  return new Map(rows.map((r) => [r.subject_id, r]));
}

async function inlineSubject(row: InternalPartyRow): Promise<ScreeningSubject> {
  if (row.ciphertext === null) {
    // Approved with no live CIP row should be impossible; treat as unscreenable.
    throw new ScreeningUnavailableError();
  }
  const payload = await decryptEnvelope(
    {
      encVersion: row.enc_version ?? 1,
      kmsKeyId: row.kms_key_id ?? '',
      dekWrapped: row.dek_wrapped ?? Buffer.alloc(0),
      iv: row.iv ?? Buffer.alloc(0),
      authTag: row.auth_tag ?? Buffer.alloc(0),
      ciphertext: row.ciphertext,
    },
    envelopeAad(row.subject_id, row.attempt, 'cip'),
    { subjectId: row.subject_id, purpose: 'movement_screen' },
  );
  if (row.subject_type === 'user') {
    const person = payload as CipPerson;
    return {
      kind: 'user',
      subjectId: row.subject_id,
      fullName: [person.legalFirstName, person.legalMiddleName, person.legalLastName]
        .filter((p): p is string => p !== undefined && p !== '')
        .join(' '),
      dateOfBirth: person.dateOfBirth,
      country: person.address.country,
    };
  }
  const business = payload as KybBusiness;
  return {
    kind: 'merchant',
    subjectId: row.subject_id,
    legalName: business.legalName,
    taxIdFingerprint: '',
    country: 'US',
  };
}

/** Persist a blocking decision in its own transaction, with its transition and its case. */
async function persistBlock(
  input: MovementScreeningInput,
  deps: ScreeningDeps,
  row: Omit<ScreeningRowInput, 'refId' | 'amountCents'>,
  opts: {
    suspendSubjectId?: string;
    reviewSubjectId?: string;
    reviewKind?: 'sanctions_hit' | 'sanctions_fuzzy';
    amlCase: boolean;
  },
): Promise<{ screeningId: string; reviewId?: string }> {
  return withTransaction(
    async (tx) => {
      const screeningId = await insertScreeningRow(tx, {
        ...row,
        refId: input.refId,
        amountCents: input.amountCents,
      });
      let reviewId: string | undefined;
      if (opts.reviewSubjectId !== undefined && opts.reviewKind !== undefined) {
        const { rows: open } = await tx.query<{ id: string }>(
          `SELECT id FROM kyc_reviews WHERE subject_id = $1 AND state = 'open' FOR UPDATE`,
          [opts.reviewSubjectId],
        );
        if (open[0] !== undefined) {
          reviewId = open[0].id; // one open review per subject; reuse it
        } else {
          const review = await openReview(tx, {
            subjectId: opts.reviewSubjectId,
            kind: opts.reviewKind,
            screeningId,
            clock: deps.clock,
          });
          reviewId = review.reviewId;
        }
      }
      if (opts.suspendSubjectId !== undefined) {
        const isHit = opts.reviewKind === 'sanctions_hit';
        await applyTransition(tx, {
          subjectId: opts.suspendSubjectId,
          event: isHit ? 'screening.hit' : 'screening.fuzzy',
          actorType: 'screener',
          reasonCode: isHit ? 'sanctions_hit' : 'sanctions_fuzzy',
          screeningId,
          ...(reviewId !== undefined ? { reviewId } : {}),
        });
      }
      if (opts.amlCase && opts.reviewSubjectId !== undefined) {
        await openAmlCase(tx, {
          subjectId: opts.suspendSubjectId ?? opts.reviewSubjectId,
          trigger: 'sanctions_hit',
          screeningId,
        });
      }
      await enqueueEvent(tx, {
        type: opts.reviewKind === 'sanctions_hit' ? 'sanctions.hit' : 'sanctions.review_required',
        aggregateId: opts.suspendSubjectId ?? opts.reviewSubjectId ?? input.initiatorId,
        payload:
          opts.reviewKind === 'sanctions_hit'
            ? { context: 'movement', screeningId, counterpartyKind: row.counterpartyKind, refId: input.refId }
            : { context: 'movement', screeningId, reviewId: reviewId ?? null },
      });
      return { screeningId, ...(reviewId !== undefined ? { reviewId } : {}) };
    },
    { isolation: 'serializable' },
  );
}

/**
 * Gate + screen in one call (§4): runs `requireAllKycApproved` semantics over the internal
 * counterparties from the same rows it already needs, so callers never read the profile
 * twice. Throws `KycNotApprovedError`, `SanctionsBlockedError`,
 * `SanctionsReviewRequiredError`, or `ScreeningUnavailableError`.
 */
export async function screenMovement(
  input: MovementScreeningInput,
  deps: ScreeningDeps,
): Promise<MovementScreening> {
  const started = performance.now();
  const internal = input.counterparties.filter(
    (c): c is Extract<MovementCounterparty, { kind: 'user' | 'merchant' }> =>
      c.kind === 'user' || c.kind === 'merchant',
  );
  const external = input.counterparties.filter(
    (c): c is Extract<MovementCounterparty, { kind: 'external_bank' | 'card' }> =>
      c.kind === 'external_bank' || c.kind === 'card',
  );

  const sortedIds = [...new Set(internal.map((c) => c.subjectId))].sort();
  const profiles = await loadInternalParties(sortedIds);

  // The hard gate over EVERY internal party, deterministically ordered (§6.1: a credit into
  // an unverified wallet is money moving).
  for (const id of sortedIds) {
    const profile = profiles.get(id);
    if (profile === undefined || profile.status !== 'approved') {
      throw new KycNotApprovedError(
        id,
        (profile?.status ?? 'missing') as import('./types.ts').KycStatus | 'missing',
      );
    }
  }

  const current = await deps.screener.listVersion();
  const pending: ScreeningRowInput[] = [];
  const screeningIds: string[] = [];
  const stampSubjects: string[] = [];

  for (const id of sortedIds) {
    const profile = profiles.get(id) as InternalPartyRow;
    const rowBase = {
      id: newId('scr'),
      context: 'movement' as const,
      subjectId: id,
      counterpartyKind: profile.subject_type,
      counterpartyRef: id,
      queryFingerprint: profile.name_fingerprint ?? nameFingerprint(id, '', 'US'),
      screenerName: deps.screener.name,
      at: deps.clock.now(),
    };

    if (profile.screened_list_version === current) {
      // Clear by construction: no decrypt, no vendor call, `cached: true` (§6.5).
      screeningIds.push(rowBase.id);
      pending.push({
        ...rowBase,
        outcome: { decision: 'clear', listVersion: current },
        cached: true,
        latencyMs: 0,
      });
      continue;
    }

    // Stale: inline screen under the 40 ms budget.
    const subject = await inlineSubject(profile);
    const outcome: ScreeningOutcome = await withBudget(
      deps.screener.screen(subject, { timeoutMs: MOVEMENT_SCREEN_TIMEOUT_MS }),
      MOVEMENT_SCREEN_TIMEOUT_MS,
    );
    const latencyMs = performance.now() - started;

    if (outcome.decision === 'clear') {
      screeningIds.push(rowBase.id);
      stampSubjects.push(id);
      pending.push({ ...rowBase, outcome, cached: false, latencyMs });
      continue;
    }
    if (outcome.decision === 'hit') {
      const { screeningId } = await persistBlock(
        input,
        deps,
        { ...rowBase, outcome, cached: false, latencyMs },
        { suspendSubjectId: id, reviewSubjectId: id, reviewKind: 'sanctions_hit', amlCase: true },
      );
      throw new SanctionsBlockedError(screeningId);
    }
    const { reviewId } = await persistBlock(
      input,
      deps,
      { ...rowBase, outcome, cached: false, latencyMs },
      { suspendSubjectId: id, reviewSubjectId: id, reviewKind: 'sanctions_fuzzy', amlCase: false },
    );
    throw new SanctionsReviewRequiredError(reviewId ?? 'kyr_unknown');
  }

  for (const party of external) {
    const name = party.kind === 'external_bank' ? party.accountHolderName : party.cardholderName;
    const routingTag = party.kind === 'external_bank' ? party.routingNumber : 'card';
    const fp = externalPartyFingerprint(name, routingTag);
    const rowBase = {
      id: newId('scr'),
      context: 'movement' as const,
      subjectId: input.initiatorId,
      counterpartyKind: party.kind,
      counterpartyRef: party.fundingSourceId,
      queryFingerprint: fp,
      screenerName: deps.screener.name,
      at: deps.clock.now(),
    };

    const cacheKey = `sanc:${current}:${fp.toString('hex')}`;
    if ((await redisGetSafe(cacheKey)) !== null) {
      screeningIds.push(rowBase.id);
      pending.push({
        ...rowBase,
        outcome: { decision: 'clear', listVersion: current },
        cached: true,
        latencyMs: 0,
      });
      continue;
    }

    const subject: ScreeningSubject =
      party.kind === 'external_bank'
        ? {
            kind: 'external_bank',
            fundingSourceId: party.fundingSourceId,
            accountHolderName: party.accountHolderName,
            routingNumber: party.routingNumber,
          }
        : {
            kind: 'card',
            fundingSourceId: party.fundingSourceId,
            cardholderName: party.cardholderName,
          };
    const outcome = await withBudget(
      deps.screener.screen(subject, { timeoutMs: MOVEMENT_SCREEN_TIMEOUT_MS }),
      MOVEMENT_SCREEN_TIMEOUT_MS,
    );
    const latencyMs = performance.now() - started;

    if (outcome.decision === 'clear') {
      redisSetSafe(cacheKey, 24 * 3600);
      screeningIds.push(rowBase.id);
      pending.push({ ...rowBase, outcome, cached: false, latencyMs });
      continue;
    }
    if (outcome.decision === 'hit') {
      // An external match blocks the movement and opens a case on the wallet-side party;
      // nobody internal matched, so nobody is suspended (§6.5).
      const { screeningId } = await persistBlock(
        input,
        deps,
        { ...rowBase, outcome, cached: false, latencyMs },
        { reviewSubjectId: input.initiatorId, reviewKind: 'sanctions_hit', amlCase: true },
      );
      throw new SanctionsBlockedError(screeningId);
    }
    const { reviewId } = await persistBlock(
      input,
      deps,
      { ...rowBase, outcome, cached: false, latencyMs },
      { reviewSubjectId: input.initiatorId, reviewKind: 'sanctions_fuzzy', amlCase: false },
    );
    throw new SanctionsReviewRequiredError(reviewId ?? 'kyr_unknown');
  }

  return {
    screeningIds,
    async persist(tx: Tx): Promise<void> {
      for (const row of pending) {
        await insertScreeningRow(tx, {
          ...row,
          refId: input.refId,
          amountCents: input.amountCents,
        });
      }
      // An inline clear also refreshes the subject's stamp, so the next movement takes the
      // cached path.
      for (const id of stampSubjects) {
        await tx.query(
          `UPDATE kyc_profiles SET screened_list_version = $2, screened_at = now(),
                  updated_at = now()
            WHERE subject_id = $1 AND status = 'approved'`,
          [id, current],
        );
      }
    },
  };
}
