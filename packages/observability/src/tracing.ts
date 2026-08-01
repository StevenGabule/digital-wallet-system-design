/**
 * Split 13 §6.2 — the span model. One trace per synchronous request; a NEW, LINKED trace at
 * every asynchronous hop. `traceId` answers "where did this 620 ms go"; `correlationId`
 * answers "what happened to this money" — two questions, two identifiers.
 *
 * Spans buffer in-process (bounded, DROPPING on overflow) and flush outside every caller
 * transaction: tracing that can slow a ledger commit is a correctness risk wearing an
 * observability costume (§6.2).
 */
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getConfig } from '@app/config';
import { correlationId, counter, log, newId, runWithContext } from '@app/core';
import { getPool } from '@app/db';
import { opsQuery } from './ops-db.ts';
import type { DomainEvent } from '@app/outbox';

export interface SpanLink {
  readonly traceId: string;
  readonly reason: string;
}
export type SpanAttributes = Readonly<Record<string, string | number | boolean>>;

export interface Span {
  readonly traceId: string; // 32 hex
  readonly spanId: string; // 16 hex
  readonly parentSpanId: string | undefined;
  readonly name: string;
  setAttribute(k: string, v: string | number | boolean): void;
  addLink(link: SpanLink): void;
  setError(e: unknown): void;
  end(): void; // idempotent; a second call is a no-op, not a duplicate row
}

export type AnchorKind =
  | 'saga_id'
  | 'ref_id'
  | 'rail_op_id'
  | 'txn_id'
  | 'dispute_id'
  | 'network_case_id';

interface SpanRow {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  correlation_id: string;
  service: string;
  name: string;
  started_at: Date;
  ended_at: Date;
  duration_ms: number;
  status: 'ok' | 'error';
  attributes: Record<string, string | number | boolean>;
  links: SpanLink[];
}

const MAX_BUFFER = 10_000;
const buffer: SpanRow[] = [];
const dropped = counter('ops_spans_dropped_total');

const current = new AsyncLocalStorage<SpanImpl | undefined>();
const hex = (bytes: number): string => randomBytes(bytes).toString('hex');
export const ZERO_TRACE = '0'.repeat(32);

class SpanImpl implements Span {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly name: string;
  readonly sampled: boolean;
  private readonly startedAt = new Date();
  private readonly correlation = correlationId();
  private readonly attributes: Record<string, string | number | boolean> = {};
  private readonly links: SpanLink[] = [];
  private status: 'ok' | 'error' = 'ok';
  private ended = false;

  constructor(name: string, parent: SpanImpl | undefined, opts: { links?: readonly SpanLink[]; newTrace?: boolean; attrs?: SpanAttributes }) {
    this.name = name;
    this.spanId = hex(8);
    if (parent !== undefined && opts.newTrace !== true) {
      this.traceId = parent.traceId;
      this.parentSpanId = parent.spanId;
      this.sampled = parent.sampled;
    } else {
      this.traceId = hex(16);
      this.parentSpanId = undefined;
      // Head sampling: the decision is made once, at the root, and inherited.
      this.sampled = Math.random() * 100 < getConfig().ops.traceSamplePct;
    }
    for (const l of opts.links ?? []) this.links.push(l);
    for (const [k, v] of Object.entries(opts.attrs ?? {})) this.attributes[k] = v;
  }

  setAttribute(k: string, v: string | number | boolean): void {
    this.attributes[k] = v;
  }
  addLink(link: SpanLink): void {
    this.links.push(link);
  }
  setError(e: unknown): void {
    this.status = 'error';
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === 'string') this.attributes.pg_code = code;
    if (e instanceof Error) this.attributes.error = e.message.slice(0, 200);
  }
  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (!this.sampled) return;
    if (buffer.length >= MAX_BUFFER) {
      // §8 #5: dropped and counted, never retried into the request path.
      dropped.inc();
      return;
    }
    const endedAt = new Date();
    buffer.push({
      trace_id: this.traceId,
      span_id: this.spanId,
      parent_span_id: this.parentSpanId ?? null,
      correlation_id: this.correlation,
      service: getConfig().log.service,
      name: this.name,
      started_at: this.startedAt,
      ended_at: endedAt,
      duration_ms: Math.max(0, endedAt.getTime() - this.startedAt.getTime()),
      status: this.status,
      attributes: this.attributes,
      links: this.links,
    });
  }
}

export function startSpan(name: string, attrs?: SpanAttributes): Span {
  const span = new SpanImpl(name, current.getStore(), { ...(attrs !== undefined ? { attrs } : {}) });
  current.enterWith(span);
  return span;
}

/** A NEW root trace linked to whatever caused it. The rule at every async hop (§6.2). */
export function startLinkedTrace(
  name: string,
  links: readonly SpanLink[],
  attrs?: SpanAttributes,
): Span {
  const span = new SpanImpl(name, undefined, {
    links,
    newTrace: true,
    ...(attrs !== undefined ? { attrs } : {}),
  });
  current.enterWith(span);
  return span;
}

export function currentSpan(): Span | undefined {
  return current.getStore();
}

/** The current trace, or a zeroed id — never throws, never allocates a trace. */
export function currentTraceId(): string {
  return current.getStore()?.traceId ?? ZERO_TRACE;
}

