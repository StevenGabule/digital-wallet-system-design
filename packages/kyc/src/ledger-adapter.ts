/**
 * Split 03, plan D3 — the real implementation of 02's `IdentityGate` port, and the
 * config-driven provider/screener factories a composition root binds.
 *
 * The recipient-vs-caller error mapping lives HERE so 02 carries zero KYC logic: a
 * `KycNotApprovedError` whose subject is not the initiator becomes
 * `403 recipient_kyc_required` (§5's fixed vocabulary).
 */
import type { IdentityGate } from '@app/ledger';
import { getConfig } from '@app/config';
import { log } from '@app/core';
import { systemClock, type Clock } from '@app/clock';
import { KycNotApprovedError, RecipientKycRequiredError } from './errors.ts';
import { screenMovement, type ScreeningDeps } from './screening.ts';
import { LogKycProvider, SimulatedKycProvider } from './providers.ts';
import { LogSanctionsScreener, SimulatedSanctionsScreener } from './screeners.ts';
import type { KycProvider, SanctionsScreener } from './types.ts';

export function p2pIdentityGate(deps: ScreeningDeps): IdentityGate {
  return {
    async screen(input) {
      try {
        const screening = await screenMovement(
          {
            refId: input.refId,
            initiatorId: input.initiatorUserId,
            counterparties: [
              { kind: 'user', subjectId: input.initiatorUserId },
              ...input.counterpartyUserIds.map((subjectId) => ({
                kind: 'user' as const,
                subjectId,
              })),
            ],
            amountCents: input.amountCents,
          },
          deps,
        );
        return { persist: (tx) => screening.persist(tx) };
      } catch (e) {
        if (e instanceof KycNotApprovedError && e.subjectId !== input.initiatorUserId) {
          throw new RecipientKycRequiredError(e.subjectId);
        }
        throw e;
      }
    },
  };
}

/** §6.6 — implementation selection is a config value, bound at the composition root. */
export function providerFromConfig(clock: Clock = systemClock): KycProvider {
  switch (getConfig().kyc.provider) {
    case 'log':
      return new LogKycProvider({ logger: log, clock });
    case 'simulated':
      return new SimulatedKycProvider({ clock });
    case 'vendor':
      throw new Error('kyc.provider=vendor is reserved: no vendor implementation exists yet');
  }
}

export function screenerFromConfig(clock: Clock = systemClock): SanctionsScreener {
  switch (getConfig().kyc.screener) {
    case 'log':
      return new LogSanctionsScreener({ logger: log });
    case 'simulated':
      return new SimulatedSanctionsScreener({ clock });
    case 'vendor':
      throw new Error('kyc.screener=vendor is reserved: no vendor implementation exists yet');
  }
}
