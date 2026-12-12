export type EndpointKind = 'local' | 'server' | 's3' | 'peer';

export type DestinationConfigRef = {
  id: string;
  name: string;
  destinationPath: string;
  destinationKind?: EndpointKind | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
};

export type DestinationConflict = {
  id: string;
  name: string;
};

/**
 * Expand ~ and resolve relative paths the same way backup execution does.
 * Avoids Node-only imports so forms can reuse these helpers in the browser.
 */
export function resolveLocalBackupPath(destinationPath: string): string {
  let resolved = destinationPath.trim();

  if (resolved.startsWith('~')) {
    const home =
      typeof process !== 'undefined' && process.env.HOME
        ? process.env.HOME
        : '';
    if (home) {
      resolved = resolved.replace(/^~(?=\/|$)/, home);
    }
  }

  const isAbsolute =
    resolved.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(resolved);

  if (!isAbsolute && typeof process !== 'undefined' && typeof process.cwd === 'function') {
    const cwd = process.cwd().replace(/[/\\]+$/, '');
    resolved = `${cwd}/${resolved}`.replace(/\\/g, '/').replace(/\/+/g, '/');
  }

  return resolved.replace(/[/\\]+$/, '') || (resolved.startsWith('/') ? '/' : resolved);
}

/** Normalize a remote filesystem path for comparison (trim, collapse trailing slashes). */
export function normalizeRemotePath(remotePath: string): string {
  const trimmed = remotePath.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed === '/') {
    return '/';
  }
  return trimmed.replace(/\/+$/, '');
}

/** Normalize an S3 object key prefix (no leading slash; trailing slash stripped). */
export function normalizeS3Prefix(prefix: string): string {
  return prefix
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

/**
 * Collapse empty, `.` and `..` segments of a path/prefix without touching the
 * stored string. Linked-copy validation uses this so `/a/./b`, `/a//b` and
 * `/a/x/../b` cannot spell the same destination in two different ways.
 */
export function collapsePathForCompare(value: string): string {
  const normalized = value.trim().replace(/\\/g, '/');
  const absolute = normalized.startsWith('/');
  const segments: string[] = [];
  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else if (!absolute) {
        segments.push('..');
      }
      continue;
    }
    segments.push(segment);
  }
  const joined = segments.join('/');
  return absolute ? `/${joined}`.replace(/\/+$/, '') || '/' : joined;
}

/** Endpoint identity without the path (server/s3 profile/peer/host-local). */
export function destinationEndpointIdentity(options: {
  destinationKind?: string | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
}): string {
  const kind = options.destinationKind || 'local';
  if (kind === 'server') return `server:${options.destinationServerId || ''}`;
  if (kind === 's3') return `s3:${options.destinationS3ProfileId || ''}`;
  if (kind === 'peer') return `peer:${options.destinationPeerId || ''}`;
  return 'local';
}

/** Destination path for comparison, with dot segments and duplicate slashes collapsed. */
export function normalizeDestinationPathForCompare(options: {
  destinationKind?: string | null;
  destinationPath: string;
}): string {
  const kind = options.destinationKind || 'local';
  const base =
    kind === 'local'
      ? resolveLocalBackupPath(options.destinationPath)
      : kind === 'server'
        ? normalizeRemotePath(options.destinationPath)
        : normalizeS3Prefix(options.destinationPath);
  return collapsePathForCompare(base);
}

/**
 * Slug for path segments: lowercase, non-alnum → `-`, collapse/trim dashes.
 */
export function slugifyName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'backup';
}

/**
 * Root used when suggesting destinations.
 * Relative default (`./backups`) maps to `/backups` (Docker/README convention).
 */
export function getSuggestStorageRoot(
  envPath = typeof process !== 'undefined' ? process.env.BACKUP_STORAGE_PATH : undefined
): string {
  const raw = (envPath || './backups').trim();
  if (raw === './backups' || raw === 'backups' || raw === '.') {
    return '/backups';
  }
  if (raw.startsWith('/')) {
    return raw.replace(/\/+$/, '') || '/backups';
  }
  // Other relative / ~ paths: stable absolute UI default under /backups
  return '/backups';
}

export function suggestDestinationPath(options: {
  serverName?: string;
  backupName: string;
  storageRoot?: string;
}): string {
  const root = (options.storageRoot ?? getSuggestStorageRoot()).replace(/\/+$/, '') || '/backups';
  const serverSlug = slugifyName(options.serverName || 'local');
  const backupSlug = slugifyName(options.backupName || 'backup');
  return `${root}/${serverSlug}/${backupSlug}`;
}

/**
 * True when an absolute local path lies inside one of the allowed storage roots.
 * Relative paths and `~` paths are treated as unknown (`true`) because the browser
 * cannot resolve them against the server's working directory / home directory.
 */
export function isLocalPathInsideStorageRoots(
  localPath: string,
  roots: string[]
): boolean {
  const trimmed = localPath.trim();
  if (!trimmed || trimmed.startsWith('~')) {
    return true;
  }
  const isAbsolute = trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!isAbsolute) {
    return true;
  }
  const normalize = (value: string): string =>
    value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const target = normalize(trimmed);
  return roots.some((root) => {
    const allowed = normalize(root);
    return (
      allowed === '/' ||
      target === allowed ||
      target.startsWith(`${allowed}/`)
    );
  });
}

/** Normalized key for comparing local destinations (resolved, dot segments collapsed). */
export function destinationCompareKey(destinationPath: string): string {
  return collapsePathForCompare(resolveLocalBackupPath(destinationPath));
}

/**
 * Unique key for a destination endpoint (local path, remote server+path, S3 profile+prefix, or peer+prefix).
 */
