import fs from 'fs/promises';
import { getStartupState } from '@/lib/startup/state';

/**
 * A recovered instance starts paused.
 *
 * The original may still be running and writing to the same destinations, so a
 * recovered copy must not run schedules, retries, verification or retention
 * until someone confirms that only one of them is left. Two signs mark a
 * recovered database, and neither can appear in a normal upgrade or restart:
 *
 * - `instanceSnapshotAt`, written only into the database copy that goes inside
 *   an instance archive (covers a restore by hand);
 * - `<db>.recovered`, written by the browser recovery, or by hand for archives
 *   made before the stamp existed.
 */

/** Only ever present in the copy inside an instance archive. */
export const INSTANCE_SNAPSHOT_KEY = 'instanceSnapshotAt';
/** Present while this instance waits for the operator (JSON `RecoveryPause`). */
export const RECOVERY_PAUSE_KEY = 'recoveryPause';

export type RecoveryPause = {
  /** When this instance first started after the recovery. */
  since: string;
  /** When the recovered data was saved, if known. */
  snapshotAt: string | null;
};

type AutomationState = {
  pause: RecoveryPause | null;
  /** Schedules and the other background jobs were started in this process. */
  started: boolean;
  /** Set by instrumentation, so an API route starts the same module copy. */
  start: (() => Promise<void>) | null;
};

type RuntimeDb = (typeof import('@/lib/db'))['db'];

// Instrumentation and API routes load separate copies of this module.
function automation(): AutomationState {
  return ((
    globalThis as typeof globalThis & { __lazybackupAutomation?: AutomationState }
  ).__lazybackupAutomation ??= { pause: null, started: false, start: null });
}

async function open(database?: RuntimeDb) {
  const [db, { settings, backupHistory }, orm] = await Promise.all([
    database ?? import('@/lib/db').then((module) => module.db),
    import('@/lib/db/schema'),
    import('drizzle-orm'),
  ]);
  return { db, settings, backupHistory, orm };
}

export function getRecoveryPause(): RecoveryPause | null {
  return automation().pause;
}

/** Why nothing may run by itself right now, or null when it may. */
export function automationHold(): string | null {
  const state = automation();
  if (state.pause) {
    return 'this instance was recovered from a backup and its schedules are paused until someone resumes them';
  }
  // A startup that failed later than this point left the schedules running.
  if (!state.started && getStartupState().status === 'failed') {
    return 'LazyBackup did not finish starting';
  }
  return null;
}

function parsePause(value: string | null, now: Date): RecoveryPause {
  try {
    const parsed = JSON.parse(value ?? '') as Partial<RecoveryPause>;
    if (typeof parsed.since === 'string') {
      return {
        since: parsed.since,
        snapshotAt: typeof parsed.snapshotAt === 'string' ? parsed.snapshotAt : null,
      };
    }
  } catch {
    // Unreadable: stay paused, only the dates are lost.
  }
  return { since: now.toISOString(), snapshotAt: null };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Detect a recovered database and load the pause. Runs after migrations and
 * before anything is scheduled. The pause is stored before the signs are
 * removed, so a crash in between pauses again instead of forgetting it.
 */
export async function loadRecoveryPause(
  recoveredFile: string,
  options: { database?: RuntimeDb; now?: Date } = {}
): Promise<RecoveryPause | null> {
  const now = options.now ?? new Date();
  const { db, settings, backupHistory, orm } = await open(options.database);
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(orm.inArray(settings.key, [INSTANCE_SNAPSHOT_KEY, RECOVERY_PAUSE_KEY]));
  const stamp = rows.find((row) => row.key === INSTANCE_SNAPSHOT_KEY);
  const stored = rows.find((row) => row.key === RECOVERY_PAUSE_KEY);
  const file = await fileExists(recoveredFile);

  if (!stamp && !file) {
    return (automation().pause = stored ? parsePause(stored.value, now) : null);
  }

  // A new recovery replaces a pause that was already inside the archive.
  const pause: RecoveryPause = {
    since: now.toISOString(),
    snapshotAt: stamp?.value ?? null,
  };
  const value = JSON.stringify(pause);
  await db
    .insert(settings)
    .values({ id: RECOVERY_PAUSE_KEY, key: RECOVERY_PAUSE_KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } });
  automation().pause = pause;
  // Runs that were in progress when the snapshot was taken may have finished
  // on the original. Startup marks them failed next; without its folder on the
  // row, a complete version is not taken for the leftover of a failed run.
  await db
    .update(backupHistory)
    .set({ versionPath: null })
    .where(orm.eq(backupHistory.status, 'running'));
  // Containers stopped at that moment were the original's to start again.
  await db
    .update(backupHistory)
    .set({ stoppedContainers: null })
    .where(orm.isNotNull(backupHistory.stoppedContainers));
  await db.delete(settings).where(orm.eq(settings.key, INSTANCE_SNAPSHOT_KEY));
  await fs.rm(recoveredFile, { force: true });
  return pause;
}

/** Start the background jobs now, or keep them for `resumeAutomation` while paused. */
export async function startAutomationUnlessPaused(start: () => Promise<void>): Promise<boolean> {
  const state = automation();
  state.start = start;
  if (state.pause) return false;
  state.started = true;
  await start();
  return true;
}

/** Startup failed: nothing was scheduled and there is nothing to resume. */
export class AutomationNotReadyError extends Error {}

/**
 * The operator confirmed that this is the only instance using its
 * destinations. Returns false when it was not paused.
 */
export async function resumeAutomation(options: { database?: RuntimeDb } = {}): Promise<boolean> {
  const state = automation();
  const pause = state.pause;
  if (!pause) return false;
  if (!state.start) {
    throw new AutomationNotReadyError(
      'LazyBackup did not finish starting, so there is nothing to resume. Check the server log and restart it.'
    );
  }
  // Taken before the first await: a second click finds nothing to resume.
  state.pause = null;
  try {
    const { db, settings, orm } = await open(options.database);
    await db.delete(settings).where(orm.eq(settings.key, RECOVERY_PAUSE_KEY));
  } catch (error) {
    state.pause = pause;
    throw error;
  }
  state.started = true;
  await state.start();
  return true;
}

export type SchedulerStatus = {
  paused: boolean;
  pause: RecoveryPause | null;
  startup: { status: string; error: string | null; failedAt: string | null };
};

/** Needs no database, so it also answers after a failed startup. */
export function getSchedulerStatus(): SchedulerStatus {
  const { status, error, failedAt } = getStartupState();
  const pause = getRecoveryPause();
  return { paused: pause !== null, pause, startup: { status, error, failedAt } };
}
