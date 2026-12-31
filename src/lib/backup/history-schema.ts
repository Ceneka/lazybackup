import { z } from 'zod';
import { restoreDatabaseTargetSchema } from './database-restore-target';

/** POST /api/history/:id/restore — MCP-style confirm gate plus optional target. */
export const restoreHistorySchema = z.object({
  confirm: z.literal(true),
  allowRetarget: z.boolean().optional(),
  volumeName: z.string().min(1).optional(),
  databaseName: z.string().min(1).optional(),
  /** Database target connection overrides (Postgres/MySQL/MariaDB only). */
  databaseTarget: restoreDatabaseTargetSchema.optional(),
  /** Create the target database if it does not exist (after the dump passed its checks). */
  createDatabase: z.boolean().optional(),
  targetPath: z.string().min(1).optional(),
  /** Restore onto this server instead of the original source (or onto SSH from a local source). */
  targetServerId: z.string().min(1).nullable().optional(),
  /** Selective restore: relative paths (files or folders) to restore instead of the whole backup. */
  includePaths: z.array(z.string()).min(1).max(1000).optional(),
  /**
   * Use the stored file even though its hash differs from the run's record (a
   * later run wrote it, e.g. before this instance was recovered). A file that
   * fails its own checks is refused anyway.
   */
  acceptChangedArtifact: z.boolean().optional(),
});

/** Browse files and its index are bound to the recorded file. */
export const CHANGED_ARTIFACT_NEEDS_WHOLE =
  'acceptChangedArtifact restores the whole backup: leave includePaths out';

export const RESTORE_CONFIRM_REQUIRED =
  'Refusing to restore: pass confirm=true to proceed';

export function hasRestoreConfirm(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { confirm?: unknown }).confirm === true
  );
}
