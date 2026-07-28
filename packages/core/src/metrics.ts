import { ValidationError } from './errors.ts';
import { log, type Logger } from './logger.ts';

/**
 * §12.3: named counters and gauges held in-process, emitted as one structured log line
 * every 30 s and at shutdown. No prom-client, no /metrics route — split 13 owns any scrape
 * surface.
 *
 * Series 01 must be able to emit (later sections register them): db_pool_wait_ms,
 * db_pool_waiting, idempotency_complete_failed, outbox_poison_total, outbox_lag.
 */

export interface Counter {
  inc(n?: number): void;
  value(): number;
}

export interface Gauge {
  set(v: number): void;
  value(): number;
}

type Series = { kind: 'counter' | 'gauge'; value: number };

const registry = new Map<string, Series>();

function series(name: string, kind: 'counter' | 'gauge'): Series {
  const existing = registry.get(name);
  if (existing !== undefined) {
    if (existing.kind !== kind) {
      throw new ValidationError(`metric "${name}" is already registered as a ${existing.kind}`);
    }
    return existing;
  }
  const created: Series = { kind, value: 0 };
  registry.set(name, created);
  return created;
}

// Registration is idempotent per name: counter('x') twice returns the same handle.
const handles = new Map<string, Counter | Gauge>();

// Handles resolve their Series by name on every call rather than closing over it. The
// natural consumption pattern is `const lag = gauge('outbox_lag')` at module scope, and a
// later test's resetMetrics() would otherwise leave that handle mutating a detached object
// — its writes silently absent from every snapshot and emitted line.

export function counter(name: string): Counter {
  series(name, 'counter');
  const existing = handles.get(name);
  if (existing !== undefined) return existing as Counter;
  const handle: Counter = {
    inc(n = 1) {
      if (!Number.isFinite(n) || n < 0) {
        throw new ValidationError(`counter "${name}" increment must be a non-negative number`);
      }
      series(name, 'counter').value += n;
    },
    value: () => series(name, 'counter').value,
  };
  handles.set(name, handle);
  return handle;
}

export function gauge(name: string): Gauge {
  series(name, 'gauge');
  const existing = handles.get(name);
  if (existing !== undefined) return existing as Gauge;
  const handle: Gauge = {
    set(v) {
      if (!Number.isFinite(v)) {
        throw new ValidationError(`gauge "${name}" value must be finite`);
      }
      series(name, 'gauge').value = v;
    },
    value: () => series(name, 'gauge').value,
  };
  handles.set(name, handle);
  return handle;
}

export function snapshotMetrics(): Record<string, number> {
  return Object.fromEntries([...registry].map(([k, s]) => [k, s.value]));
}

export function emitMetrics(target: Logger = log): void {
  target.info({ metrics: snapshotMetrics() }, 'metrics');
}

/** Tests only — the registry is process-global by design. */
export function resetMetrics(): void {
  registry.clear();
  handles.clear();
}

export const METRICS_INTERVAL_MS = 30_000;

/**
 * Returns a stop function that emits one final line (the at-shutdown emission) and clears
 * the timer. The interval is unref'd so it never keeps the process alive.
 */
export function startMetricsEmitter(
  options: { intervalMs?: number; logger?: Logger } = {},
): () => void {
  const intervalMs = options.intervalMs ?? METRICS_INTERVAL_MS;
  const target = options.logger ?? log;
  const timer = setInterval(() => emitMetrics(target), intervalMs);
  timer.unref();

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    emitMetrics(target);
  };
}

export const metrics = {
  counter,
  gauge,
  snapshot: snapshotMetrics,
  emit: emitMetrics,
  start: startMetricsEmitter,
};
