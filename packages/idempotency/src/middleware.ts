import { requireAuth } from '@app/auth';
import { AppError, bodyHash, counter, currentContext, log, newId } from '@app/core';
import type { FastifyRequest, onSendHookHandler, preHandlerHookHandler } from 'fastify';
import { dynamoIdempotencyStore, type IdempotencyStore } from './store.ts';

/** §12.8. Decorated `null` per Fastify v5; the augmentation lives in index.ts. */
export type IdempotencyContext = {
  pk: string;
  requestId: string;
  disposition?: 'retain' | 'release';
};

const KEY_RE = /^[\x20-\x7E]{1,255}$/;
/** §12.7 — a stored response larger than this is not worth the record. */
const MAX_RESPONSE_BYTES = 64 * 1024;
const RETRY_AFTER = '1';

/**
 * `onSend` can be re-invoked when an error is thrown later in the send pipeline. A WeakSet
 * rather than a flag on the context keeps §12.8's pinned shape intact.
 */
const recorded = new WeakSet<IdempotencyContext>();

/** The store must never hold an already-computed, already-committed response hostage. */
const COMPLETION_DEADLINE_MS = 2_000;

async function withDeadline(p: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`idempotency store did not answer in ${COMPLETION_DEADLINE_MS}ms`)),
      COMPLETION_DEADLINE_MS,
    );
    timer.unref();
  });
  try {
    await Promise.race([p, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    p.catch(() => undefined);
  }
}

let store: IdempotencyStore | undefined;
function idempotencyStore(): IdempotencyStore {
  // The store itself reads config lazily per call, so one instance is safe across resets.
  store ??= dynamoIdempotencyStore();
  return store;
}

/**
 * These use the base `AppError` with the exact §5.2 code/status. The fixed-code subclasses
 * (`ValidationError` etc.) carry the WRONG codes for this table — do not use them here.
 */
const reject = (httpStatus: number, code: string, message: string): never => {
  throw new AppError({ code, httpStatus, message });
};

function countHeader(request: FastifyRequest, name: string): number {
  const raw = request.raw.rawHeaders;
  let n = 0;
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i]?.toLowerCase() === name) n += 1;
  }
  return n;
}

/**
 * The M3 protocol: absent → processing → completed.
 *
 * `processing` exists for exactly one reason — a retry arriving while the first attempt is
 * still inside its database transaction must be turned away (409), not raced into the ledger.
 *
 * Runs AFTER auth (`pk` needs `principal.userId`) and after body parsing, so a malformed body
 * is rejected 400 before any key is claimed and the client can retry with the same key.
 */
export const IDEMPOTENCY_COMPLETION_DECORATOR = 'idempotencyCompletionInstalled';

export function idempotent(): preHandlerHookHandler {
  return async function idempotentPreHandler(request, reply): Promise<void> {
    // Without the server-wide completion hook every claim stays `processing` forever: the
    // route would work exactly once per key and then 409 for 48 hours, with no error
    // anywhere. Fail loudly instead.
    if (!request.server.hasDecorator(IDEMPOTENCY_COMPLETION_DECORATOR)) {
      throw new AppError({
        code: 'internal_error',
        httpStatus: 500,
        message: 'idempotent() requires a server built by buildServer',
      });
    }
    const raw = request.headers['idempotency-key'];
    if (raw === undefined) {
      reject(400, 'idempotency_key_required', 'the Idempotency-Key header is required');
    }
    if (typeof raw !== 'string' || !KEY_RE.test(raw)) {
      reject(400, 'idempotency_key_invalid', 'the Idempotency-Key header is malformed');
    }
    // Node joins duplicate headers with ", ", so `Idempotency-Key: A` sent twice becomes the
    // key "A, A" — a DIFFERENT pk from "A". An intermediary that drops one duplicate would
    // then map the same client retry to two namespaces and execute twice.
    if (countHeader(request, 'idempotency-key') !== 1) {
      reject(400, 'idempotency_key_invalid', 'the Idempotency-Key header must appear once');
    }

    const principal = requireAuth(request);
    // Namespaced by userId: an unscoped key space lets one user's key collide with another's,
    // and the collision replays user A's stored body to user B. §12.16's `sub` grammar (no
    // `#`) is the upstream guard that keeps this split unambiguous.
    const pk = `${principal.userId}#${raw}`;
    const hash = bodyHash(request.body);
    const method = request.method;
    // The RESOLVED url, not `routeOptions.url`. The route pattern is identical for
    // `/wallets/wlt_A/transfers` and `/wallets/wlt_B/transfers`, so with the same key and
    // body the second request would be replayed the FIRST wallet's response — a transfer
    // the caller never requested, reported as a success. Path params and the query string
    // are part of the request's identity.
    const path = request.url;
    const requestId = currentContext()?.requestId ?? newId('req');
    const createdAt = Math.floor(Date.now() / 1000);

    let result;
    try {
      result = await idempotencyStore().claim({
        pk,
        bodyHash: hash,
        method,
        path,
        principalId: principal.userId,
        requestId,
        createdAt,
      });
    } catch (e) {
      // §12.14 / failure-mode 10: fail CLOSED. Throwing from the preHandler means the
      // handler never runs — no ledger work without a key.
      reply.header('retry-after', RETRY_AFTER);
      throw new AppError({
        code: 'idempotency_store_unavailable',
        httpStatus: 503,
        message: 'the idempotency store is unavailable; retry',
        cause: e,
      });
    }

    if (result.outcome === 'conflict') {
      const existing = result.existing;
      if (
        existing.principalId !== principal.userId ||
        existing.bodyHash !== hash ||
        existing.method !== method ||
        existing.path !== path
      ) {
        // ONE uniform response for all four variants: the key space must not become an
        // existence oracle that tells a caller WHICH attribute differed.
        reject(
          422,
          'idempotency_key_reused_with_different_body',
          'this Idempotency-Key was already used with a different request',
        );
      }
      if (existing.status === 'processing') {
        reply.header('retry-after', RETRY_AFTER);
        reject(409, 'request_still_processing', 'the original request is still in flight');
      }

      // A `completed` record missing either field is a corrupt-state invariant violation.
      // Synthesizing a 200 with an empty body on a money-moving POST would hand the caller
      // an unparseable "success".
      if (existing.statusCode === undefined || existing.response === undefined) {
        log.error({ pk }, 'completed idempotency record is missing its stored response');
        throw new AppError({
          code: 'idempotency_record_corrupt',
          httpStatus: 500,
          message: 'the stored response for this Idempotency-Key is unusable',
        });
      }
      // Replay (§12.7): the stored string goes out BYTE-IDENTICAL — never re-parsed and
      // re-serialized. The explicit content type matters: Fastify would send a raw string as
      // text/plain.
      reply.header('idempotent-replay', 'true');
      reply.header('content-type', 'application/json');
      await reply.code(existing.statusCode).send(existing.response);
      return;
    }

    // Claimed. A rejected or replayed request leaves `idempotency` null, which is exactly what
    // makes the completion hook a no-op for it — a conflicting 409 must never release the
    // OTHER attempt's claim (the requestId condition is the second fence).
    request.idempotency = { pk, requestId };
  };
}

