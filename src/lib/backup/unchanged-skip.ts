import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { parsePeerArtifactPath } from '@/lib/peer/delivery-state';
import { readStoredStateUnverifiedSince } from '@/lib/peer/stored-state';
import { parseRestoreSnapshot, snapshotEncryptsWithAge } from './restore-snapshot';
import { and, desc, eq, inArray, ne } from 'drizzle-orm';

/**
 * Skip unchanged uploads (Bro and S3 destinations).
 *
 * When the archive (hashed *before* encryption, because age output is
 * randomized) matches the previous delivered upload, the run records success
 * without sending the bytes again and points at the object already stored.
 *
 * - Non-versioned destinations reuse the same object key.
 * - Versioned destinations (Bro always keeps versions) reuse the previous
 *   version's object instead of filling a new version folder. That object is
 *   always the newest real version, and version retention never deletes the
 *   version the current run points at, so the reused copy stays restorable.
 *
 * Deliberately narrow:
 * - age-based file retention never skips (the object's age would not refresh);
 * - the previous *finished* run must be a delivered success of the same object
 *   with the same source hash, so a failed or partial run always forces a fresh
 *   upload;
 * - the bytes are re-sent at least every {@link UNCHANGED_SKIP_MAX_AGE_MS}, so a
 *   friend that silently lost the object is repaired within a week;
 * - on S3 both runs must have used the same profile, endpoint and bucket, and
 *   the caller confirms the object still exists with its recorded size;
 * - encrypted runs only match when both snapshots record the same age
 *   recipient-set fingerprint (adding/removing a recovery key or rotating the
 *   active key forces a fresh upload), and old rows without a fingerprint are
 *   never reused by an encrypted run.
 */
export const UNCHANGED_SKIP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type UnchangedSkipConfig = {
  enableVersioning?: boolean | null;
  enableFileRetention?: boolean | null;
  destinationKind?: string | null;
  sourceType?: string | null;
};

export function unchangedSkipEligible(config: UnchangedSkipConfig): boolean {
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
  artifactSize?: number | null;
  configSnapshot?: string | null;
};

export type ReusableArtifact = {
  historyId: string;
  artifactPath: string;
  artifactSha256: string;
  artifactUploadedAt: Date;
  /** Stored bytes recorded by that run; null when it recorded none. */
  artifactSize: number | null;
};

/** Profile, endpoint and bucket of an S3 run; null when not (fully) recorded. */
export function s3DestinationIdentity(configSnapshot: unknown): string | null {
  const snapshot = parseRestoreSnapshot(configSnapshot);
  if (!snapshot?.destinationS3ProfileId || !snapshot.destinationS3Location) return null;
  return `${snapshot.destinationS3ProfileId}|${snapshot.destinationS3Location}`;
}

type SnapshotEncryptionState = {
  encrypted: boolean;
  fingerprint: string | null;
  /** False for legacy/null/unparseable snapshots: encryption is unknown. */
  known: boolean;
};

function snapshotEncryptionState(configSnapshot: unknown): SnapshotEncryptionState {
  const snapshot = parseRestoreSnapshot(configSnapshot);
  if (!snapshot) return { encrypted: false, fingerprint: null, known: false };
  const fingerprint = snapshot.encryptionRecipientsHash ?? null;
  return {
    encrypted: fingerprint !== null || snapshotEncryptsWithAge(snapshot),
    fingerprint,
    known: true,
  };
}

export type UnchangedSkipReuploadReason =
  | 'encryption-keys-changed'
  | 'encryption-changed'
  | 'previous-fingerprint-missing'
  | 'current-fingerprint-missing';

export type UnchangedSkipDecision = {
  reusable: ReusableArtifact | null;
  /** Why encryption blocked reuse (null unless encryption alone caused it). */
  reuploadReason: UnchangedSkipReuploadReason | null;
};

/** Run-log line when an unchanged archive is uploaded again because of keys. */
export function unchangedSkipReuploadLogLine(reason: UnchangedSkipReuploadReason): string {
  switch (reason) {
    case 'encryption-keys-changed':
      return 'Unchanged archive uploaded again: encryption keys changed since the last upload';
    case 'encryption-changed':
      return 'Unchanged archive uploaded again: encryption settings changed since the last upload';
    case 'previous-fingerprint-missing':
      return 'Unchanged archive uploaded again: the previous upload did not record its encryption keys';
    case 'current-fingerprint-missing':
      return 'Unchanged archive uploaded again: encryption key fingerprint unavailable';
  }
}

function encryptionCompatibility(
  previous: SnapshotEncryptionState,
  current: SnapshotEncryptionState
): UnchangedSkipReuploadReason | null {
  if (current.encrypted) {
    if (!previous.encrypted) {
      // A parsed snapshot saying "not encrypted" proves encryption was turned
      // on; a legacy/absent snapshot only tells us the keys were not recorded.
      return previous.known ? 'encryption-changed' : 'previous-fingerprint-missing';
    }
    if (!current.fingerprint) return 'current-fingerprint-missing';
    if (!previous.fingerprint) return 'previous-fingerprint-missing';
    if (previous.fingerprint !== current.fingerprint) {
      return 'encryption-keys-changed';
    }
    return null;
  }
  if (previous.encrypted) return 'encryption-changed';
  return null;
}

