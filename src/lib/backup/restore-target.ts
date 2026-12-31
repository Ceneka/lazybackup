/** Where a restore lands: original source, this host, or a different configured server. */

import { collapsePathForCompare } from './destination';
import {
  databaseTargetIsRetarget,
  type RestoreDatabaseTarget,
} from './database-restore-target';
import { restoreRequestError } from './restore-errors';

export type ResolvedRestoreHost = {
  kind: 'local' | 'server' | 's3';
  /** Server to restore onto; null for local copy or S3 prefix restore. */
  serverId: string | null;
  originalServerId: string | null;
  retargeted: boolean;
};

export const RESTORE_SERVER_RETARGET_REQUIRED =
  'Refusing to restore to a different server: pass allowRetarget=true (and confirm=true)';

export const RESTORE_S3_SOURCE_TO_SERVER =
  'Restoring an S3-source path backup onto an SSH host is not supported';

/**
 * Resolve the restore host from the job’s original source plus optional targetServerId.
 * Changing host (including local → SSH) requires allowRetarget + confirm.
 */
export function resolveRestoreHost(input: {
  sourceKind?: string | null;
  originalServerId?: string | null;
  targetServerId?: string | null;
  allowRetarget?: boolean;
  confirm?: boolean;
}): ResolvedRestoreHost {
  if (!input.confirm) {
    throw restoreRequestError(
      'Refusing to restore: pass confirm=true to proceed',
      'target-refused'
    );
  }

  const sourceKind = input.sourceKind || 'server';
  const requested = input.targetServerId?.trim() || null;
  const originalServerId =
    sourceKind === 'local' || sourceKind === 's3' || sourceKind === 'git'
      ? null
      : input.originalServerId?.trim() || null;

  if (sourceKind === 's3') {
    if (requested) {
      throw restoreRequestError(RESTORE_S3_SOURCE_TO_SERVER, 'target-refused');
    }
    return {
      kind: 's3',
      serverId: null,
      originalServerId: null,
      retargeted: false,
    };
  }

  if (sourceKind === 'local' || sourceKind === 'git') {
    if (!requested) {
      return {
        kind: 'local',
        serverId: null,
        originalServerId: null,
        retargeted: false,
      };
    }
    if (!input.allowRetarget) {
      throw restoreRequestError(RESTORE_SERVER_RETARGET_REQUIRED, 'target-refused');
    }
    return {
      kind: 'server',
      serverId: requested,
      originalServerId: null,
      retargeted: true,
    };
  }

  if (!requested) {
    return {
      kind: 'server',
      serverId: originalServerId,
      originalServerId,
      retargeted: false,
    };
  }

  const retargeted = requested !== originalServerId;
  if (retargeted && !input.allowRetarget) {
    throw restoreRequestError(RESTORE_SERVER_RETARGET_REQUIRED, 'target-refused');
  }
  return {
    kind: 'server',
    serverId: requested,
    originalServerId,
    retargeted,
  };
}

export type RestoreInPlaceSource = {
  sourceType: string;
  sourceKind?: string | null;
  sourcePath: string;
  serverId: string | null;
  dbName?: string | null;
  dbClient?: string | null;
  dbContainer?: string | null;
  dbHost?: string | null;
  dbUser?: string | null;
  volumeName?: string | null;
};

export type RestoreTargetRequest = {
  targetPath?: string;
  targetServerId?: string | null;
  databaseName?: string;
  databaseTarget?: RestoreDatabaseTarget;
  volumeName?: string;
  allowRetarget?: boolean;
};

/**
 * True when a restore request leaves the run's original target. Callers use it
 * to gate retargets for Bearer tokens without `remote_exec`.
 *
 * Explicit `allowRetarget` counts even when the values happen to match: the
 * caller asked to move the data, not to replay the original restore. A target
 * equal to the original (same path/server/database/volume) is not a retarget,
 * so an in-place restore may repeat its own values.
 */
export function restoreRequestIsRetarget(
  request: RestoreTargetRequest,
  source: RestoreInPlaceSource
): boolean {
  if (request.allowRetarget === true) return true;

  const originalServerId =
    source.sourceKind === 'local' || source.sourceKind === 's3' || source.sourceKind === 'git'
      ? null
      : source.serverId?.trim() || null;
  const requestedServerId = request.targetServerId?.trim() || null;
  if (requestedServerId && requestedServerId !== originalServerId) return true;

  const requestedPath = request.targetPath?.trim();
  if (requestedPath) {
    // A Git source has no filesystem target of its own (the bare mirror lives
    // inside LazyBackup), so any chosen directory is a retarget.
    if (source.sourceType === 'git_repo') return true;
    if (
      collapsePathForCompare(requestedPath) !==
      collapsePathForCompare(source.sourcePath)
    ) {
      return true;
    }
  }

  const requestedDatabase = request.databaseName?.trim();
  if (requestedDatabase && source.sourceType === 'database') {
    const original = (source.dbName || source.sourcePath).trim();
    if (requestedDatabase !== original) return true;
  }

  const requestedVolume = request.volumeName?.trim();
  if (requestedVolume && source.sourceType === 'docker_volume') {
    const original = (source.volumeName || source.sourcePath).trim();
    if (requestedVolume !== original) return true;
  }

  if (
    source.sourceType === 'database' &&
    databaseTargetIsRetarget(request.databaseTarget, {
      dbClient: source.dbClient,
      dbContainer: source.dbContainer,
      dbHost: source.dbHost,
      dbUser: source.dbUser,
    })
  ) {
    return true;
  }

  return false;
}
