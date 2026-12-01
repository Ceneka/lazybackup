import { Transform } from 'stream';

/** 0 = unlimited. Upper bound keeps a typo from becoming a meaningless number. */
export const TRANSFER_KBPS_MAX = 1_000_000;
/** Pieces this small keep one sleep short of the socket idle timeout at low rates. */
export const THROTTLE_SLICE_BYTES = 16 * 1024;

export function clampTransferKBps(value: unknown): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return 0;
  return Math.min(TRANSFER_KBPS_MAX, Math.floor(n));
}

export type ThrottleClock = {
  now(): number;
  sleep(ms: number): Promise<void>;
};

const realClock: ThrottleClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Token bucket with a one-second burst. `take(n)` books n bytes and sleeps
 * just long enough that the average rate stays at the limit. Concurrent
 * callers share the bucket, so the limit applies to the whole process.
 */
export class TransferThrottle {
  private bytesPerSecond = 0;
  private tokens = 0;
  private last: number;

  constructor(private readonly clock: ThrottleClock = realClock) {
    this.last = clock.now();
  }

  setLimitKBps(kbps: number): void {
    this.bytesPerSecond = clampTransferKBps(kbps) * 1024;
    this.last = this.clock.now();
    this.tokens = this.bytesPerSecond;
  }

  get limitBytesPerSecond(): number {
    return this.bytesPerSecond;
  }

  async take(bytes: number): Promise<void> {
    if (this.bytesPerSecond <= 0 || bytes <= 0) return;
    const now = this.clock.now();
    const refill = ((now - this.last) / 1000) * this.bytesPerSecond;
    this.last = now;
    this.tokens = Math.min(this.bytesPerSecond, this.tokens + refill) - bytes;
    if (this.tokens < 0) {
      await this.clock.sleep(Math.ceil((-this.tokens / this.bytesPerSecond) * 1000));
    }
  }
}

/** The one bucket every LazyBro transfer shares (uploads and downloads). */
export const transferThrottle = new TransferThrottle();

export function setTransferLimitKBps(kbps: number): void {
  transferThrottle.setLimitKBps(kbps);
}

/**
 * Pass-through stream that paces bytes through `throttle`. Chunks are cut into
 * small slices first so a single sleep never exceeds the socket idle timeout.
 */
export function throttleStream(throttle: TransferThrottle = transferThrottle): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const push = this.push.bind(this);
      void (async () => {
        if (throttle.limitBytesPerSecond <= 0) {
          push(chunk);
          return;
        }
        for (let offset = 0; offset < chunk.length; offset += THROTTLE_SLICE_BYTES) {
          const piece = chunk.subarray(offset, offset + THROTTLE_SLICE_BYTES);
          await throttle.take(piece.length);
          push(piece);
        }
      })().then(
        () => callback(),
        (error: unknown) => callback(error instanceof Error ? error : new Error(String(error)))
      );
    },
  });
}