export function destinationEndpointKey(options: {
  destinationKind?: EndpointKind | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  destinationPath: string;
}): string {
  const kind = options.destinationKind || 'local';
  // Collapse `.`/`..`/duplicate slashes for every endpoint kind: the run-time
  // paths (path.resolve / POSIX semantics) treat those spellings as the same
  // destination, so the uniqueness guard must too.
  const path = normalizeDestinationPathForCompare({
    destinationKind: kind,
    destinationPath: options.destinationPath,
  });
  if (kind === 'server') {
    const serverId = options.destinationServerId || '';
    return `server:${serverId}:${path}`;
  }
  if (kind === 's3') {
    const profileId = options.destinationS3ProfileId || '';
    return `s3:${profileId}:${path}`;
  }
  if (kind === 'peer') {
    const peerId = options.destinationPeerId || '';
    return `peer:${peerId}:${path}`;
  }
  return `local:${path}`;
}

export function destinationsAreSame(a: string, b: string): boolean {
  if (!a.trim() || !b.trim()) {
    return false;
  }
  return destinationCompareKey(a) === destinationCompareKey(b);
}

/** True if one absolute/normalized path is a parent of the other (not the same). */
export function pathsNest(left: string, right: string): boolean {
  if (!left || !right || left === right) {
    return false;
  }
  const leftFs = left.endsWith('/') ? left : `${left}/`;
  const rightFs = right.endsWith('/') ? right : `${right}/`;
  return right.startsWith(leftFs) || left.startsWith(rightFs);
}

/**
 * True if one resolved local path is a parent of the other (not the same path).
 */
export function destinationsNest(a: string, b: string): boolean {
  if (!a.trim() || !b.trim()) {
    return false;
  }
  return pathsNest(destinationCompareKey(a), destinationCompareKey(b));
}

function sameDestinationEndpoint(
  a: DestinationConfigRef,
  b: {
    destinationKind?: EndpointKind | null;
    destinationServerId?: string | null;
    destinationS3ProfileId?: string | null;
    destinationPeerId?: string | null;
    destinationPath: string;
  }
): boolean {
  return (
    destinationEndpointKey({
      destinationKind: a.destinationKind,
      destinationServerId: a.destinationServerId,
      destinationS3ProfileId: a.destinationS3ProfileId,
      destinationPeerId: a.destinationPeerId,
      destinationPath: a.destinationPath,
    }) ===
    destinationEndpointKey({
      destinationKind: b.destinationKind,
      destinationServerId: b.destinationServerId,
      destinationS3ProfileId: b.destinationS3ProfileId,
      destinationPeerId: b.destinationPeerId,
      destinationPath: b.destinationPath,
    })
  );
}

export function findExactConflictInList(
  configs: DestinationConfigRef[],
  destinationPath: string,
  excludeConfigId?: string,
  options?: {
    destinationKind?: EndpointKind | null;
    destinationServerId?: string | null;
    destinationS3ProfileId?: string | null;
    destinationPeerId?: string | null;
  }
): DestinationConflict | null {
  if (!destinationPath.trim()) {
    return null;
  }
  const target = {
    destinationKind: options?.destinationKind || 'local',
    destinationServerId: options?.destinationServerId ?? null,
    destinationS3ProfileId: options?.destinationS3ProfileId ?? null,
    destinationPeerId: options?.destinationPeerId ?? null,
    destinationPath,
  };
  for (const config of configs) {
    if (excludeConfigId && config.id === excludeConfigId) {
      continue;
    }
    if (sameDestinationEndpoint(config, target)) {
      return { id: config.id, name: config.name };
    }
  }
  return null;
}

export function findNestedOverlapsInList(
  configs: DestinationConfigRef[],
  destinationPath: string,
  excludeConfigId?: string,
  options?: {
    destinationKind?: EndpointKind | null;
    destinationServerId?: string | null;
    destinationS3ProfileId?: string | null;
    destinationPeerId?: string | null;
  }
): DestinationConflict[] {
  if (!destinationPath.trim()) {
    return [];
  }
  const targetKind = options?.destinationKind || 'local';
  const targetServerId = options?.destinationServerId ?? null;
  const targetS3Id = options?.destinationS3ProfileId ?? null;
  const targetPeerId = options?.destinationPeerId ?? null;

  // Nesting only applies to local destinations (or the same remote server / S3 profile / peer).
  const overlaps: DestinationConflict[] = [];
  for (const config of configs) {
    if (excludeConfigId && config.id === excludeConfigId) {
      continue;
    }
    const configKind = config.destinationKind || 'local';
    if (configKind !== targetKind) {
      continue;
    }
    if (targetKind === 'server') {
      if ((config.destinationServerId || null) !== targetServerId) {
        continue;
      }
      if (pathsNest(normalizeRemotePath(destinationPath), normalizeRemotePath(config.destinationPath))) {
        overlaps.push({ id: config.id, name: config.name });
      }
      continue;
    }
    if (targetKind === 's3') {
      if ((config.destinationS3ProfileId || null) !== targetS3Id) {
        continue;
      }
      if (pathsNest(normalizeS3Prefix(destinationPath), normalizeS3Prefix(config.destinationPath))) {
        overlaps.push({ id: config.id, name: config.name });
      }
      continue;
    }
    if (targetKind === 'peer') {
      if ((config.destinationPeerId || null) !== targetPeerId) {
        continue;
      }
      if (pathsNest(normalizeS3Prefix(destinationPath), normalizeS3Prefix(config.destinationPath))) {
        overlaps.push({ id: config.id, name: config.name });
      }
      continue;
    }
    if (destinationsNest(destinationPath, config.destinationPath)) {
      overlaps.push({ id: config.id, name: config.name });
    }
  }
  return overlaps;
}