/**
 * §12.2. Called by `@app/http`'s error handler when `err instanceof TxInDoubt`, before
 * serializing. A no-op on an unkeyed route, which can hit TxInDoubt too.
 */
export function setIdempotencyDisposition(
  req: FastifyRequest,
  d: 'retain' | 'release',
): void {
  const ctx = req.idempotency;
  if (ctx !== null && ctx !== undefined) ctx.disposition = d;
}

/**
 * Completion, at the point where the final status and serialized payload are both known.
 * Registered server-wide by `buildServer`; an immediate no-op on unkeyed requests.
 *
 * NEVER throws: the response goes out regardless. The money may already have moved — a stuck
 * key is recoverable, a double-post is not.
 */
export const idempotencyOnSend: onSendHookHandler = async (request, reply, payload) => {
  const ctx = request.idempotency;
  if (ctx === null || ctx === undefined) return payload;
  if (recorded.has(ctx)) return payload;
  recorded.add(ctx);

  // §12.2: TxInDoubt is never released. The key stays `processing` until the 48 h TTL, and
  // every retry gets a 409. Deliberate: the money may have moved.
  if (ctx.disposition === 'retain') return payload;

  const status = reply.statusCode;
  try {
    // Store 2xx and deterministic 4xx.
    const shouldStore = status >= 200 && status < 500 && status !== 409 && status !== 429;
    // A 5xx is released ONLY when the rollback is KNOWN — the error handler marks
    // 'release' for TxRolledBack and SerializationFailure. A bare status code carries no
    // information about whether the handler's transaction committed: a failure raised
    // AFTER the ledger commit (a preSerialization hook, a response-schema serializer, a
    // payload the serializer chokes on) also produces a 500. Releasing on that lets the
    // client's retry re-run the handler and move the money twice — reproduced before this
    // fix. Unknown 5xx therefore RETAINS: a stuck key is recoverable, a double-post is not.
    const knownRolledBack = ctx.disposition === 'release';
    const shouldRelease = status === 409 || status === 429 || (status >= 500 && knownRolledBack);
    if (shouldStore) {
      if (typeof payload !== 'string') {
        // A stream or Buffer means a route author used reply.hijack()/reply.raw, which is
        // forbidden on keyed routes (§12.7). Key left `processing` by design.
        counter('idempotency_complete_failed').inc();
        log.error({ pk: ctx.pk, status }, 'idempotent response payload was not a string');
        return payload;
      }
      if (Buffer.byteLength(payload, 'utf8') > MAX_RESPONSE_BYTES) {
        counter('idempotency_complete_failed').inc();
        log.error({ pk: ctx.pk, status }, 'idempotent response payload exceeds 64 KB');
        return payload;
      }
      await withDeadline(idempotencyStore().complete(ctx.pk, ctx.requestId, status, payload));
    } else if (shouldRelease) {
      await withDeadline(idempotencyStore().release(ctx.pk, ctx.requestId));
    } else {
      // An unknown 5xx: retained by design. Logged so a stuck key is diagnosable.
      log.warn({ pk: ctx.pk, status }, 'idempotency key retained after an unclassified 5xx');
    }
  } catch (err) {
    // Failure-mode 9, the safe direction: the response is still sent and the key is NOT
    // released.
    counter('idempotency_complete_failed').inc();
    log.error({ err, pk: ctx.pk, status }, 'idempotency completion failed');
  }
  return payload;
};
