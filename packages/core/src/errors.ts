/**
 * The system-wide error envelope: `{ error: { code, message, correlationId, details? } }`.
 *
 * CONTRACT: an `AppError` message is client-visible **by definition**. Never construct one
 * from a driver error string, a constraint name, or anything else that leaks schema shape.
 * Put that in the `cause` (which is logged) instead.
 */
export class AppError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(args: {
    code: string;
    httpStatus: number;
    message: string;
    details?: Record<string, unknown>;
    cause?: unknown;
  }) {
    super(args.message, args.cause !== undefined ? { cause: args.cause } : undefined);
    this.name = new.target.name;
    this.code = args.code;
    this.httpStatus = args.httpStatus;
    this.details = args.details;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super({
      code: 'invalid_request',
      httpStatus: 400,
      message,
      ...(details !== undefined ? { details } : {}),
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class UnauthenticatedError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super({
      code: 'unauthenticated',
      httpStatus: 401,
      message,
      ...(details !== undefined ? { details } : {}),
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class ForbiddenError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super({
      code: 'forbidden',
      httpStatus: 403,
      message,
      ...(details !== undefined ? { details } : {}),
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class NotFoundError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super({
      code: 'not_found',
      httpStatus: 404,
      message,
      ...(details !== undefined ? { details } : {}),
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

/** 409. Unlike its siblings the code is the caller's — conflicts are domain-specific. */
export class ConflictError extends AppError {
  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
    cause?: unknown,
  ) {
    super({
      code,
      httpStatus: 409,
      message,
      ...(details !== undefined ? { details } : {}),
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

/**
 * §12.13, binding: the one message any 5xx is allowed to put on the wire.
 * `TxRolledBack` / `TxInDoubt` causes carry Postgres constraint names; the real message
 * belongs in the log, which is the HTTP error handler's job, not this function's.
 */
export const GENERIC_5XX_MESSAGE = 'An internal error occurred.';

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    correlationId: string;
    details?: unknown;
  };
}

export function toErrorBody(e: unknown, correlationId: string): ErrorBody {
  const app = e instanceof AppError ? e : undefined;
  const code = app?.code ?? 'internal_error';

  // Fail closed: the real message escapes only when the status is *definitively* client-side.
  // A NaN or otherwise malformed httpStatus must take the generic branch, not slip past a
  // `>= 500` test.
  if (app === undefined || !(app.httpStatus < 500)) {
    return { error: { code, message: GENERIC_5XX_MESSAGE, correlationId } };
  }

  return {
    error: {
      code,
      message: app.message,
      correlationId,
      ...(app.details !== undefined ? { details: app.details } : {}),
    },
  };
}
