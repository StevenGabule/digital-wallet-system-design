import type { IdempotencyContext } from './middleware.ts';

export {
  IDEMPOTENCY_COMPLETION_DECORATOR,
  idempotencyOnSend,
  idempotent,
  type IdempotencyContext,
  setIdempotencyDisposition,
} from './middleware.ts';
export {
  type ClaimResult,
  dynamoIdempotencyStore,
  IDEMPOTENCY_TTL_SECONDS,
  type IdempotencyRecord,
  type IdempotencyStore,
} from './store.ts';

declare module 'fastify' {
  interface FastifyRequest {
    // §12.8: decorated `null` per Fastify v5.
    idempotency: IdempotencyContext | null;
  }
}
