/**
 * Deterministic jitter for cron ticks.
 *
 * When many configs share `0 * * * *`, firing every run at the same instant
 * queues them all at once. Each config instead waits 0–30 s derived from a hash
 * of its id: runs spread out, but a config always gets the same delay (stable
 * across ticks and restarts), so schedules stay predictable.
 *
 * Pure module: the clock/timer is injectable for tests.
 */

/** Upper bound of the pre-enqueue wait (inclusive). */
export const MAX_SCHEDULED_JITTER_MS = 30_000

/** FNV-1a 32-bit hash: tiny, deterministic and dependency-free. */
export function hashConfigId(configId: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < configId.length; i += 1) {
    hash ^= configId.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/** Stable delay in `[0, maxMs]` for a config id. */
export function scheduledJitterMs(
  configId: string,
  maxMs: number = MAX_SCHEDULED_JITTER_MS
): number {
  if (!configId || maxMs <= 0) return 0
  const span = Math.floor(maxMs) + 1
  return hashConfigId(configId) % span
}

export type DelayFn = (ms: number) => Promise<void>

/** `setTimeout` that never keeps the process alive. */
export function defaultJitterDelay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Wait for the config's deterministic jitter before enqueueing a scheduled run.
 * Returns the applied delay (0 when no wait was needed).
 */
export async function waitScheduledJitter(
  configId: string,
  options: {
    maxMs?: number
    delay?: DelayFn
    log?: (line: string) => void
  } = {}
): Promise<number> {
  const jitter = scheduledJitterMs(configId, options.maxMs)
  if (jitter <= 0) return 0
  options.log?.(`Schedule jitter: waiting ${jitter} ms before enqueueing`)
  await (options.delay ?? defaultJitterDelay)(jitter)
  return jitter
}
