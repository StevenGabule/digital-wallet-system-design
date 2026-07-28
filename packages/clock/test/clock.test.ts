import { describe, expect, it } from 'vitest';
import { SystemClock, systemClock, TestClock } from '../src/index.ts';

describe('TestClock', () => {
  it('starts at its seed', () => {
    const seed = new Date('2026-01-01T00:00:00.000Z');
    const c = new TestClock(seed);
    expect(c.nowMs()).toBe(seed.getTime());
    expect(c.now().toISOString()).toBe(seed.toISOString());
  });

  it('advance(ms) moves now()/nowMs() exactly', () => {
    const seed = new Date('2026-01-01T00:00:00.000Z');
    const c = new TestClock(seed);
    c.advance(1500);
    expect(c.nowMs()).toBe(seed.getTime() + 1500);
    expect(c.now().getTime()).toBe(seed.getTime() + 1500);
    c.advance(-500);
    expect(c.nowMs()).toBe(seed.getTime() + 1000);
  });

  it('set jumps', () => {
    const c = new TestClock(new Date('2026-01-01T00:00:00.000Z'));
    const target = new Date('2030-06-15T12:34:56.789Z');
    c.set(target);
    expect(c.nowMs()).toBe(target.getTime());
  });

  it('now() returns a fresh Date each call (no shared mutable instance)', () => {
    const c = new TestClock(new Date(0));
    const a = c.now();
    c.advance(1000);
    expect(a.getTime()).toBe(0);
    expect(c.now().getTime()).toBe(1000);
  });
});

describe('systemClock', () => {
  it('tracks real time and is non-decreasing across successive calls', () => {
    const a = systemClock.nowMs();
    const b = systemClock.nowMs();
    expect(b).toBeGreaterThanOrEqual(a);
    expect(Math.abs(a - Date.now())).toBeLessThan(5_000);
    expect(systemClock.now()).toBeInstanceOf(Date);
  });

  it('systemClock is a SystemClock', () => {
    expect(systemClock).toBeInstanceOf(SystemClock);
  });
});
