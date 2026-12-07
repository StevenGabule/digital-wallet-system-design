/**
 * Split 14 §5 — the HTTP surface. Cardholder routes are owner-scoped and ride 06's `wallet:*`
 * scopes (plan D5); the processor's webhook sits OUTSIDE auth — its signature is the
 * authentication — and outside 01's idempotency, because its own event id is the key.
 */
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth, requireScopes } from '@app/auth';
import { idempotent, setIdempotencyDisposition } from '@app/idempotency';
import type { RiskGate } from '@app/ledger';
import { panGuard, type RailClock } from '@app/rails';
import {
  activateCard,
  cancelCard,
  getCard,
  issueCard,
  listAuthorizations,
  listCards,
  setCardFrozen,
  updateSpendingControls,
} from './cards.ts';
import { receiveNetworkMessage } from './network.ts';
import { authorizationView, cardView } from './repo.ts';
import { CardProcessorUnavailableError, type CardForm, type CardIssuingProcessor } from './types.ts';

export interface CardRoutesDeps {
  processor: CardIssuingProcessor;
  riskGate: RiskGate;
  clock?: RailClock;
}

/** §5: 64 KiB — Fastify answers 413 before the body is buffered past it. */
export const CARD_WEBHOOK_BODY_LIMIT = 64 * 1024;

type IdParams = { id: string };

function bodyOf(request: { body: unknown }): Record<string, unknown> {
  const b = request.body;
  return typeof b === 'object' && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

export function cardRoutes(deps: CardRoutesDeps): FastifyPluginAsync {
  return async (fastify) => {
    fastify.post(
      '/v1/cards',
      { preHandler: [requireScopes('wallet:write'), panGuard(), idempotent()] },
      async (request, reply) => {
        const principal = requireAuth(request);
        try {
          const card = await issueCard(principal, { form: bodyOf(request).form as CardForm }, { processor: deps.processor });
          return reply.status(201).send(cardView(card));
        } catch (e) {
          // Nothing committed: the processor failed before our transaction opened. The key is
          // released so the client's retry is a fresh attempt, not a replayed 503.
          if (e instanceof CardProcessorUnavailableError) setIdempotencyDisposition(request, 'release');
          throw e;
        }
      },
    );

    fastify.get('/v1/cards', { preHandler: [requireScopes('wallet:read')] }, async (request) => {
      const principal = requireAuth(request);
      const q = request.query as { includeCanceled?: string };
      const cards = await listCards(principal, { includeCanceled: q.includeCanceled === 'true' });
      return { cards: cards.map(cardView) };
    });

    fastify.get('/v1/cards/:id', { preHandler: [requireScopes('wallet:read')] }, async (request) => {
      const principal = requireAuth(request);
      const { id } = request.params as IdParams;
      return cardView(await getCard(principal, id));
    });

    fastify.post(
      '/v1/cards/:id/activate',
      { preHandler: [requireScopes('wallet:write'), panGuard()] },
      async (request) => {
        const principal = requireAuth(request);
        const { id } = request.params as IdParams;
        return cardView(await activateCard(principal, id, { last4: bodyOf(request).last4 }));
      },
    );

    for (const [verb, frozen] of [
      ['freeze', true],
      ['unfreeze', false],
    ] as const) {
      fastify.post(
        `/v1/cards/:id/${verb}`,
        { preHandler: [requireScopes('wallet:write'), panGuard()] },
        async (request) => {
          const principal = requireAuth(request);
          const { id } = request.params as IdParams;
          return cardView(await setCardFrozen(principal, id, frozen));
        },
      );
    }

    fastify.post(
      '/v1/cards/:id/cancel',
      { preHandler: [requireScopes('wallet:write'), panGuard()] },
      async (request) => {
        const principal = requireAuth(request);
        const { id } = request.params as IdParams;
        return cardView(await cancelCard(principal, id, bodyOf(request).reason));
      },
    );

    fastify.put(
      '/v1/cards/:id/controls',
      { preHandler: [requireScopes('wallet:write'), panGuard()] },
      async (request) => {
        const principal = requireAuth(request);
        const { id } = request.params as IdParams;
        const body = bodyOf(request);
        return cardView(
          await updateSpendingControls(principal, id, {
            perTransactionLimitCents: body.perTransactionLimitCents,
            dailyLimitCents: body.dailyLimitCents,
            blockedCategories: body.blockedCategories,
          }),
        );
      },
    );

    fastify.get(
      '/v1/cards/:id/authorizations',
      { preHandler: [requireScopes('wallet:read')] },
      async (request) => {
        const principal = requireAuth(request);
        const { id } = request.params as IdParams;
        const q = request.query as { status?: string };
        const rows = await listAuthorizations(principal, id, { status: q.status });
        return { authorizations: rows.map(authorizationView) };
      },
    );

    // ── The processor's webhook: raw bytes, scoped parser, no auth, no idempotency key.
    await fastify.register(async (scope) => {
      scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
        done(null, body);
      });
      scope.post('/webhooks/card-issuing', { bodyLimit: CARD_WEBHOOK_BODY_LIMIT }, async (request, reply) => {
        const response = await receiveNetworkMessage(
          {
            rawBody: Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0),
            signatureHeader: String(request.headers['x-issuing-signature'] ?? ''),
          },
          { riskGate: deps.riskGate, ...(deps.clock !== undefined ? { clock: deps.clock } : {}) },
        );
        return reply.status(200).send(response);
      });
    });
  };
}
