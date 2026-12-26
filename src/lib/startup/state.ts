/**
 * Whether startup (migrations, scheduler) finished. Kept on globalThis because
 * instrumentation and route handlers load separate copies of a module. Must
 * not import `@/lib/db`: the database client reads it before opening the file.
 */
export type StartupState = {
  /** `unknown` outside the server (tests, scripts). */
  status: 'unknown' | 'starting' | 'ready' | 'failed';
  /** Full reason, for the log and signed-in users only. */
  error: string | null;
  failedAt: string | null;
  /** The database files are half-way through a swap and must not be opened. */
  databaseBlocked: boolean;
};

type GlobalWithStartup = typeof globalThis & { __lazybackupStartup?: StartupState };

export function getStartupState(): StartupState {
  return ((globalThis as GlobalWithStartup).__lazybackupStartup ??= {
    status: 'unknown',
    error: null,
    failedAt: null,
    databaseBlocked: false,
  });
}

export function markStartupStarting(): void {
  Object.assign(getStartupState(), { status: 'starting', error: null, failedAt: null });
}

export function markStartupReady(): void {
  Object.assign(getStartupState(), { status: 'ready', error: null, failedAt: null });
}

export function markStartupFailed(error: unknown, now: Date = new Date()): void {
  Object.assign(getStartupState(), {
    status: 'failed',
    error: error instanceof Error ? error.message : String(error),
    failedAt: now.toISOString(),
  });
}

/** Keep every route from creating an empty database next to moved files. */
export function blockDatabase(): void {
  getStartupState().databaseBlocked = true;
}

export function assertDatabaseNotBlocked(): void {
  if (getStartupState().databaseBlocked) {
    throw new Error('The database is not available: a recovery swap is unfinished. See the server log.');
  }
}