export async function withSpan<T>(
  name: string,
  fn: (s: Span) => Promise<T>,
  attrs?: SpanAttributes,
): Promise<T> {
  const parent = current.getStore();
  const span = new SpanImpl(name, parent, { ...(attrs !== undefined ? { attrs } : {}) });
  try {
    return await current.run(span, () => fn(span));
  } catch (e) {
    span.setError(e);
    throw e;
  } finally {
    span.end(); // the parent is restored by ALS on both return and throw
  }
}

/**
 * Re-enters 01's RequestContext plus a LINKED trace for one consumed domain event. The
 * link target is derived, not carried: the producing request's root trace is the earliest
 * span sharing the event's correlation id. When it has not flushed yet (or has expired),
 * the link degrades to absent and the correlation id still joins the two segments — the
 * §6.2 rule that `correlationId` answers "what happened", `traceId` answers "where did the
 * time go".
 */
export async function withEventContext<T>(e: DomainEvent, fn: () => Promise<T>): Promise<T> {
  return runWithContext({ correlationId: e.correlationId, requestId: newId('req') }, async () => {
    const links: SpanLink[] = [];
    try {
      const { rows } = await opsQuery<{ trace_id: string }>(
        `SELECT trace_id FROM ops_spans WHERE correlation_id = $1 ORDER BY started_at LIMIT 1`,
        [e.correlationId],
      );
      const producer = rows[0]?.trace_id;
      if (producer !== undefined) links.push({ traceId: producer, reason: 'causal_producer' });
    } catch {
      // Linkage is observability, never load-bearing: proceed unlinked.
    }
    const span = new SpanImpl(`consumer.${e.type}`, undefined, {
      newTrace: true,
      links,
      attrs: { event_id: e.eventId },
    });
    try {
      return await current.run(span, fn);
    } catch (err) {
      span.setError(err);
      throw err;
    } finally {
      span.end();
    }
  });
}

/** Outbound headers for a rail call: X-Correlation-Id and traceparent (§6.1 hop 7). */
export function outboundHeaders(): Record<string, string> {
  const span = current.getStore();
  return {
    'X-Correlation-Id': correlationId(),
    traceparent: `00-${span?.traceId ?? ZERO_TRACE}-${span?.spanId ?? '0'.repeat(16)}-01`,
  };
}

/** Resolves an external identifier back to the trace that minted it (ops_trace_anchors). */
export async function resolveAnchor(
  kind: AnchorKind,
  value: string,
): Promise<{ correlationId: string; traceId: string } | undefined> {
  const { rows } = await opsQuery<{ correlation_id: string; trace_id: string }>(
    'SELECT correlation_id, trace_id FROM ops_trace_anchors WHERE anchor_kind = $1 AND anchor_value = $2',
    [kind, value],
  );
  const row = rows[0];
  return row === undefined
    ? undefined
    : { correlationId: row.correlation_id, traceId: row.trace_id };
}

/** Flush the buffered spans — called on a 500 ms timer by services and directly by tests.
 *  NEVER inside a caller's transaction, never on a request's pool connection lifetime. */
export async function flushSpans(): Promise<number> {
  if (buffer.length === 0) return 0;
  const batch = buffer.splice(0, buffer.length);
  // A DEDICATED connection under SET LOCAL ROLE wallet_ops (10's privileged-path shape):
  // span writes ride the ops role's grants, never the caller's, and never any caller's
  // transaction.
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE wallet_ops');
    const cols = batch.map(
      (_, i) =>
        `($${i * 12 + 1},$${i * 12 + 2},$${i * 12 + 3},$${i * 12 + 4},$${i * 12 + 5},$${i * 12 + 6},$${i * 12 + 7},$${i * 12 + 8},$${i * 12 + 9},$${i * 12 + 10},$${i * 12 + 11},$${i * 12 + 12})`,
    );
    await client.query(
      `INSERT INTO ops_spans
         (trace_id, span_id, parent_span_id, correlation_id, service, name, started_at,
          ended_at, duration_ms, status, attributes, links)
       VALUES ${cols.join(',')}
       ON CONFLICT (trace_id, span_id) DO NOTHING`,
      batch.flatMap((s) => [
        s.trace_id,
        s.span_id,
        s.parent_span_id,
        s.correlation_id,
        s.service,
        s.name,
        s.started_at,
        s.ended_at,
        s.duration_ms,
        s.status,
        JSON.stringify(s.attributes),
        JSON.stringify(s.links),
      ]),
    );
    await client.query('COMMIT');
    return batch.length;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    // §8 #5: the batch is never retried into the request path.
    dropped.inc(batch.length);
    log.warn({ err, dropped: batch.length }, 'span flush failed; batch dropped');
    return 0;
  } finally {
    client.release();
  }
}

/** Composition-root loop; 500 ms per §6.2. */
export function startSpanFlusher(): () => void {
  const timer = setInterval(() => {
    void flushSpans().catch(() => undefined);
  }, 500);
  timer.unref();
  return () => {
    clearInterval(timer);
    void flushSpans().catch(() => undefined);
  };
}

/** Test seam. */
export function spanBufferSize(): number {
  return buffer.length;
}
