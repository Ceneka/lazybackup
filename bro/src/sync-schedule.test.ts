import { describe, expect, test } from 'bun:test';
import { createSyncLoop, type LoopTimers } from './sync-schedule';

/** Timers that never fire on their own; the test decides when a timer runs. */
function fakeTimers() {
  let now = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  let nextId = 1;
  const timers: LoopTimers = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (handle) => {
      pending.delete(handle as number);
    },
  };
  /** Advance the clock and fire every timer that is due. */
  const advance = (ms: number) => {
    now += ms;
    for (const [id, timer] of [...pending]) {
      if (timer.at <= now && pending.delete(id)) timer.fn();
    }
  };
  return { timers, advance, pendingCount: () => pending.size, now: () => now };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('createSyncLoop', () => {
  test('reads the delay after each pass, so backoff applies right away', async () => {
    const f = fakeTimers();
    let failures = 0;
    const runs: number[] = [];
    const schedules: Array<number | null> = [];
    const loop = createSyncLoop({
      timers: f.timers,
      run: async () => {
        runs.push(f.now());
        failures += 1;
      },
      delayMs: () => 1000 * 2 ** failures,
      onSchedule: (at) => schedules.push(at),
    });
    await loop.wake();
    expect(runs).toEqual([0]);
    expect(schedules).toEqual([null, 2000]);
    f.advance(1999);
    await flush();
    expect(runs.length).toBe(1);
    f.advance(1);
    await flush();
    expect(runs).toEqual([0, 2000]);
  });

  test('wake runs immediately and replaces the pending timer', async () => {
    const f = fakeTimers();
    let runs = 0;
    const loop = createSyncLoop({
      timers: f.timers,
      run: async () => {
        runs += 1;
      },
      delayMs: () => 60_000,
    });
    await loop.wake();
    expect(f.pendingCount()).toBe(1);
    await loop.wake();
    expect(runs).toBe(2);
    expect(f.pendingCount()).toBe(1);
  });

  test('a wake during a running pass queues one follow-up pass instead of overlapping', async () => {
    const f = fakeTimers();
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    const releases: Array<() => void> = [];
    const loop = createSyncLoop({
      timers: f.timers,
      run: () => {
        runs += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<void>((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve();
          });
        });
      },
      delayMs: () => 60_000,
    });
    const first = loop.wake();
    const second = loop.wake();
    const third = loop.wake();
    expect(runs).toBe(1);
    releases[0]!();
    await flush();
    expect(runs).toBe(2);
    releases[1]!();
    await Promise.all([first, second, third]);
    expect(maxActive).toBe(1);
    expect(runs).toBe(2);
  });

  test('a throwing pass is reported and the loop keeps scheduling', async () => {
    const f = fakeTimers();
    const errors: unknown[] = [];
    let runs = 0;
    const loop = createSyncLoop({
      timers: f.timers,
      run: async () => {
        runs += 1;
        throw new Error('boom');
      },
      delayMs: () => 500,
      onError: (e) => errors.push(e),
    });
    await loop.wake();
    expect(errors).toHaveLength(1);
    expect(f.pendingCount()).toBe(1);
    f.advance(500);
    await flush();
    expect(runs).toBe(2);
  });
});
