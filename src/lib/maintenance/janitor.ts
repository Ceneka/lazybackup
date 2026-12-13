import { runMaintenancePass } from './history-janitor';

/** Let startup settle (migrations, scheduler, catch-up) before the first pass. */
export const MAINTENANCE_FIRST_DELAY_MS = 5 * 60 * 1000;

/** One pass per day is enough: retention works in whole days. */
export const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;

type JanitorTimers = {
  timeout: ReturnType<typeof setTimeout> | null;
  interval: ReturnType<typeof setInterval> | null;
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
  void runMaintenancePass().catch((error) => {
    console.error('❌ History maintenance pass failed:', error);
  });
}

/**
 * Daily history janitor: first pass ~5 min after boot, then every 24 h.
 * Timers are unref'd so they never hold the process open.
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
