import { describe, expect, test } from 'bun:test';
import { TokenBucket, createThrottleTransform } from './throttle';

/** Feed `input` through the transform and resolve with the emitted bytes/wait log. */
async function run(
  input: Buffer,
  bytesPerSecond: number,
  options: { burstBytes?: number; sliceBytes?: number }
): Promise<{ output: Buffer; totalWaitMs: number; waits: number[] }> {
  let clock = 0;
  const waits: number[] = [];
  const stream = createThrottleTransform(bytesPerSecond, {
    burstBytes: options.burstBytes,
    sliceBytes: options.sliceBytes,
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
  });
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  const ended = new Promise<void>((resolve, reject) => {
    stream.once('end', () => resolve());
    stream.once('error', reject);
  });
  stream.end(input);
  await ended;
  return {
    output: Buffer.concat(chunks),
    waits,
    totalWaitMs: waits.reduce((sum, ms) => sum + ms, 0),
  };
}

describe('TokenBucket', () => {
  test('lets the initial burst through and then charges the rate', () => {
    let clock = 0;
    const bucket = new TokenBucket(100 * 1024, {
      burstBytes: 100 * 1024,
      now: () => clock,
    });

    // The first 100 KiB is free.
    expect(bucket.reserve(50 * 1024)).toBe(0);
    expect(bucket.reserve(50 * 1024)).toBe(0);

    // Steady state: each 50 KiB costs 0.5 s at 100 KiB/s.
    expect(bucket.reserve(50 * 1024)).toBeCloseTo(500, 5);
    clock += 500;
    expect(bucket.reserve(50 * 1024)).toBeCloseTo(500, 5);

    // Idling refills the bucket up to the burst cap.
    clock += 2000;
    expect(bucket.reserve(50 * 1024)).toBe(0);
  });

  test('rejects non-positive rates', () => {
    expect(() => new TokenBucket(0)).toThrow(/positive byte rate/);
  });
});

describe('createThrottleTransform', () => {
  test('passes bytes through unchanged and paces them at the target rate', async () => {
    const input = Buffer.alloc(300 * 1024, 7);
    const { output, totalWaitMs } = await run(input, 100 * 1024, {
      burstBytes: 100 * 1024,
      sliceBytes: 64 * 1024,
    });

    expect(output.length).toBe(input.length);
    expect(output.equals(input)).toBe(true);
    // (300 KiB - 100 KiB burst) at 100 KiB/s = 2 s.
    expect(totalWaitMs).toBeCloseTo(2000, 5);
  });

  test('a small file inside the burst does not wait', async () => {
    const input = Buffer.from('hello world');
    const { output, totalWaitMs } = await run(input, 1024 * 1024, {
      burstBytes: 64 * 1024,
    });
    expect(output.toString()).toBe('hello world');
    expect(totalWaitMs).toBe(0);
  });

  test('rejects an invalid rate', () => {
    expect(() => createThrottleTransform(0)).toThrow(/positive byte rate/);
  });
});
