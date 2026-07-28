import { AppError, correlationId, log, toErrorBody, ValidationError } from '@app/core';
import { SerializationFailure, TxInDoubt } from '@app/db';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * §12.8's public shape. `@app/http` cannot import `@app/idempotency` — the package order is
 * `db → {http, auth, outbox} → idempotency`, so the import would be a cycle — hence the
 * structural cast. Section-09's `setIdempotencyDisposition` performs the identical write.
 */
interface IdempotencyContext {
  pk: string;
  requestId: string;
  disposition?: 'retain' | 'release';
}

function idempotencyOf(request: FastifyRequest): IdempotencyContext | null {
  const ctx = (request as unknown as { idempotency?: IdempotencyContext | null }).idempotency;
  return ctx ?? null;
}

/** `throw null` / `throw undefined` are legal; property access on them is not. */
function asRecord(err: unknown): { code?: unknown; statusCode?: unknown; validation?: unknown; validationContext?: unknown } {
  return typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : {};
}

/**
 * Fastify raises framework errors that already carry a correct 4xx `statusCode` and are NOT
 * AppErrors: FST_ERR_CTP_BODY_TOO_LARGE (413), FST_ERR_CTP_INVALID_MEDIA_TYPE (415), the
 * SyntaxError from malformed JSON (400). Falling through to 500 would make the bodyLimit
 * deliverable meaningless, pollute the 5xx SLO with client garbage, and tell a client to
 * retry a request that can never succeed.
 *
 * A FIXED message per status — never `err.message`, which can carry internals.
 */
const FRAMEWORK_4XX: Record<number, { code: string; message: string }> = {
  400: { code: 'invalid_request', message: 'the request could not be parsed' },
  405: { code: 'method_not_allowed', message: 'that method is not allowed on this route' },
  406: { code: 'not_acceptable', message: 'no acceptable response representation' },
  413: { code: 'payload_too_large', message: 'the request body is too large' },
  415: { code: 'unsupported_media_type', message: 'that content type is not supported' },
  429: { code: 'too_many_requests', message: 'too many requests' },
};

function classify(err: unknown): AppError {
  const e = asRecord(err);

  if (e.code === 'FST_ERR_VALIDATION' || Array.isArray(e.validation)) {
    const where = typeof e.validationContext === 'string' ? e.validationContext : 'body';
    return new ValidationError(
      `the request ${where} failed validation`,
      e.validation !== undefined ? { validation: e.validation } : undefined,
      err,
    );
  }

  if (err instanceof AppError) return err;

  const status = typeof e.statusCode === 'number' ? e.statusCode : undefined;
  if (status !== undefined && status >= 400 && status <= 499) {
    const mapped = FRAMEWORK_4XX[status] ?? {
      code: 'invalid_request',
      message: 'the request could not be processed',
    };
    return new AppError({
      code: mapped.code,
      httpStatus: status,
      message: mapped.message,
      cause: err,
    });
  }

  return new AppError({
    code: 'internal_error',
    httpStatus: 500,
    message: 'an unexpected error occurred',
    cause: err,
  });
}

export function errorHandler(err: unknown, request: FastifyRequest, reply: FastifyReply): void {
  // 1. §12.2 — mark the idempotency key RETAINED before anything else. The commit outcome is
  //    unknown, so the key must never be released for retry. Done even if the reply is
  //    already on the wire: the disposition is what matters, not the body.
  if (err instanceof TxInDoubt) {
    const idem = idempotencyOf(request);
    if (idem !== null) idem.disposition = 'retain';
  }

  const appError = classify(err);

  // 4xx is the client's problem, not an incident. Reserve `error` for 5xx so a malformed
  // body cannot page anyone.
  const logAt = appError.httpStatus >= 500 ? 'error' : 'warn';
  log[logAt]({ err, code: appError.code, httpStatus: appError.httpStatus }, 'request failed');

  // An error raised from an onSend hook can arrive after the payload started writing; a
  // second send would emit Fastify's own non-envelope shape.
  if (reply.sent || reply.raw.headersSent) return;

  // §8's failure table pairs a 503 write_conflict with Retry-After: 1.
  if (err instanceof SerializationFailure) reply.header('retry-after', '1');
  // RFC 7235 §3.1: a 401 must carry a challenge. (Hand-off recorded by section 07.)
  if (appError.httpStatus === 401) reply.header('www-authenticate', 'Bearer');

  // toErrorBody already enforces §12.13 — any httpStatus >= 500 gets the fixed generic
  // message and never the cause text. Do NOT re-implement that rule here.
  void reply.code(appError.httpStatus).send(toErrorBody(appError, correlationId()));
}

/** Same envelope for an unmatched route, so nothing on the wire is shaped differently. */
export function notFoundHandler(_request: FastifyRequest, reply: FastifyReply): void {
  const body = toErrorBody(
    new AppError({ code: 'not_found', httpStatus: 404, message: 'no such route' }),
    correlationId(),
  );
  void reply.code(404).send(body);
}
