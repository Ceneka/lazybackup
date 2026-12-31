import { restoreDatabaseBackup, restoreDockerVolumeBackup, restoreGitRepoBackup, restorePathBackup } from '@/lib/backup';
import { acceptingChangedArtifact } from '@/lib/backup/changed-artifact';
import {
  CHANGED_ARTIFACT_NEEDS_WHOLE,
  RESTORE_CONFIRM_REQUIRED,
  hasRestoreConfirm,
  restoreHistorySchema,
} from '@/lib/backup/history-schema';
import { httpStatusForRestoreError } from '@/lib/backup/restore-errors';
import { validateRestoreDatabaseOptions } from '@/lib/backup/database-restore-target';
import { buildRestoreTargetSummary } from '@/lib/backup/restore-target-summary';
import { normalizeSelectionPaths } from '@/lib/backup/archive-content';
import {
  effectiveRestoreConfig,
  parseRestoreSnapshot,
} from '@/lib/backup/restore-snapshot';
import { restoreRequestIsRetarget } from '@/lib/backup/restore-target';
import { restoreTriggeredBy, startRestoreJob } from '@/lib/backup/restore-runs';
import { beginRestore } from '@/lib/backup/concurrent-run';
import {
  RemoteExecPermissionError,
  assertCanRetargetRestore,
  resolvePermissionAuth,
} from '@/lib/auth';
import { isValidDockerVolumeName } from '@/lib/docker/volumes';
import { assertValidSqlitePath, restoreDatabaseNameError } from '@/lib/database';
import { db } from '@/lib/db';
import { backupHistory, servers } from '@/lib/db/schema';
import {
  PeerRecallBlockedError,
  PeerRecallFailedError,
  PeerRecallPendingError,
  peerRecallWaitingResponse,
} from '@/lib/peer/recall';
import { connectToServer } from '@/lib/ssh';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import { z } from 'zod';

const TARGET_PATH_NOT_NORMALIZED = 'Target path must be normalized';

/**
 * Restore targets must already be normalized: `..`/`.` segments would let a
 * caller escape the directory the path appears to name. Plain absolute and
 * `~/...` paths are unchanged; `/`, storage roots, and their ancestors are
 * still refused later by `assertRestorableLocalTarget`.
 */
function isNormalizedTargetPath(value: string): boolean {
  return path.posix.normalize(value) === value;
}

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EAI_AGAIN',
]);

/**
 * Distinguish "the target cannot be reached" (502) from a bad key/config (400).
 * A retarget used to surface both as an unlabelled 500 from the restore pipeline.
 */
function isUnreachableTargetError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && UNREACHABLE_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|timed out|timeout|connection refused|no route to host|network is unreachable/i.test(
    message
  );
}

type RestoreTargetCheck =
  | { ok: true }
  | { ok: false; status: number; error: string };

/**
 * Fail fast before materializing an artifact when a retarget host is missing,
 * password-only, or unreachable. Restores need key auth and the pipeline would
 * otherwise report the SSH failure as a bare 500.
 */
async function checkRestoreTargetServer(
  targetServerId: string
): Promise<RestoreTargetCheck> {
  const target = await db.query.servers.findFirst({
    where: eq(servers.id, targetServerId),
  });
  if (!target) {
    return {
      ok: false,
      status: 400,
      error: `Restore on ${targetServerId} failed: target server not found`,
    };
  }

  const name = target.name?.trim() || targetServerId;
  if (target.authType !== 'key') {
    return {
      ok: false,
      status: 400,
      error: `Restore on ${name} failed: needs SSH key authentication (password-only cannot push the artifact).`,
    };
  }

  let ssh: Awaited<ReturnType<typeof connectToServer>> | null = null;
  try {
    ssh = await connectToServer(target);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      status: isUnreachableTargetError(error) ? 502 : 400,
      error: `Restore on ${name} failed: ${reason}`,
    };
  } finally {
    ssh?.dispose();
  }

  return { ok: true };
}

