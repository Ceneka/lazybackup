/**
 * Shared upload bandwidth gate for chunk landing.
 *
 * Bytes are paced by a token bucket in KiB/s (same unit as backups). Calls are
 * serialized through a promise chain so concurrent upload workers cannot all
 * wake up at once and overshoot the configured rate.
 */
import {
  assertBandwidthLimitKbps,
  bandwidthLimitBytesPerSecond,
} from '@/lib/backup/bandwidth';
import { TokenBucket } from '@/lib/net/throttle';

export type BandwidthGate = {
  wait(bytes: number, signal?: AbortSignal): Promise<void>;
};

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Operation aborted');
}

function sleepAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createBandwidthGate(
  limitKbps: number | null | undefined,
  options?: { now?: () => number }
): BandwidthGate | null {
  if (limitKbps == null) return null;
  const bytesPerSecond = bandwidthLimitBytesPerSecond(
    assertBandwidthLimitKbps(limitKbps)
  );
  const bucket = new TokenBucket(bytesPerSecond, options?.now ? { now: options.now } : undefined);
  let tail: Promise<void> = Promise.resolve();

  return {
    wait(bytes: number, signal?: AbortSignal): Promise<void> {
      const task = tail.then(async () => {
        signal?.throwIfAborted();
        const waitMs = bucket.reserve(bytes);
        if (waitMs > 0) await sleepAbort(waitMs, signal);
      });
      // Keep the chain alive even after an aborted waiter.
      tail = task.catch(() => {});
      return task;
    },
  };
}
