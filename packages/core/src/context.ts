import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  /** Inbound X-Correlation-Id, or minted. */
  readonly correlationId: string;
  /** Unique per attempt; owns the idempotency claim. */
  readonly requestId: string;
  readonly principalId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function currentContext(): RequestContext | undefined {
  return storage.getStore();
}

export function correlationId(): string {
  return storage.getStore()?.correlationId ?? 'unset';
}

/**
 * Section-08's `requestContextPlugin` needs this: an async Fastify `onRequest` hook's
 * `run()` scope dies with the hook (§12.10), so the context has to be entered rather than
 * wrapped. Exported here so section 08 does not reach into module internals.
 */
export function enterWithContext(ctx: RequestContext): void {
  storage.enterWith(ctx);
}
