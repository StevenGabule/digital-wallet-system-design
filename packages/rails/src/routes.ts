/** Split 04 §5 — the funding-sources HTTP surface. panGuard + idempotent() per §6.1/§6.9. */
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth, requireScopes } from '@app/auth';
import { ValidationError } from '@app/core';
import { idempotent } from '@app/idempotency';
import { panGuard } from './pan-guard.ts';
import {
  fsView,
  getOwnedFundingSource,
  linkFundingSource,
  listFundingSources,
  unlinkFundingSource,
  verifyMicroDeposits,
  type LinkDeps,
  type LinkRequest,
} from './linking.ts';
import { fundingSourceReader } from './reader.ts';

export function fundingSourceRoutes(deps: LinkDeps): FastifyPluginAsync {
  return async (fastify) => {
    fastify.post(
      '/v1/funding-sources',
      { preHandler: [requireScopes('funding_sources:write'), panGuard(), idempotent()] },
      async (request, reply) => {
        const principal = requireAuth(request);
        const body = request.body as Partial<LinkRequest> & { kind?: string };
        if (body.kind !== 'bank' && body.kind !== 'card') {
          throw new ValidationError('kind must be bank or card', { code: 'invalid_body' });
        }
        if (body.kind === 'bank') {
          const verification = (body as { verification?: string }).verification;
          if (typeof (body as { linkToken?: string }).linkToken !== 'string' ||
              (verification !== 'instant' && verification !== 'micro_deposit')) {
            throw new ValidationError('bank links need linkToken and verification', { code: 'invalid_body' });
          }
        } else if (typeof (body as { processorToken?: string }).processorToken !== 'string') {
          throw new ValidationError('card links need processorToken', { code: 'invalid_body' });
        }
        const source = await linkFundingSource(principal.userId, body as LinkRequest, deps);
        return reply.status(201).send(fsView(source));
      },
    );

    fastify.get(
      '/v1/funding-sources',
      { preHandler: [requireScopes('funding_sources:read')] },
      async (request) => {
        const principal = requireAuth(request);
        const includeUnlinked =
          (request.query as { includeUnlinked?: string }).includeUnlinked === 'true' &&
          principal.scopes.includes('support:funding_sources:read');
        const sources = await listFundingSources(principal.userId, includeUnlinked);
        return { fundingSources: sources.map(fsView) };
      },
    );

    fastify.get(
      '/v1/funding-sources/:id',
      { preHandler: [requireScopes('funding_sources:read')] },
      async (request) => {
        const principal = requireAuth(request);
        const { id } = request.params as { id: string };
        return fsView(await getOwnedFundingSource(principal.userId, id, fundingSourceReader));
      },
    );

    fastify.post(
      '/v1/funding-sources/:id/verify',
      { preHandler: [requireScopes('funding_sources:write'), panGuard()] },
      async (request) => {
        const principal = requireAuth(request);
        const { id } = request.params as { id: string };
        const amounts = (request.body as { amountsCents?: unknown }).amountsCents;
        if (
          !Array.isArray(amounts) || amounts.length !== 2 ||
          !amounts.every((a) => Number.isInteger(a) && a >= 1 && a <= 99)
        ) {
          throw new ValidationError('amountsCents must be two integers between 1 and 99');
        }
        const source = await verifyMicroDeposits(
          principal.userId,
          id,
          amounts as [number, number],
          deps,
        );
        return fsView(source);
      },
    );

    fastify.delete(
      '/v1/funding-sources/:id',
      { preHandler: [requireScopes('funding_sources:write')] },
      async (request, reply) => {
        const principal = requireAuth(request);
        const { id } = request.params as { id: string };
        await unlinkFundingSource(principal.userId, id);
        return reply.status(204).send();
      },
    );
  };
}