// POST /api/history/[id]/restore — restore path tree, Docker volume, or database dump
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    if (process.env.NEXT_RUNTIME !== 'nodejs') {
      return NextResponse.json(
        { error: 'Not in Node.js environment' },
        { status: 500 }
      );
    }

    const body = await request.json().catch(() => ({}));
    if (!hasRestoreConfirm(body)) {
      return NextResponse.json(
        { error: RESTORE_CONFIRM_REQUIRED },
        { status: 400 }
      );
    }
    const wait =
      request.nextUrl.searchParams.get('wait') === '1' ||
      (body as { wait?: unknown } | null)?.wait === true;

    const auth = await resolvePermissionAuth(
      request.headers.get('cookie'),
      request.headers.get('authorization')
    );
    if (!auth.authorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const {
      volumeName,
      databaseName,
      databaseTarget,
      createDatabase,
      targetPath,
      allowRetarget,
      targetServerId,
      includePaths,
      acceptChangedArtifact,
    } = restoreHistorySchema.parse(body);
    if (acceptChangedArtifact && includePaths) {
      return NextResponse.json({ error: CHANGED_ARTIFACT_NEEDS_WHOLE }, { status: 400 });
    }

    if (targetPath !== undefined && !isNormalizedTargetPath(targetPath)) {
      return NextResponse.json(
        { error: TARGET_PATH_NOT_NORMALIZED },
        { status: 400 }
      );
    }

    const historyEntry = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, id),
      with: {
        backupConfig: true,
      },
    });

    if (!historyEntry) {
      return NextResponse.json({ error: 'Backup history entry not found' }, { status: 404 });
    }

    // Explicit retry after a failed peer recall (digest mismatch, …): forget the
    // failed attempt so the normal restore path can ask the friend again.
    if ((body as { retry?: unknown })?.retry === true && historyEntry.artifactPath) {
      const { parsePeerArtifactPath } = await import('@/lib/peer/retention');
      const { resetFailedRecall } = await import('@/lib/peer/recall');
      const parsed = parsePeerArtifactPath(historyEntry.artifactPath);
      await resetFailedRecall({
        historyId: historyEntry.id,
        peerId: parsed?.peerId,
        objectKey: parsed?.objectKey,
      });
    }

    const snapshot = parseRestoreSnapshot(historyEntry.configSnapshot);
    const effective = effectiveRestoreConfig(
      snapshot,
      historyEntry.backupConfig ?? { sourcePath: '', destinationPath: '' }
    );
    const sourceType = effective.sourceType;
    const sourceKind = effective.sourceKind;
    const dbEngine = effective.dbEngine ?? historyEntry.backupConfig?.dbEngine;
    const dbTarget = validateRestoreDatabaseOptions({
      sourceType,
      engine: dbEngine,
      target: databaseTarget,
      createDatabase,
      defaults: {
        dbClient: effective.dbClient ?? historyEntry.backupConfig?.dbClient,
        dbContainer: effective.dbContainer ?? historyEntry.backupConfig?.dbContainer,
        dbUser: effective.dbUser ?? historyEntry.backupConfig?.dbUser,
      },
    });

    // A plain write token may only restore the run's original target; changing
    // path/host/database/volume (or asking for allowRetarget) is remote_exec.
    const retargeted = restoreRequestIsRetarget(
      {
        targetPath,
        targetServerId,
        databaseName,
        databaseTarget: dbTarget,
        volumeName,
        allowRetarget,
      },
      effective
    );
    assertCanRetargetRestore(auth, retargeted);

    // Retarget preflight: only path/volume/database/Git restores can land on a
    // server, and an S3 source explicitly forbids one (the pipeline says so).
    if (
      allowRetarget === true &&
      targetServerId &&
      sourceKind !== 's3' &&
      ['path', 'docker_volume', 'database', 'git_repo'].includes(sourceType)
    ) {
      const targetCheck = await checkRestoreTargetServer(targetServerId);
      if (!targetCheck.ok) {
        return NextResponse.json(
          { error: targetCheck.error },
          { status: targetCheck.status }
        );
      }
    }

    if (sourceType === 'database') {
      if (databaseName && dbEngine === 'sqlite') {
        // SQLite targets are filesystem paths, not SQL identifiers.
        try {
          assertValidSqlitePath(databaseName);
        } catch {
          return NextResponse.json(
            { error: 'Invalid SQLite database path' },
            { status: 400 }
          );
        }
      } else if (databaseName) {
        const nameError = restoreDatabaseNameError(databaseName, dbEngine);
        if (nameError) {
          return NextResponse.json({ error: nameError }, { status: 400 });
        }
      }
    }

    if (
      sourceType === 'docker_volume' &&
      volumeName &&
      !isValidDockerVolumeName(volumeName)
    ) {
      return NextResponse.json(
        { error: 'Invalid Docker volume name' },
        { status: 400 }
      );
    }

    if (
      sourceType !== 'database' &&
      sourceType !== 'docker_volume' &&
      sourceType !== 'path' &&
      sourceType !== 'git_repo'
    ) {
      return NextResponse.json(
        {
          error:
            'Restore is only supported for path, Docker volume, database, and Git repository backups',
        },
        { status: 400 }
      );
    }

    let normalizedIncludePaths: string[] | undefined;
    if (includePaths !== undefined) {
      if (sourceType !== 'path' && sourceType !== 'docker_volume') {
        return NextResponse.json(
          {
            error:
              'Selective restore (includePaths) is only supported for path and Docker volume backups',
          },
          { status: 400 }
        );
      }
      try {
        normalizedIncludePaths = normalizeSelectionPaths(includePaths);
      } catch (error) {
        return NextResponse.json(
          { error: error instanceof Error ? error.message : 'Invalid includePaths' },
          { status: 400 }
        );
      }
    }

    const target = buildRestoreTargetSummary({
      sourceKind: effective.sourceKind,
      sourceType,
      serverId: effective.serverId,
      sourcePath: effective.sourcePath,
      dbName: effective.dbName,
      volumeName: effective.volumeName,
      request: {
        targetPath,
        targetServerId,
        databaseName,
        databaseTarget: dbTarget,
        volumeName,
        includePaths: normalizedIncludePaths,
      },
      retargeted,
    });

    // Reserve the restore slot synchronously (409 when this run/config is
    // already restoring or a backup of it is running) before returning 202.
    const releaseRestoreLock = await beginRestore({
      historyId: id,
      configId: historyEntry.configId,
      relatedConfigIds: snapshot?.copyOfConfigId ? [snapshot.copyOfConfigId] : [],
    });

    let job: Awaited<ReturnType<typeof startRestoreJob<{ body: Record<string, unknown>; log: string }>>>;
    try {
      job = await startRestoreJob(
        {
          historyId: id,
          configId: historyEntry.configId,
          sourceType,
          target,
          triggeredBy: restoreTriggeredBy(auth),
        },
        ({ signal, onLog, onPhase }) => acceptingChangedArtifact(acceptChangedArtifact, onLog, async (): Promise<{ body: Record<string, unknown>; log: string }> => {
          const restoreOptions = {
            confirm: true,
            allowRetarget,
            targetServerId,
            signal,
            onLog,
            onPhase,
            skipRestoreLock: true,
          };
          if (sourceType === 'database') {
            const restored = await restoreDatabaseBackup(id, {
              ...restoreOptions,
              databaseName,
              databaseTarget: dbTarget,
              createDatabase,
            });
            return { body: { database: restored.database }, log: restored.log };
          }
          if (sourceType === 'docker_volume') {
            const restored = await restoreDockerVolumeBackup(id, {
              ...restoreOptions,
              volumeName,
              includePaths: normalizedIncludePaths,
            });
            return { body: { volumeName: restored.volumeName }, log: restored.log };
          }
          if (sourceType === 'path') {
            const restored = await restorePathBackup(id, {
              ...restoreOptions,
              targetPath,
              includePaths: normalizedIncludePaths,
            });
            return { body: { targetPath: restored.targetPath }, log: restored.log };
          }
          const restored = await restoreGitRepoBackup(id, {
            ...restoreOptions,
            targetPath,
          });
          return { body: { targetPath: restored.targetPath }, log: restored.log };
        }),
        { onFinally: releaseRestoreLock, rememberPending: !wait }
      );
    } catch (error) {
      releaseRestoreLock();
      throw error;
    }

    // Without a restore_runs row (recording failed) there is nothing to poll or
    // cancel, so fall back to the synchronous response.
    if (!wait && job.restoreId) {
      return NextResponse.json(
        { restoreId: job.restoreId, status: 'running' },
        { status: 202 }
      );
    }

    const result = await job.done;
    return NextResponse.json({
      success: true,
      ...result.body,
      log: result.log,
      ...(job.restoreId ? { restoreId: job.restoreId } : {}),
    });
  } catch (error) {
    if (error instanceof PeerRecallPendingError) {
      return NextResponse.json(peerRecallWaitingResponse(error.recallId, error.message), {
        status: 202,
      });
    }
    if (error instanceof PeerRecallBlockedError || error instanceof PeerRecallFailedError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error(`Failed to restore backup ${id}:`, error);

    if (error instanceof RemoteExecPermissionError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }

    const message = error instanceof Error ? error.message : 'Failed to restore backup';
    return NextResponse.json({ error: message }, { status: httpStatusForRestoreError(error) });
  }
}
