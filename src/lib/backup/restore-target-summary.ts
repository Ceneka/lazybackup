/**
 * Compact, JSON-serialisable description of where a restore landed, stored on
 * `restore_runs.target_summary`. No secrets: only endpoint kinds/ids and the
 * concrete path/database/volume.
 */

export type RestoreTargetHostKind = 'local' | 'server' | 's3';

export type RestoreTargetSummary = {
  /** Where the data landed: this host, a configured server, or an S3 prefix. */
  hostKind: RestoreTargetHostKind;
  /** Destination server when `hostKind === 'server'` (retarget or original). */
  serverId: string | null;
  /** Filesystem target of a path/Git restore. */
  path: string | null;
  /** Target database name of a database restore. */
  database: string | null;
  /** Database connection overrides chosen for a database restore (never the password). */
  databaseHost?: string | null;
  databasePort?: number | null;
  databaseUser?: string | null;
  /** Target volume name of a Docker volume restore. */
  volume: string | null;
  /** The request left the run's original target (or asked `allowRetarget`). */
  retargeted: boolean;
  /** Selective restore: number of requested paths (absent/null for a full restore). */
  selectionCount?: number | null;
};

export type RestoreTargetRequestFields = {
  targetPath?: string | null;
  databaseName?: string | null;
  databaseTarget?: {
    host?: string | null;
    port?: number | null;
    user?: string | null;
  } | null;
  volumeName?: string | null;
  targetServerId?: string | null;
  includePaths?: readonly string[] | null;
};

function trimmed(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function resolveHostKind(input: {
  sourceKind?: string | null;
  serverId?: string | null;
  targetServerId?: string | null;
}): { hostKind: RestoreTargetHostKind; serverId: string | null } {
  if (input.sourceKind === 's3') return { hostKind: 's3', serverId: null };
  const requested = trimmed(input.targetServerId);
  if (requested) return { hostKind: 'server', serverId: requested };
  if (input.sourceKind === 'server') {
    return { hostKind: 'server', serverId: trimmed(input.serverId) };
  }
  return { hostKind: 'local', serverId: null };
}

/**
 * Describe the intended restore target. Mirrors `resolveRestoreTarget`'s
 * "requested value wins, otherwise the run's original" rule.
 */
export function buildRestoreTargetSummary(input: {
  sourceKind?: string | null;
  sourceType: string;
  /** Snapshot source server id (the original host for server sources). */
  serverId?: string | null;
  sourcePath?: string | null;
  dbName?: string | null;
  volumeName?: string | null;
  request: RestoreTargetRequestFields;
  retargeted: boolean;
}): RestoreTargetSummary {
  const host = resolveHostKind({
    sourceKind: input.sourceKind,
    serverId: input.serverId,
    targetServerId: input.request.targetServerId,
  });

  const sourceType = input.sourceType;
  const database =
    sourceType === 'database'
      ? trimmed(input.request.databaseName) ??
        trimmed(input.dbName) ??
        trimmed(input.sourcePath)
      : null;
  const volume =
    sourceType === 'docker_volume'
      ? trimmed(input.request.volumeName) ??
        trimmed(input.volumeName) ??
        trimmed(input.sourcePath)
      : null;
  const path =
    sourceType === 'path'
      ? trimmed(input.request.targetPath) ?? trimmed(input.sourcePath)
      : sourceType === 'git_repo'
        ? trimmed(input.request.targetPath)
        : null;

  const dbTarget = sourceType === 'database' ? input.request.databaseTarget : null;
  const databaseHost = trimmed(dbTarget?.host);
  const databaseUser = trimmed(dbTarget?.user);
  const databasePort =
    typeof dbTarget?.port === 'number' && Number.isInteger(dbTarget.port)
      ? dbTarget.port
      : null;

  return {
    hostKind: host.hostKind,
    serverId: host.serverId,
    path,
    database,
    ...(databaseHost ? { databaseHost } : {}),
    ...(databasePort != null ? { databasePort } : {}),
    ...(databaseUser ? { databaseUser } : {}),
    volume,
    retargeted: input.retargeted,
    ...(input.request.includePaths
      ? { selectionCount: input.request.includePaths.length }
      : {}),
  };
}

/** Human label for the concrete target, without the host qualifier. */
export function restoreTargetLabel(
  target: Pick<
    RestoreTargetSummary,
    | 'path'
    | 'database'
    | 'databaseHost'
    | 'databasePort'
    | 'databaseUser'
    | 'volume'
    | 'hostKind'
  >
): string {
  if (target.database) {
    const hostPort = target.databaseHost
      ? target.databasePort != null
        ? `${target.databaseHost}:${target.databasePort}`
        : target.databaseHost
      : target.databasePort != null
        ? `port ${target.databasePort}`
        : '';
    if (hostPort && target.databaseUser) {
      return `database ${target.database} on ${target.databaseUser}@${hostPort}`;
    }
    if (hostPort) return `database ${target.database} on ${hostPort}`;
    if (target.databaseUser) return `database ${target.database} as ${target.databaseUser}`;
    return `database ${target.database}`;
  }
  if (target.volume) return `volume ${target.volume}`;
  if (target.path) return target.path;
  return target.hostKind === 's3' ? 'S3 prefix' : 'the original target';
}

/**
 * One-line target for lists: `/srv/app on srv-1`, `database app`, `S3 prefix`.
 * `serverName` lets the UI show a friendly name instead of the stored id.
 */
export function formatRestoreTarget(
  target: RestoreTargetSummary,
  serverName?: string | null
): string {
  const label = restoreTargetLabel(target);
  if (target.hostKind === 's3') return `S3 · ${label}`;
  if (target.hostKind === 'server') {
    return `${serverName || target.serverId || 'server'} · ${label}`;
  }
  return label;
}

/** Parse a stored summary; malformed/legacy values render as null. */
export function parseRestoreTargetSummary(
  raw: unknown
): RestoreTargetSummary | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  const hostKind =
    obj.hostKind === 'server' || obj.hostKind === 's3' ? obj.hostKind : 'local';
  const stringOrNull = (candidate: unknown): string | null =>
    typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
  const databaseHost = stringOrNull(obj.databaseHost);
  const databaseUser = stringOrNull(obj.databaseUser);
  return {
    hostKind,
    serverId: stringOrNull(obj.serverId),
    path: stringOrNull(obj.path),
    database: stringOrNull(obj.database),
    ...(databaseHost ? { databaseHost } : {}),
    ...(typeof obj.databasePort === 'number' && Number.isSafeInteger(obj.databasePort)
      ? { databasePort: obj.databasePort }
      : {}),
    ...(databaseUser ? { databaseUser } : {}),
    volume: stringOrNull(obj.volume),
    retargeted: obj.retargeted === true,
    ...(typeof obj.selectionCount === 'number' && Number.isSafeInteger(obj.selectionCount)
      ? { selectionCount: obj.selectionCount }
      : {}),
  };
}
