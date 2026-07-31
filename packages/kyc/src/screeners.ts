/**
 * Split 03 §4/§6.5 — the screener boundary. `Log` logs the FINGERPRINT of the query, never
 * the name, then returns clear. `Simulated` is drivable into clear · fuzzy · hit · timeout
 * and carries the list version that drives re-screening.
 */
import type { Logger } from '@app/core';
import type { Clock } from '@app/clock';
import { ScreeningUnavailableError } from './errors.ts';
import { nameFingerprint } from './crypto.ts';
import type { SanctionsScreener, ScreeningOutcome, ScreeningSubject } from './types.ts';

export function subjectQueryName(subject: ScreeningSubject): string {
  switch (subject.kind) {
    case 'user':
    case 'beneficial_owner':
      return subject.fullName;
    case 'merchant':
      return subject.legalName;
    case 'external_bank':
      return subject.accountHolderName;
    case 'card':
      return subject.cardholderName;
  }
}

export function subjectMatchKey(subject: ScreeningSubject): string {
  switch (subject.kind) {
    case 'user':
    case 'merchant':
      return subject.subjectId;
    case 'beneficial_owner':
      return subject.ownerId;
    case 'external_bank':
    case 'card':
      return subject.fundingSourceId;
  }
}

export class LogSanctionsScreener implements SanctionsScreener {
  readonly name = 'log';
  readonly #logger: Logger;

  constructor(opts: { logger: Logger }) {
    this.#logger = opts.logger;
  }

  async listVersion(): Promise<string> {
    return 'log-v1';
  }

  async screen(subject: ScreeningSubject): Promise<ScreeningOutcome> {
    const dob = 'dateOfBirth' in subject ? subject.dateOfBirth : '';
    this.#logger.info(
      {
        kind: subject.kind,
        queryFingerprint: nameFingerprint(subjectQueryName(subject), dob, 'US').toString('hex'),
      },
      'sanctions screen (log screener)',
    );
    return { decision: 'clear', listVersion: 'log-v1' };
  }
}

// ── Simulated ─────────────────────────────────────────────────────────────────────────────

export interface SimulatedSanctionsScreenerControl {
  addEntry(e: { entryId: string; list: string; name: string; dateOfBirth?: string }): void;
  /** Force an outcome regardless of the fixture list. `match` is a subjectId/fundingSourceId, or '*'. */
  program(
    match: string | '*',
    outcome: 'clear' | 'fuzzy' | 'hit' | 'timeout',
    opts?: { score?: number; delayMs?: number },
  ): void;
  /** Bump the list version — every approved subject becomes due for re-screen. */
  setListVersion(version: string): void;
  reset(): void;
}

interface Program {
  outcome: 'clear' | 'fuzzy' | 'hit' | 'timeout';
  score?: number;
  delayMs?: number;
}

export class SimulatedSanctionsScreener implements SanctionsScreener {
  readonly name = 'simulated';
  readonly #entries: { entryId: string; list: string; name: string; dateOfBirth?: string }[] = [];
  readonly #programs = new Map<string, Program>();
  #version = 'v1';
  /** For assertions like `cached path does no screener call`. */
  callCount = 0;

  // The clock is part of the constructor contract (§4) even though the poll-based simulator
  // needs no timers; delayMs is compared against the caller's timeoutMs budget directly.
  constructor(_opts: { clock: Clock }) {}

  readonly control: SimulatedSanctionsScreenerControl = {
    addEntry: (e) => {
      this.#entries.push(e);
    },
    program: (match, outcome, opts) => {
      this.#programs.set(match, { outcome, ...opts });
    },
    setListVersion: (version) => {
      this.#version = version;
    },
    reset: () => {
      this.#entries.length = 0;
      this.#programs.clear();
      this.#version = 'v1';
      this.callCount = 0;
    },
  };

  async listVersion(): Promise<string> {
    return this.#version;
  }

  async screen(
    subject: ScreeningSubject,
    opts: { timeoutMs: number },
  ): Promise<ScreeningOutcome> {
    this.callCount += 1;
    const program =
      this.#programs.get(subjectMatchKey(subject)) ?? this.#programs.get('*');

    if (program !== undefined) {
      if (program.outcome === 'timeout') throw new ScreeningUnavailableError();
      if (program.delayMs !== undefined && program.delayMs > opts.timeoutMs) {
        throw new ScreeningUnavailableError();
      }
      if (program.outcome === 'clear') return { decision: 'clear', listVersion: this.#version };
      return {
        decision: program.outcome,
        listVersion: this.#version,
        score: program.score ?? (program.outcome === 'hit' ? 0.99 : 0.82),
        matchedList: 'OFAC_SDN',
        matchedEntryId: `sim-${subjectMatchKey(subject)}`,
      };
    }

    // Fixture list: an exact normalized name match is a hit. Fuzzy outcomes are driven via
    // program() — a similarity model inside a simulator would be testing the simulator.
    const name = subjectQueryName(subject).normalize('NFKD').toUpperCase().trim();
    const entry = this.#entries.find((e) => e.name.normalize('NFKD').toUpperCase().trim() === name);
    if (entry !== undefined) {
      return {
        decision: 'hit',
        listVersion: this.#version,
        score: 0.99,
        matchedList: entry.list,
        matchedEntryId: entry.entryId,
      };
    }
    return { decision: 'clear', listVersion: this.#version };
  }
}
