import { runMaintenancePass } from './history-janitor';

/** Let startup settle (migrations, scheduler, catch-up) before the first pass. */
export const MAINTENANCE_FIRST_DELAY_MS = 5 * 60 * 1000;

/** One pass per day is enough: retention works in whole days. */
export const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;

type JanitorTimers = {
  timeout: ReturnType<typeof setTimeout> | null;
  interval: ReturnType<typeof setInterval> | null;
  /** Peer usage drift-correction pass overlap guard. */
  usageInFlight?: boolean;
};

type GlobalWithJanitor = typeof globalThis & {
  __lazybackupMaintenanceJanitor?: JanitorTimers;
};

function janitorState(): JanitorTimers {
  const g = globalThis as GlobalWithJanitor;
  g.__lazybackupMaintenanceJanitor ??= { timeout: null, interval: null };
  return g.__lazybackupMaintenanceJanitor;
}

function unrefTimer(timer: { unref?: () => void }): void {
  if (typeof timer.unref === 'function') timer.unref();
}

function runPassSafely(): void {
  void (async () => {
    try {
      await runMaintenancePass();
    } catch (error) {
      console.error('❌ History maintenance pass failed:', error);
    }
    // Re-walk every peer's opaque store once so incremental usage counters
    // self-correct after crashes or out-of-band changes.
    const state = janitorState();
    if (!state.usageInFlight) {
      state.usageInFlight = true;
      try {
        const { runPeerUsageRecalcPass } = await import('./peer-usage-recalc');
        await runPeerUsageRecalcPass();
      } catch (error) {
        console.error('❌ Peer usage recalculation pass failed:', error);
      } finally {
        state.usageInFlight = false;
      }
    }
  })();
}

/**
 * Daily history janitor + peer usage drift correction: first pass ~5 min after
 * boot, then every 24 h. Timers are unref'd so they never hold the process open.
 */
export function startMaintenanceJanitor(options?: {
  firstDelayMs?: number;
  intervalMs?: number;
}): void {
  const state = janitorState();
  if (state.timeout || state.interval) return;

  const firstDelay = options?.firstDelayMs ?? MAINTENANCE_FIRST_DELAY_MS;
  const interval = options?.intervalMs ?? MAINTENANCE_INTERVAL_MS;

  const timeout = setTimeout(() => {
    runPassSafely();
    state.interval = setInterval(runPassSafely, interval);
    unrefTimer(state.interval);
  }, firstDelay);
  unrefTimer(timeout);
  state.timeout = timeout;
}

/** Test/dev hook: stop both timers and allow a fresh start. */
export function stopMaintenanceJanitor(): void {
  const state = janitorState();
  if (state.timeout) clearTimeout(state.timeout);
  if (state.interval) clearInterval(state.interval);
  state.timeout = null;
  state.interval = null;
}
