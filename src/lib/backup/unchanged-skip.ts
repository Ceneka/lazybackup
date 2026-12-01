import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { and, desc, eq, inArray, ne } from 'drizzle-orm';

/**
 * Skip unchanged uploads.
 *
 * A non-versioned Bro or S3 destination overwrites one object per run. When
 * the archive (hashed *before* encryption, because age output is randomized)
 * matches the previous delivered upload to that same object, the run records
 * success without sending the bytes again.
 *
 * Deliberately narrow:
 * - versioned destinations never skip (each version needs its own object, and
 *   retention would delete the version a skipped run points at);
 * - age-based file retention never skips (the object's age would not refresh);
 * - the previous *finished* run must be a delivered success of the same object
 *   with the same source hash, so a failed or partial run always forces a fresh
 *   upload;
 * - the bytes are re-sent at least every {@link UNCHANGED_SKIP_MAX_AGE_MS}, so a
 *   friend that silently lost the object is repaired within a week.
 */
export const UNCHANGED_SKIP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type UnchangedSkipConfig = {
  enableVersioning?: boolean | null;
  enableFileRetention?: boolean | null;
  destinationKind?: string | null;
  sourceType?: string | null;
};

export function unchangedSkipEligible(config: UnchangedSkipConfig): boolean {
  if (config.enableVersioning) return false;
  if (config.enableFileRetention) return false;
  if (config.destinationKind !== 'peer' && config.destinationKind !== 's3') return false;
  // Instance archives always differ (sessions, timestamps) and must stay fresh.
  if (config.sourceType === 'lazybackup_instance') return false;
  return true;
}

export type PreviousRunForSkip = {
  id: string;
  status: string;
  startTime: Date;
  artifactPath: string | null;
  artifactSha256: string | null;
  sourceSha256: string | null;
  artifactUploadedAt: Date | null;
  mailboxPending: boolean;
  artifactRemoved: boolean;
  deliveryError: string | null;
};

export type ReusableArtifact = {
  historyId: string;
  artifactPath: string;
  artifactSha256: string;
  artifactUploadedAt: Date;
};

/** Pure decision: can `previous` (the latest finished run) be reused? */
export function reusableFromPreviousRun(
  previous: PreviousRunForSkip | null | undefined,
  expected: { sourceSha256: string; artifactPath: string; now?: Date }
): ReusableArtifact | null {
  if (!previous) return null;
  if (previous.status !== 'success') return null;
  if (!previous.sourceSha256 || previous.sourceSha256 !== expected.sourceSha256) return null;
  if (previous.artifactPath !== expected.artifactPath) return null;
  if (!previous.artifactSha256) return null;
  if (previous.mailboxPending || previous.artifactRemoved || previous.deliveryError) {
    return null;
  }
  const uploadedAt = previous.artifactUploadedAt ?? previous.startTime;
  const now = expected.now ?? new Date();
  if (now.getTime() - uploadedAt.getTime() > UNCHANGED_SKIP_MAX_AGE_MS) return null;
  return {
    historyId: previous.id,
    artifactPath: previous.artifactPath,
    artifactSha256: previous.artifactSha256,
    artifactUploadedAt: uploadedAt,
  };
}

/** Latest finished run of this config (excluding the current one), if reusable. */
export async function findReusableArtifact(options: {
  configId: string;
  currentHistoryId: string;
  sourceSha256: string;
  artifactPath: string;
}): Promise<ReusableArtifact | null> {
  const [previous] = await db
    .select({
      id: backupHistory.id,
      status: backupHistory.status,
      startTime: backupHistory.startTime,
      artifactPath: backupHistory.artifactPath,
      artifactSha256: backupHistory.artifactSha256,
      sourceSha256: backupHistory.sourceSha256,
      artifactUploadedAt: backupHistory.artifactUploadedAt,
      mailboxPending: backupHistory.mailboxPending,
      artifactRemoved: backupHistory.artifactRemoved,
      deliveryError: backupHistory.deliveryError,
    })
    .from(backupHistory)
    .where(
      and(
        eq(backupHistory.configId, options.configId),
        ne(backupHistory.id, options.currentHistoryId),
        inArray(backupHistory.status, ['success', 'failed'])
      )
    )
    .orderBy(desc(backupHistory.startTime))
    .limit(1);
  return reusableFromPreviousRun(previous, {
    sourceSha256: options.sourceSha256,
    artifactPath: options.artifactPath,
  });
}
