/**
 * Dependency-free byte-rate limiter for backup transfers that flow through
 * Node streams (S3 uploads, direct Bro Space uploads, SSH archive pushes).
 *
 * A token bucket paces the stream: the first `burstBytes` are free, everything
 * after that waits at the configured byte rate. The transform never buffers the
 * whole file — it pushes one slice at a time and delays the callback, so
 * upstream sees backpressure and remote producers (SSH stdout pipelines) slow
 * down too.
 */
import { createReadStream } from 'fs';
import { PassThrough, Transform, type TransformCallback } from 'stream';
import { pipeline } from 'stream/promises';

/** Largest slice pushed per tick; keeps delayed callbacks short. */
export const THROTTLE_DEFAULT_SLICE_BYTES = 64 * 1024;

/** A rate spike up to this size is allowed regardless of the sustained rate. */
export const THROTTLE_MAX_BURST_BYTES = 4 * 1024 * 1024;

export type TokenBucketOptions = {
  /** Bytes that may pass before pacing starts (default: one second of data). */
  burstBytes?: number;
  /** Injectable clock (tests). */
  now?: () => number;
};

/**
 * Classic token bucket. `reserve` debits the bucket and returns how long the
 * caller must wait before sending those bytes, so a caller that always waits
 * the returned time keeps the exact average rate (the initial burst excepted).
 */
export class TokenBucket {
  readonly bytesPerSecond: number;
  private readonly burstBytes: number;
  private readonly now: () => number;
  private tokens: number;
  private lastRefillMs: number;

  constructor(bytesPerSecond: number, options: TokenBucketOptions = {}) {
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
      throw new Error('Bandwidth throttle requires a positive byte rate');
    }
    this.bytesPerSecond = bytesPerSecond;
    this.burstBytes = Math.max(
      1,
      Math.floor(
        options.burstBytes ?? Math.min(bytesPerSecond, THROTTLE_MAX_BURST_BYTES)
      )
    );
    this.now = options.now ?? Date.now;
    this.tokens = this.burstBytes;
    this.lastRefillMs = this.now();
  }

  /** Milliseconds to wait before sending `bytes`. Debits the bucket (may go negative). */
  reserve(bytes: number): number {
    if (!(bytes > 0)) return 0;
    this.refill();
    this.tokens -= bytes;
    if (this.tokens >= 0) return 0;
    return (-this.tokens / this.bytesPerSecond) * 1000;
  }

  private refill(): void {
    const current = this.now();
    const elapsedMs = current - this.lastRefillMs;
    if (elapsedMs <= 0) return;
    this.lastRefillMs = current;
    this.tokens = Math.min(
      this.burstBytes,
      this.tokens + (elapsedMs / 1000) * this.bytesPerSecond
    );
  }
}

export type BandwidthLimiterOptions = TokenBucketOptions & {
  /** Bytes pushed per callback (default {@link THROTTLE_DEFAULT_SLICE_BYTES}). */
  sliceBytes?: number;
  /** Injectable delay (tests). */
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Transform that emits the same bytes, paced at `bytesPerSecond`. */
export function createThrottleTransform(
  bytesPerSecond: number,
  options: BandwidthLimiterOptions = {}
): Transform {
  const bucket = new TokenBucket(bytesPerSecond, options);
  const sliceBytes = Math.max(
    1,
    Math.floor(options.sliceBytes ?? THROTTLE_DEFAULT_SLICE_BYTES)
  );
  const sleep = options.sleep ?? defaultSleep;

  return new Transform({
    transform(chunk: Buffer, _encoding, callback: TransformCallback) {
      const stream = this;
      void (async () => {
        try {
          for (let offset = 0; offset < chunk.length; offset += sliceBytes) {
            const slice = chunk.subarray(offset, Math.min(offset + sliceBytes, chunk.length));
            const waitMs = bucket.reserve(slice.length);
            if (waitMs > 0) await sleep(waitMs);
            stream.push(slice);
          }
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      })();
    },
  });
}

/**
 * `createReadStream(filePath)` limited to `bytesPerSecond` (undefined/0 =
 * unlimited). A PassThrough keeps stream errors flowing to the consumer, which
 * SDK upload bodies need to reject instead of hanging.
 */
export function createThrottledReadStream(
  filePath: string,
  bytesPerSecond: number | null | undefined,
  /** Stop after this many bytes (a file that keeps growing while it is read). */
  maxBytes?: number
): ReturnType<typeof createReadStream> | PassThrough {
  const source = createReadStream(
    filePath,
    maxBytes != null && maxBytes > 0 ? { start: 0, end: maxBytes - 1 } : undefined
  );
  if (!bytesPerSecond || bytesPerSecond <= 0) return source;
  const output = new PassThrough();
  pipeline(source, createThrottleTransform(bytesPerSecond), output).catch((error) => {
    output.destroy(error instanceof Error ? error : new Error(String(error)));
  });
  return output;
}
