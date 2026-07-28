import pino from 'pino';
import { currentContext } from './context.ts';

export interface Logger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
  child(bindings: Record<string, unknown>): Logger;
}

/**
 * Spec §6.5, fixed here so no split has to remember them.
 *
 * KNOWN, ACCEPTED LIMITATION: fast-redact's `*` wildcard is single-level, so a sensitive
 * field nested two levels deep (`{ outer: { inner: { pan } } }`) is NOT redacted. This is
 * documented by a test that asserts the gap rather than engineered around. Redaction is the
 * second layer; the real control is the schema-level no-PAN rule owned by split 04.
 * Upgrade trigger: the first log call site that nests payloads two deep — the fix is a
 * ~20-line recursive scrub serializer, paid per line.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["idempotency-key"]',
  '*.token',
  '*.accessToken',
  '*.pan',
  '*.cardNumber',
  '*.cvv',
  '*.ssn',
  '*.taxId',
  '*.dob',
  '*.accountNumber',
  '*.routingNumber',
];

/** Merged into every line with no call site passing them. */
function contextMixin(): Record<string, unknown> {
  const ctx = currentContext();
  if (ctx === undefined) return {};
  return {
    correlationId: ctx.correlationId,
    requestId: ctx.requestId,
    ...(ctx.principalId !== undefined ? { principalId: ctx.principalId } : {}),
  };
}

export interface LoggerOptions {
  level?: string;
  /** Anything with a `write(chunk: string)`. Tests pass an in-memory collector. */
  destination?: { write(chunk: string): void };
}

/**
 * Returns the full pino logger (structurally a `Logger`, plus `level`, `fatal`, `trace`,
 * `silent`) — section-03 needs to apply the configured level and section-08 needs a
 * FastifyBaseLogger. The pinned export `log` stays typed as the narrow `Logger`.
 */
export function createLogger(options: LoggerOptions = {}): pino.Logger {
  const opts = {
    level: options.level ?? 'info',
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    mixin: contextMixin,
    base: {},
  };
  // `service` comes from config, which does not exist yet (section 03) and which core must
  // never read directly. Consumers bind it with `child({ service })`.
  return options.destination !== undefined
    ? pino(opts, options.destination as pino.DestinationStream)
    : pino(opts);
}

export const log: Logger = createLogger();
