/**
 * `@app/clock` — the single notion of time (spec §12.1/R9).
 *
 * Every later split's saga timeouts, hold expiries and drivable simulators take a
 * `Clock`; `TestClock` is the only double. Core deliberately does NOT export a clock.
 */

export interface Clock {
  now(): Date;
  nowMs(): number;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  nowMs(): number {
    return Date.now();
  }
}

export const systemClock: Clock = new SystemClock();

export class TestClock implements Clock {
  #ms: number;

  constructor(start: Date = new Date(0)) {
    this.#ms = start.getTime();
  }

  now(): Date {
    return new Date(this.#ms);
  }

  nowMs(): number {
    return this.#ms;
  }

  // A NaN would poison #ms permanently and make every later comparison silently false —
  // an invisible failure inside a saga-timeout simulator.
  advance(ms: number): void {
    if (!Number.isFinite(ms)) throw new TypeError('TestClock.advance requires a finite ms');
    this.#ms += ms;
  }

  set(d: Date): void {
    if (!Number.isFinite(d.getTime())) throw new TypeError('TestClock.set requires a valid Date');
    this.#ms = d.getTime();
  }
}
