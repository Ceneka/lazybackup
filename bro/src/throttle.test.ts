import { describe, expect, test } from 'bun:test';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { clampTransferKBps, throttleStream, TransferThrottle, type ThrottleClock } from './throttle';

/** Fake clock: sleep() advances time instantly, so no real waiting happens. */
function fakeClock() {
  let t = 0;
  const sleeps: number[] = [];
  const clock: ThrottleClock = {
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
  };
  return { clock, sleeps, advance: (ms: number) => (t += ms) };
}

describe('clampTransferKBps', () => {
  test('keeps whole numbers in range and maps junk to unlimited', () => {
    expect(clampTransferKBps(0)).toBe(0);
    expect(clampTransferKBps(-5)).toBe(0);
    expect(clampTransferKBps(1.9)).toBe(1);
    expect(clampTransferKBps('2048')).toBe(2048);
    expect(clampTransferKBps('nope')).toBe(0);
    expect(clampTransferKBps(undefined)).toBe(0);
    expect(clampTransferKBps(Number.NaN)).toBe(0);
    expect(clampTransferKBps(5_000_000)).toBe(1_000_000);
  });
});

describe('TransferThrottle', () => {
  test('unlimited never sleeps', async () => {
    const f = fakeClock();
    const bucket = new TransferThrottle(f.clock);
    await bucket.take(10_000_000);
    expect(f.sleeps).toEqual([]);
  });

  test('allows a one-second burst, then paces to the limit', async () => {
    const f = fakeClock();
    const bucket = new TransferThrottle(f.clock);
    bucket.setLimitKBps(1); // 1024 bytes/s
    await bucket.take(1024); // burst: no wait
    expect(f.sleeps).toEqual([]);
    await bucket.take(1024); // must wait one second for another 1024 bytes
    expect(f.sleeps).toEqual([1000]);
  });

  test('idle time refills the bucket, capped at one second of burst', async () => {
    const f = fakeClock();
    const bucket = new TransferThrottle(f.clock);
    bucket.setLimitKBps(1);
    await bucket.take(1024);
    f.advance(60_000); // long idle does not bank more than 1024 bytes
    await bucket.take(1024);
    expect(f.sleeps).toEqual([]);
    await bucket.take(512);
    expect(f.sleeps).toEqual([500]);
  });

  test('concurrent callers share one bucket', async () => {
    const f = fakeClock();
    const bucket = new TransferThrottle(f.clock);
    bucket.setLimitKBps(1);
    await Promise.all([bucket.take(1024), bucket.take(1024), bucket.take(1024)]);
    // The first is the burst; the next two must each wait for their share.
    expect(f.sleeps.reduce((a, b) => a + b, 0)).toBe(2000);
  });

  test('reconfiguring live changes the rate and 0 turns it off again', async () => {
    const f = fakeClock();
    const bucket = new TransferThrottle(f.clock);
    bucket.setLimitKBps(1);
    await bucket.take(1024);
    bucket.setLimitKBps(0);
    await bucket.take(1_000_000);
    expect(f.sleeps).toEqual([]);
    expect(bucket.limitBytesPerSecond).toBe(0);
    bucket.setLimitKBps(2);
    await bucket.take(2048);
    await bucket.take(2048);
    expect(f.sleeps).toEqual([1000]);
  });
});

describe('throttleStream', () => {
  test('passes every byte through in order and paces 40 KiB at 1 KiB/s', async () => {
    const f = fakeClock();
    const bucket = new TransferThrottle(f.clock);
    bucket.setLimitKBps(1);
    const input = Buffer.alloc(40 * 1024, 7);
    const out: Buffer[] = [];
    await pipeline(
      Readable.from([input.subarray(0, 25_000), input.subarray(25_000)]),
      throttleStream(bucket),
      async function (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) out.push(chunk);
      }
    );
    expect(Buffer.concat(out).equals(input)).toBe(true);
    // 40 KiB with a 1 KiB burst: about 39 seconds of waiting in total.
    const total = f.sleeps.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(38_900);
    expect(total).toBeLessThanOrEqual(39_100);
    // No single wait may approach the 60 s socket idle timeout.
    expect(Math.max(...f.sleeps)).toBeLessThanOrEqual(16_000);
  });

  test('unlimited streams add no sleeps', async () => {
    const f = fakeClock();
    const bucket = new TransferThrottle(f.clock);
    const out: Buffer[] = [];
    await pipeline(
      Readable.from([Buffer.alloc(100_000, 1)]),
      throttleStream(bucket),
      async function (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) out.push(chunk);
      }
    );
    expect(Buffer.concat(out).length).toBe(100_000);
    expect(f.sleeps).toEqual([]);
  });
});
