export type LoopTimers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
};

export const realLoopTimers: LoopTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

/**
 * Self-rescheduling sync loop. Each pass is followed by a timer whose delay is
 * read fresh (so backoff takes effect right after a failure). `wake()` runs a
 * pass now, cancelling the pending timer; if a pass is already running, one
 * more pass is queued instead of overlapping it.
 */
export function createSyncLoop(options: {
  run: () => Promise<unknown>;
  delayMs: () => number;
  /** Receives the epoch ms of the next scheduled pass, or null while one runs. */
  onSchedule?: (atMs: number | null) => void;
  onError?: (error: unknown) => void;
  timers?: LoopTimers;
}) {
  const timers = options.timers ?? realLoopTimers;
  let timer: unknown = null;
  let pass: Promise<void> | null = null;
  let wakeQueued = false;

  const cancelTimer = () => {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = () => {
    cancelTimer();
    const delay = Math.max(0, options.delayMs());
    options.onSchedule?.(timers.now() + delay);
    timer = timers.setTimeout(() => {
      timer = null;
      void wake();
    }, delay);
  };

  const wake = async (): Promise<void> => {
    if (pass) {
      wakeQueued = true;
      return pass;
    }
    cancelTimer();
    options.onSchedule?.(null);
    pass = (async () => {
      try {
        await options.run();
      } catch (error) {
        options.onError?.(error);
      }
    })();
    await pass;
    pass = null;
    if (wakeQueued) {
      wakeQueued = false;
      return wake();
    }
    schedule();
  };

  return { wake };
}