const VERSION_SEGMENT = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/;

/**
 * Does `previousPath` hold the same artifact this run would write at
 * `expectedPath`? Non-versioned: the same path. Versioned: the same
 * destination and file name, in another version folder
 * (`<base>/<version>/<file>`).
 */
export function sameArtifactSlot(
  previousPath: string,
  expectedPath: string,
  versioned: boolean
): boolean {
  if (previousPath === expectedPath) return true;
  if (!versioned) return false;
  const prev = previousPath.split('/');
  const next = expectedPath.split('/');
  if (prev.length !== next.length || prev.length < 3) return false;
  const last = prev.length - 1;
  if (prev[last] !== next[last]) return false;
  if (!VERSION_SEGMENT.test(prev[last - 1]!) || !VERSION_SEGMENT.test(next[last - 1]!)) {
    return false;
  }
  return prev.slice(0, last - 1).join('/') === next.slice(0, last - 1).join('/');
}

/** Pure decision: can `previous` (the latest finished run) be reused? */
export function decideReusableFromPreviousRun(
  previous: PreviousRunForSkip | null | undefined,
  expected: {
    sourceSha256: string;
    artifactPath: string;
    versioned?: boolean;
    now?: Date;
    /** Snapshot of the current run (S3 destinations compare where they point). */
    configSnapshot?: string | null;
  }
): UnchangedSkipDecision {
  const reject = (reuploadReason: UnchangedSkipReuploadReason | null = null) => ({
    reusable: null,
    reuploadReason,
  });
  if (!previous) return reject();
  if (previous.status !== 'success') return reject();
  if (!previous.sourceSha256 || previous.sourceSha256 !== expected.sourceSha256) return reject();
  if (
    !previous.artifactPath ||
    !sameArtifactSlot(previous.artifactPath, expected.artifactPath, Boolean(expected.versioned))
  ) {
    return reject();
  }
  if (expected.artifactPath.startsWith('s3://')) {
    // `s3://bucket/key` does not name the provider: an edited or replaced
    // profile can point at another one whose bucket has the same name.
    const current = s3DestinationIdentity(expected.configSnapshot);
    if (!current || s3DestinationIdentity(previous.configSnapshot) !== current) return reject();
  }
  if (!previous.artifactSha256) return reject();
  if (previous.mailboxPending || previous.artifactRemoved || previous.deliveryError) {
    return reject();
  }
  const uploadedAt = previous.artifactUploadedAt ?? previous.startTime;
  const now = expected.now ?? new Date();
  if (now.getTime() - uploadedAt.getTime() > UNCHANGED_SKIP_MAX_AGE_MS) return reject();
  const encryptionIssue = encryptionCompatibility(
    snapshotEncryptionState(previous.configSnapshot),
    snapshotEncryptionState(expected.configSnapshot)
  );
  if (encryptionIssue) return reject(encryptionIssue);
  return {
    reusable: {
      historyId: previous.id,
      artifactPath: previous.artifactPath,
      artifactSha256: previous.artifactSha256,
      artifactUploadedAt: uploadedAt,
      artifactSize: previous.artifactSize ?? null,
    },
    reuploadReason: null,
  };
}

/** Pure decision: can `previous` (the latest finished run) be reused? */
export function reusableFromPreviousRun(
  previous: PreviousRunForSkip | null | undefined,
  expected: {
    sourceSha256: string;
    artifactPath: string;
    versioned?: boolean;
    now?: Date;
    /** Snapshot of the current run (S3 destinations compare where they point). */
    configSnapshot?: string | null;
  }
): ReusableArtifact | null {
  return decideReusableFromPreviousRun(previous, expected).reusable;
}

/** Latest finished run check, with the reason when encryption blocked reuse. */
export async function findReusableArtifactDecision(options: {
  configId: string;
  currentHistoryId: string;
  sourceSha256: string;
  artifactPath: string;
  versioned?: boolean;
}): Promise<UnchangedSkipDecision> {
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
      artifactSize: backupHistory.artifactSize,
      configSnapshot: backupHistory.configSnapshot,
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
  const [current] = await db
    .select({ configSnapshot: backupHistory.configSnapshot })
    .from(backupHistory)
    .where(eq(backupHistory.id, options.currentHistoryId))
    .limit(1);
  const decision = decideReusableFromPreviousRun(previous, {
    configSnapshot: current?.configSnapshot ?? null,
    sourceSha256: options.sourceSha256,
    artifactPath: options.artifactPath,
    versioned: options.versioned,
  });
  if (!decision.reusable) return decision;
  // The friend disconnected or paired again since: their copy may be gone.
  const peer = parsePeerArtifactPath(decision.reusable.artifactPath);
  if (peer) {
    const since = await readStoredStateUnverifiedSince(peer.peerId);
    if (since !== null && decision.reusable.artifactUploadedAt.getTime() < since) {
      return { reusable: null, reuploadReason: null };
    }
  }
  return decision;
}

/** Latest finished run of this config (excluding the current one), if reusable. */
export async function findReusableArtifact(options: {
  configId: string;
  currentHistoryId: string;
  sourceSha256: string;
  artifactPath: string;
  versioned?: boolean;
}): Promise<ReusableArtifact | null> {
  return (await findReusableArtifactDecision(options)).reusable;
}
