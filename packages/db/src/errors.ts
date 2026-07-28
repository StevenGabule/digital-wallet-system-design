import { AppError } from '@app/core';

export const PgErrorCode = {
  SerializationFailure: '40001',
  DeadlockDetected: '40P01',
  UniqueViolation: '23505',
  ForeignKeyViolation: '23503',
  CheckViolation: '23514',
  NotNullViolation: '23502',
  AdminShutdown: '57P01',
  QueryCanceled: '57014',
} as const;

function codeOf(e: unknown): string | undefined {
  const code = (e as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

export function isSerializationFailure(e: unknown): boolean {
  const code = codeOf(e);
  return code === PgErrorCode.SerializationFailure || code === PgErrorCode.DeadlockDetected;
}

/**
 * Connection-level failures. Only these turn a mid-COMMIT error into `TxInDoubt`: a
 * server-side error raised *before* COMMIT was sent is still a clean rollback.
 */
const CONNECTION_SQLSTATES = new Set([
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  '57P01', // admin_shutdown  (pg_terminate_backend lands here)
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
]);

const CONNECTION_ERRNOS = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTCONN', 'ECONNREFUSED']);

export function isConnectionError(e: unknown): boolean {
  const code = codeOf(e);
  if (code !== undefined && (CONNECTION_SQLSTATES.has(code) || CONNECTION_ERRNOS.has(code))) {
    return true;
  }
  // The driver surfaces a socket death as a plain Error with no SQLSTATE.
  const message = e instanceof Error ? e.message : '';
  return (
    message.includes('Connection terminated') ||
    message.includes('terminating connection') ||
    message.includes('server closed the connection') ||
    message.includes('socket hang up') ||
    message.includes('Client has encountered a connection error')
  );
}

/**
 * Nothing committed — guaranteed. An `AppError` message is client-visible by definition, so
 * these carry the driver error on `cause` (logs only) and never in the message; §12.13 gives
 * every 5xx a fixed generic message on the wire regardless.
 */
export class TxRolledBack extends AppError {
  constructor(cause?: unknown) {
    super({
      code: 'tx_rolled_back',
      httpStatus: 500,
      message: 'the transaction was rolled back',
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

/**
 * The commit outcome is UNKNOWN — the connection died while COMMIT was in flight. No
 * rollback, no retry. Downstream, §12.2's never-release rule treats this as "may have
 * committed".
 */
export class TxInDoubt extends AppError {
  constructor(cause?: unknown) {
    super({
      code: 'tx_in_doubt',
      httpStatus: 500,
      message: 'the transaction outcome is unknown',
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export class SerializationFailure extends AppError {
  constructor(attempts: number, cause?: unknown) {
    super({
      code: 'write_conflict',
      httpStatus: 503,
      message: 'the write conflicted with a concurrent transaction; retry',
      details: { attempts },
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

/**
 * A silent join would make the retry loop re-run only the inner half of the work.
 */
export class NestedTransactionError extends AppError {
  constructor() {
    super({
      code: 'nested_transaction',
      httpStatus: 500,
      message: 'withTransaction cannot be nested',
    });
  }
}

/** Never re-applied, never auto-repaired — a new migration file is the fix. */
export class MigrationChecksumMismatch extends AppError {
  constructor(version: string) {
    super({
      code: 'migration_checksum_mismatch',
      httpStatus: 500,
      message: `migration ${version} has already been applied but its contents changed`,
      details: { version },
    });
  }
}
