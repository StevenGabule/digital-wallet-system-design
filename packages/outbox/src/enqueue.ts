import { currentContext, ValidationError } from '@app/core';
import type { Tx } from '@app/db';

/** `<aggregate>.<past-tense-verb>`, e.g. `transfer.completed`. Also a DB CHECK. */
const TYPE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const AGGREGATE_MAX = 64;
/** EventBridge caps a PutEvents entry at 256 KB; a larger payload could only ever poison. */
const PAYLOAD_MAX_BYTES = 240 * 1024;

/**
 * Postgres `jsonb` rejects both of these outright, and it does so *inside the caller's
 * transaction* — the exact opaque-TxRolledBack outcome validate-first exists to prevent.
 * Verified against postgres:16: a NUL byte gives "unsupported Unicode escape sequence",
 * a lone surrogate gives "Unicode low surrogate must follow a high surrogate".
 */
const NUL_ESCAPE_RE = /\\u0000/i;
const HIGH_SURROGATE = String.raw`\\ud[89ab][0-9a-f]{2}`;
const LOW_SURROGATE = String.raw`\\ud[c-f][0-9a-f]{2}`;
const LONE_SURROGATE_RE = new RegExp(
  `${HIGH_SURROGATE}(?!${LOW_SURROGATE})|(?<!${HIGH_SURROGATE})${LOW_SURROGATE}`,
  'i',
);

function serializePayload(payload: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(payload);
  } catch (cause) {
    // BigInt and circular structures throw a bare TypeError, which is not an AppError and
    // would reach the caller as a 500 instead of the 400-class error the plan mandates.
    throw new ValidationError('event payload is not JSON-serializable', undefined, cause);
  }

  // Covers undefined, functions, symbols, and anything whose toJSON returns one.
  if (json === undefined || !json.startsWith('{')) {
    throw new ValidationError('event payload must serialize to a JSON object');
  }
  if (NUL_ESCAPE_RE.test(json)) {
    throw new ValidationError('event payload must not contain NUL characters');
  }
  if (LONE_SURROGATE_RE.test(json)) {
    throw new ValidationError('event payload must not contain unpaired surrogates');
  }
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > PAYLOAD_MAX_BYTES) {
    // An oversized payload would commit, be rejected per-entry maxAttempts times, and then
    // vanish as poison. Reject it while the error can still be a clean 400.
    throw new ValidationError(`event payload exceeds ${PAYLOAD_MAX_BYTES} bytes`, { bytes });
  }
  return json;
}

/**
 * The ONLY way any split ever produces a domain event.
 *
 * VALIDATE BEFORE THE INSERT. Letting a CHECK constraint — or jsonb's own parser — fire would
 * abort the caller's ledger transaction and surface as an opaque `TxRolledBack`; validating
 * first raises a clear 400-class error and leaves the caller's transaction alive to commit
 * other work.
 *
 * The validation is over the SERIALIZED form, not the JS value. Validating the object alone
 * is not enough: `{ toJSON: () => 5 }` is a plain object that serializes to a number and
 * trips `jsonb_typeof(payload) = 'object'`.
 *
 * Returns `void` deliberately: the caller never learns the `event_id`, because nothing
 * inside a transaction may branch on it.
 *
 * `tx` is `@app/db`'s nominal brand — `enqueueEvent(pool, …)` is a compile error
 * (`tx-nominal.type-test.ts`).
 */
export async function enqueueEvent(
  tx: Tx,
  e: { type: string; aggregateId: string; payload: unknown },
): Promise<void> {
  if (!TYPE_RE.test(e.type)) {
    throw new ValidationError('event type must be <aggregate>.<verb> in lowercase snake case', {
      type: e.type,
    });
  }
  if (e.aggregateId.length < 1 || e.aggregateId.length > AGGREGATE_MAX) {
    throw new ValidationError(`aggregateId must be 1–${AGGREGATE_MAX} characters`, {
      length: e.aggregateId.length,
    });
  }

  const payloadJson = serializePayload(e.payload);

  // Read from the ambient context, never from the caller's arguments. The column is NOT
  // NULL and a missing context is a programming error; an over-64-char value is left to the
  // DB CHECK (§12.16).
  const ctx = currentContext();
  if (ctx === undefined) {
    throw new ValidationError('enqueueEvent requires an ambient RequestContext');
  }

  await tx.query(
    'INSERT INTO outbox_events (type, aggregate_id, payload, correlation_id) VALUES ($1, $2, $3::jsonb, $4)',
    [e.type, e.aggregateId, payloadJson, ctx.correlationId],
  );
}
