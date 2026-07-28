import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  counter,
  createLogger,
  emitMetrics,
  gauge,
  type Logger,
  METRICS_INTERVAL_MS,
  resetMetrics,
  snapshotMetrics,
  startMetricsEmitter,
} from '../src/index.ts';

function capture(): { lines: Record<string, unknown>[]; logger: Logger } {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: {
      write(chunk: string) {
        lines.push(JSON.parse(chunk) as Record<string, unknown>);
      },
    },
  });
  return { lines, logger };
}

beforeEach(() => {
  resetMetrics();
});

describe('registration is idempotent per name', () => {
  it('counter(x) twice yields the same series', () => {
    const a = counter('x');
    a.inc();
    const b = counter('x');
    b.inc(2);
    expect(a).toBe(b);
    expect(snapshotMetrics().x).toBe(3);
  });

  it('gauge(y) twice yields the same series', () => {
    const a = gauge('y');
    a.set(5);
    const b = gauge('y');
    expect(a).toBe(b);
    expect(b.value()).toBe(5);
  });

  it('a name cannot be both a counter and a gauge', () => {
    counter('z');
    expect(() => gauge('z')).toThrow();
  });
});

describe('accumulation', () => {
  it('inc accumulates and defaults to 1', () => {
    const c = counter('db_pool_wait_ms');
    c.inc();
    c.inc();
    c.inc(8);
    expect(c.value()).toBe(10);
  });

  it('inc rejects a non-finite or negative delta', () => {
    const c = counter('c');
    expect(() => c.inc(-1)).toThrow();
    expect(() => c.inc(NaN)).toThrow();
  });

  it('set replaces', () => {
    const g = gauge('db_pool_waiting');
    g.set(3);
    g.set(1);
    expect(g.value()).toBe(1);
  });
});

describe('emission', () => {
  it('the emitted line carries all registered series', () => {
    const { lines, logger } = capture();
    counter('idempotency_complete_failed').inc(2);
    counter('outbox_poison_total').inc();
    gauge('outbox_lag').set(1234);
    gauge('db_pool_waiting').set(0);

    emitMetrics(logger);

    expect(lines).toHaveLength(1);
    const metrics = lines[0]?.metrics as Record<string, number>;
    expect(metrics).toEqual({
      idempotency_complete_failed: 2,
      outbox_poison_total: 1,
      outbox_lag: 1234,
      db_pool_waiting: 0,
    });
  });

  it('emits even when nothing is registered', () => {
    const { lines, logger } = capture();
    emitMetrics(logger);
    expect(lines[0]?.metrics).toEqual({});
  });

  it('defaults to a 30 s period (§12.3)', () => {
    expect(METRICS_INTERVAL_MS).toBe(30_000);
  });

  it('emits periodically on its own interval', () => {
    vi.useFakeTimers();
    try {
      const { lines, logger } = capture();
      counter('a').inc();
      const stop = startMetricsEmitter({ logger });
      expect(lines).toHaveLength(0);
      vi.advanceTimersByTime(30_000);
      expect(lines).toHaveLength(1);
      vi.advanceTimersByTime(60_000);
      expect(lines).toHaveLength(3);
      stop();
      expect(lines).toHaveLength(4); // the at-shutdown emission
      vi.advanceTimersByTime(120_000);
      expect(lines).toHaveLength(4); // ...and the timer really is cleared
    } finally {
      vi.useRealTimers();
    }
  });

  it('unrefs the interval so it never keeps the process alive', () => {
    vi.useFakeTimers();
    try {
      const { logger } = capture();
      const spy = vi.spyOn(globalThis, 'setInterval');
      const stop = startMetricsEmitter({ logger });
      const timer = spy.mock.results[0]?.value as { hasRef(): boolean };
      expect(timer.hasRef()).toBe(false);
      stop();
      spy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop() flushes a final line and is idempotent', () => {
    const { lines, logger } = capture();
    counter('a').inc();
    const stop = startMetricsEmitter({ intervalMs: 1_000, logger });
    stop();
    expect(lines).toHaveLength(1);
    expect((lines[0]?.metrics as Record<string, number>).a).toBe(1);
    stop();
    expect(lines).toHaveLength(1);
  });
});

describe('resetMetrics does not orphan handles already handed out', () => {
  it('a module-scope handle keeps writing to the live registry after a reset', () => {
    // The natural pattern is `const lag = gauge('outbox_lag')` at module scope; a later
    // test file's beforeEach(resetMetrics) must not silently detach it.
    const lag = gauge('outbox_lag');
    const poison = counter('outbox_poison_total');
    lag.set(5);
    poison.inc(2);

    resetMetrics();
    expect(snapshotMetrics()).toEqual({});

    lag.set(9);
    poison.inc();
    expect(snapshotMetrics()).toEqual({ outbox_lag: 9, outbox_poison_total: 1 });
    expect(lag.value()).toBe(9);
  });
});
