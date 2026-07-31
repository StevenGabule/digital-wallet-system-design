/**
 * Split 04 §4.1/§6.3 — the rail clock. `SystemRailClock` is a plain object with no database
 * access; `makeTestRailClock` is backed by the one-row `sim_clock` table so the test runner,
 * the API service and the pump agree on what time it is.
 *
 * `advance(by)`'s contract: when the promise resolves, every simulator event whose
 * `fire_at` fell inside the interval has fired and its rows are updated. The waiter polls
 * `pump_watermark`; when no external pump is moving it, it pumps INLINE (plan §1), so a
 * single-process suite needs no orchestration and a multi-process stack coordinates via
 * `FOR UPDATE SKIP LOCKED`.
 */
import { query, withTransaction } from '@app/db';
import { pumpOnce } from './sim/pump.ts';

export type Duration = { ms: number } | { days: number } | { businessDays: number };

export interface RailClock {
  now(): Promise<Date>;
  /** 'YYYY-MM-DD' in America/New_York — every rail deadline is quoted Eastern. */
  businessDate(): Promise<string>;
}

export interface ControllableRailClock extends RailClock {
  advance(by: Duration): Promise<void>;
  setTo(t: Date): Promise<void>;
  reset(): Promise<void>;
}

const NY_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function toBusinessDate(d: Date): string {
  return NY_DATE.format(d); // en-CA renders YYYY-MM-DD
}

export const SystemRailClock: RailClock = {
  async now(): Promise<Date> {
    return new Date();
  },
  async businessDate(): Promise<string> {
    return toBusinessDate(new Date());
  },
};

interface SimClockRow {
  offset_ms: string;
  frozen_at: Date | null;
  pump_watermark: Date | null;
}

async function readSimClock(): Promise<SimClockRow> {
  const { rows } = await query<SimClockRow>(
    `SELECT offset_ms::text AS offset_ms, frozen_at, pump_watermark FROM sim_clock WHERE id`,
  );
  if (rows[0] !== undefined) return rows[0];
  // useTestSchema TRUNCATEs between tests (the ensureChartOfAccounts lesson): the singleton
  // row is re-seeded on first touch rather than assumed.
  await query(`INSERT INTO sim_clock (id) VALUES (true) ON CONFLICT (id) DO NOTHING`);
  const { rows: healed } = await query<SimClockRow>(
    `SELECT offset_ms::text AS offset_ms, frozen_at, pump_watermark FROM sim_clock WHERE id`,
  );
  const row = healed[0];
  if (row === undefined) throw new Error('sim_clock row missing — migration 0011 not applied');
  return row;
}

const ADVANCE_TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 3600_000;

function isWeekend(businessDate: string): boolean {
  const dow = new Date(`${businessDate}T12:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
}

export function makeTestRailClock(): ControllableRailClock {
  async function now(): Promise<Date> {
    const row = await readSimClock();
    return row.frozen_at ?? new Date(Date.now() + Number(row.offset_ms));
  }

  async function advanceMs(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new Error('the clock never runs backwards: advance needs a positive duration');
    }
    await readSimClock(); // self-heal before locking
    await withTransaction(
      async (tx) => {
        await tx.query(`SELECT * FROM sim_clock WHERE id FOR UPDATE`);
        await tx.query(
          `UPDATE sim_clock SET offset_ms = offset_ms + $1, updated_at = now() WHERE id`,
          [ms],
        );
      },
      { isolation: 'serializable' },
    );
    const target = await now();

    // Wait for the watermark; self-pump when nothing else is pumping.
    const deadline = Date.now() + ADVANCE_TIMEOUT_MS;
    for (;;) {
      const fired = await pumpOnce(clock);
      const row = await readSimClock();
      const watermark = row.pump_watermark ?? new Date(0);
      if (watermark.getTime() >= target.getTime()) return;
      if (Date.now() > deadline) {
        throw new Error(
          `advance timed out: pump_watermark=${watermark.toISOString()} target=${target.toISOString()}`,
        );
      }
      if (fired === 0) await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  const clock: ControllableRailClock = {
    now,
    async businessDate(): Promise<string> {
      return toBusinessDate(await now());
    },
    async advance(by: Duration): Promise<void> {
      if ('ms' in by) {
        await advanceMs(by.ms);
        return;
      }
      if ('days' in by) {
        await advanceMs(by.days * DAY_MS);
        return;
      }
      // businessDays counts WEEKDAYS: advance a day at a time, skipping Sat/Sun, firing
      // intermediate events in order (they would fire anyway).
      let remaining = by.businessDays;
      if (remaining <= 0) throw new Error('advance needs a positive duration');
      while (remaining > 0) {
        await advanceMs(DAY_MS);
        if (!isWeekend(toBusinessDate(await now()))) remaining -= 1;
      }
    },
    async setTo(t: Date): Promise<void> {
      const current = await now();
      const delta = t.getTime() - current.getTime();
      if (delta <= 0) throw new Error('setTo rejects a past instant');
      await advanceMs(delta);
    },
    async reset(): Promise<void> {
      await query(
        `UPDATE sim_clock SET offset_ms = 0, frozen_at = NULL,
                pump_watermark = '-infinity', updated_at = now() WHERE id`,
      );
    },
  };
  return clock;
}
