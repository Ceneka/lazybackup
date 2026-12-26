/** Compare what a restore test loaded with what the run recorded when it was made. */
import {
  describeMissingObjects,
  type DatabaseObjectCounts,
} from '@/lib/database/object-counts';

/**
 * Throws (restore test `failed`) when objects the source had are not in the
 * restored database. Runs made before the counts were recorded only get a
 * warning for a database without tables.
 */
export function assertObjectCounts(
  recorded: DatabaseObjectCounts | null | undefined,
  restored: DatabaseObjectCounts | null,
  log: (line: string) => void
): void {
  if (restored?.tables === 0 && !recorded) {
    log(
      'WARNING: the restored database has no tables, and this run did not record how many the source had. Check that the source database is the right one.'
    );
  }
  if (!recorded || !restored) return;
  const missing = describeMissingObjects(recorded, restored);
  if (missing) {
    throw new Error(
      `The backup loads, but objects the source had are missing from it: ${missing}. The backup is incomplete.`
    );
  }
  log('All tables, views, routines, triggers and events recorded at backup time are present.');
}
