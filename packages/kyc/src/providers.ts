/**
 * Split 03 §4/§6.6 — the provider boundary. `Log` is the dev default; `Simulated` is the
 * drivable one (approve · reject · pend for manual review · time out), poll-based on the
 * injected Clock (plan D8): a script with `afterMs` resolves on the first poll at-or-after
 * the deadline, so a 72-hour review is a millisecond of TestClock.
 */
import type { Clock } from '@app/clock';
import type { Logger } from '@app/core';
import { KycProviderTimeoutError, KycProviderUnavailableError } from './errors.ts';
import type {
  KycPendReason,
  KycProvider,
  KycRejectReason,
  KycSubmission,
  KycSubmissionAck,
  KycVerdict,
  SubjectId,
} from './types.ts';

/** Logs the submission with every CIP field redacted, then approves on first poll. */
export class LogKycProvider implements KycProvider {
  readonly name = 'log';
  readonly #logger: Logger;
  readonly #clock: Clock;
  #seq = 0;

  constructor(opts: { logger: Logger; clock: Clock }) {
    this.#logger = opts.logger;
    this.#clock = opts.clock;
  }

  async submit(submission: KycSubmission): Promise<KycSubmissionAck> {
    // Allowed fields only (§6.3): ids, counts, types — never a CIP value.
    this.#logger.info(
      {
        subjectId: submission.subjectId,
        subjectType: submission.subjectType,
        attempt: submission.attempt,
        documentCount: submission.documents.length,
      },
      'kyc submission (log provider)',
    );
    this.#seq += 1;
    return { providerRef: `log_${submission.subjectId}_${this.#seq}`, acceptedAt: this.#clock.now() };
  }

  async poll(providerRef: string): Promise<KycVerdict> {
    return { outcome: 'approved', providerRef, verdictSeq: 1, decidedAt: this.#clock.now() };
  }
}

// ── Simulated ─────────────────────────────────────────────────────────────────────────────

export type KycScript =
  | { outcome: 'approved'; afterMs?: number }
  | { outcome: 'rejected'; reasonCode: import('./types.ts').KycRejectReason; afterMs?: number }
  | {
      outcome: 'manual_review';
      reasonCode: KycPendReason;
      afterMs?: number;
      resolveAfterMs?: number;
      resolveAs?: 'approved' | 'rejected';
    }
  | { outcome: 'timeout'; onSubmit?: boolean };

export interface SimulatedKycProviderControl {
  /** Program the outcome for submissions matching subjectId; '*' sets the default. */
  program(subjectId: SubjectId | '*', script: KycScript): void;
  /** Resolve a submission parked in manual review — the vendor-ops out-of-band path. */
  resolve(providerRef: string, outcome: 'approved' | 'rejected', reasonCode?: string): void;
  parked(): readonly {
    providerRef: string;
    subjectId: SubjectId;
    parkedAt: Date;
    reasonCode: KycPendReason;
  }[];
  reset(): void;
}

interface Submission {
  subjectId: SubjectId;
  script: KycScript;
  submittedAtMs: number;
  verdictSeq: number;
  parkedAt?: Date;
  resolvedAs?: { outcome: 'approved' | 'rejected'; reasonCode?: string };
}

export class SimulatedKycProvider implements KycProvider {
  readonly name = 'simulated';
  readonly #clock: Clock;
  readonly #scripts = new Map<string, KycScript>();
  readonly #subs = new Map<string, Submission>();
  #refSeq = 0;

  constructor(opts: { clock: Clock }) {
    this.#clock = opts.clock;
  }

  readonly control: SimulatedKycProviderControl = {
    program: (subjectId, script) => {
      this.#scripts.set(subjectId, script);
    },
    resolve: (providerRef, outcome, reasonCode) => {
      const sub = this.#subs.get(providerRef);
      if (sub === undefined) throw new Error(`no submission for ${providerRef}`);
      sub.resolvedAs = { outcome, ...(reasonCode !== undefined ? { reasonCode } : {}) };
    },
    parked: () =>
      [...this.#subs.entries()]
        .filter(([, s]) => s.parkedAt !== undefined && s.resolvedAs === undefined)
        .map(([providerRef, s]) => ({
          providerRef,
          subjectId: s.subjectId,
          parkedAt: s.parkedAt as Date,
          reasonCode: (s.script as { reasonCode?: KycPendReason }).reasonCode ?? 'document_quality',
        })),
    reset: () => {
      this.#scripts.clear();
      this.#subs.clear();
    },
  };

  async submit(submission: KycSubmission): Promise<KycSubmissionAck> {
    const script =
      this.#scripts.get(submission.subjectId) ?? this.#scripts.get('*') ?? { outcome: 'approved' as const };
    if (script.outcome === 'timeout' && script.onSubmit === true) {
      throw new KycProviderTimeoutError();
    }
    this.#refSeq += 1;
    const providerRef = `sim_${this.#refSeq}`;
    this.#subs.set(providerRef, {
      subjectId: submission.subjectId,
      script,
      submittedAtMs: this.#clock.nowMs(),
      verdictSeq: 0,
    });
    return { providerRef, acceptedAt: this.#clock.now() };
  }

  async poll(providerRef: string): Promise<KycVerdict> {
    const sub = this.#subs.get(providerRef);
    if (sub === undefined) throw new KycProviderUnavailableError();
    const script = sub.script;

    if (script.outcome === 'timeout') throw new KycProviderTimeoutError();

    sub.verdictSeq += 1;
    const verdictSeq = sub.verdictSeq;
    const dueAt = sub.submittedAtMs + (script.afterMs ?? 0);
    if (this.#clock.nowMs() < dueAt) return { outcome: 'pending', providerRef, verdictSeq };

    if (script.outcome === 'approved') {
      return { outcome: 'approved', providerRef, verdictSeq, decidedAt: this.#clock.now() };
    }
    if (script.outcome === 'rejected') {
      return {
        outcome: 'rejected',
        providerRef,
        verdictSeq,
        decidedAt: this.#clock.now(),
        reasonCode: script.reasonCode,
      };
    }

    // manual_review: parked until resolved out-of-band or by resolveAfterMs.
    if (sub.resolvedAs !== undefined) {
      return sub.resolvedAs.outcome === 'approved'
        ? { outcome: 'approved', providerRef, verdictSeq, decidedAt: this.#clock.now() }
        : {
            outcome: 'rejected',
            providerRef,
            verdictSeq,
            decidedAt: this.#clock.now(),
            reasonCode: (sub.resolvedAs.reasonCode ?? 'identity_not_verified') as KycRejectReason,
          };
    }
    if (
      script.resolveAfterMs !== undefined &&
      this.#clock.nowMs() >= dueAt + script.resolveAfterMs
    ) {
      const as = script.resolveAs ?? 'approved';
      return as === 'approved'
        ? { outcome: 'approved', providerRef, verdictSeq, decidedAt: this.#clock.now() }
        : {
            outcome: 'rejected',
            providerRef,
            verdictSeq,
            decidedAt: this.#clock.now(),
            reasonCode: 'identity_not_verified',
          };
    }
    sub.parkedAt ??= this.#clock.now();
    return { outcome: 'manual_review', providerRef, verdictSeq, reasonCode: script.reasonCode };
  }
}
