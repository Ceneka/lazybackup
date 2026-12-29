import {
  s3PhysicalEndpointIdentity,
  s3PhysicalIdentityFromLocation,
  serverPhysicalEndpointIdentity,
  type S3EndpointDetails,
  type ServerEndpointDetails,
} from './destination-identity';

export type EndpointKind = 'local' | 'server' | 's3' | 'peer';

export type DestinationEndpointOptions = {
  destinationKind?: EndpointKind | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  destinationPath?: string | null;
  /** Physical endpoint details when known (DB relations or the form). */
  destinationServer?: ServerEndpointDetails | null;
  destinationS3Profile?: S3EndpointDetails | null;
  destinationPeer?: { id?: string | null } | null;
  /** S3 history snapshots: `<endpoint>|<bucket>` recorded when the run started. */
  destinationS3Location?: string | null;
};

export type DestinationConfigRef = {
  id: string;
  name: string;
  destinationPath: string;
  destinationKind?: EndpointKind | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  destinationServer?: ServerEndpointDetails | null;
  destinationS3Profile?: S3EndpointDetails | null;
  destinationPeer?: { id?: string | null } | null;
  destinationS3Location?: string | null;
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

/** Physical endpoint identity when the endpoint details are known. */
export function destinationPhysicalIdentity(
  options: DestinationEndpointOptions
): string | null {
  const kind = options.destinationKind || 'local';
  if (kind === 'server') {
    return serverPhysicalEndpointIdentity(
      options.destinationServer,
      options.destinationPath ?? ''
    );
  }
  if (kind === 's3') {
    return (
      s3PhysicalEndpointIdentity(options.destinationS3Profile) ??
      s3PhysicalIdentityFromLocation(options.destinationS3Location)
    );
  }
  return null;
}

/**
 * Endpoint identity without the path (server/s3 profile/peer/host-local).
 * Uses the physical endpoint identity when known, else falls back to the
 * stored profile/server id (e.g. a browser that only has the ids).
 */
export function destinationEndpointIdentity(options: DestinationEndpointOptions): string {
  const kind = options.destinationKind || 'local';
  if (kind === 'server') {
    return (
      destinationPhysicalIdentity(options) ??
      `server:${options.destinationServerId ?? options.destinationServer?.id ?? ''}`
    );
  }
  if (kind === 's3') {
    return (
      destinationPhysicalIdentity(options) ??
      `s3:${options.destinationS3ProfileId ?? options.destinationS3Profile?.id ?? ''}`
    );
  }
  if (kind === 'peer') {
    return `peer:${options.destinationPeerId ?? options.destinationPeer?.id ?? ''}`;
  }
  return 'local';
}

/** True when both destination endpoints are the same storage (physical when known). */
export function destinationEndpointsMatch(
  a: DestinationEndpointOptions,
  b: DestinationEndpointOptions
): boolean {
  const kindA = a.destinationKind || 'local';
  const kindB = b.destinationKind || 'local';
  if (kindA !== kindB) return false;
  if (kindA === 'local') return true;
  if (kindA === 'peer') {
    const idA = a.destinationPeerId ?? a.destinationPeer?.id ?? '';
    const idB = b.destinationPeerId ?? b.destinationPeer?.id ?? '';
    return Boolean(idA) && idA === idB;
  }
  const physicalA = destinationPhysicalIdentity(a);
  const physicalB = destinationPhysicalIdentity(b);
  if (physicalA && physicalB) return physicalA === physicalB;
  if (kindA === 's3') {
    const idA = a.destinationS3ProfileId ?? a.destinationS3Profile?.id ?? '';
    const idB = b.destinationS3ProfileId ?? b.destinationS3Profile?.id ?? '';
    return Boolean(idA) && idA === idB;
  }
  const idA = a.destinationServerId ?? a.destinationServer?.id ?? '';
  const idB = b.destinationServerId ?? b.destinationServer?.id ?? '';
  return Boolean(idA) && idA === idB;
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
 * Unique key for a destination endpoint (local path, remote server+path, S3
 * endpoint+bucket+prefix when known, or peer+prefix).
 */
export function destinationEndpointKey(
  options: DestinationEndpointOptions & { destinationPath: string }
): string {
  const kind = options.destinationKind || 'local';
  // Collapse `.`/`..`/duplicate slashes for every endpoint kind: the run-time
  // paths (path.resolve / POSIX semantics) treat those spellings as the same
  // destination, so the uniqueness guard must too.
  const path = normalizeDestinationPathForCompare({
    destinationKind: kind,
    destinationPath: options.destinationPath,
  });
  const endpoint = destinationEndpointIdentity({
    ...options,
    destinationPath: options.destinationPath,
  });
  return `${endpoint}:${path}`;
}

function destinationRelativePathWithin(parent: string, child: string): string | null {
  if (parent === child) return '';
  if (!parent) {
    // S3/peer bucket/prefix root: "" contains every prefix.
    return child.startsWith('/') ? null : child || null;
  }
  if (parent === '/') {
    if (!child.startsWith('/')) return null;
    const rest = child.replace(/^\/+/, '');
    return rest || null;
  }
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  if (!child.startsWith(prefix)) return null;
  const rest = child.slice(prefix.length);
  return rest || null;
}

/**
 * Relative path below `parent` when `child` is the same destination (`''`) or
 * nested inside it on the same physical endpoint; null otherwise.
 */
export function destinationRelativePath(
  parent: DestinationEndpointOptions & { destinationPath: string },
  child: DestinationEndpointOptions & { destinationPath: string }
): string | null {
  const parentKind = parent.destinationKind || 'local';
  if ((child.destinationKind || 'local') !== parentKind) return null;
  if (!destinationEndpointsMatch(parent, child)) return null;
  const parentPath = normalizeDestinationPathForCompare({
    destinationKind: parentKind,
    destinationPath: parent.destinationPath,
  });
  const childPath = normalizeDestinationPathForCompare({
    destinationKind: parentKind,
    destinationPath: child.destinationPath,
  });
  return destinationRelativePathWithin(parentPath, childPath);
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
  b: DestinationEndpointOptions & { destinationPath: string }
): boolean {
  return (
    destinationEndpointKey({
      destinationKind: a.destinationKind,
      destinationServerId: a.destinationServerId,
      destinationS3ProfileId: a.destinationS3ProfileId,
      destinationPeerId: a.destinationPeerId,
      destinationPath: a.destinationPath,
      destinationServer: a.destinationServer,
      destinationS3Profile: a.destinationS3Profile,
      destinationPeer: a.destinationPeer,
      destinationS3Location: a.destinationS3Location,
    }) ===
    destinationEndpointKey({
      destinationKind: b.destinationKind,
      destinationServerId: b.destinationServerId,
      destinationS3ProfileId: b.destinationS3ProfileId,
      destinationPeerId: b.destinationPeerId,
      destinationPath: b.destinationPath,
      destinationServer: b.destinationServer,
      destinationS3Profile: b.destinationS3Profile,
      destinationPeer: b.destinationPeer,
      destinationS3Location: b.destinationS3Location,
    })
  );
}

export function findExactConflictInList(
  configs: DestinationConfigRef[],
  destinationPath: string,
  excludeConfigId?: string,
  options?: Omit<DestinationEndpointOptions, 'destinationPath'>
): DestinationConflict | null {
  if (!destinationPath.trim()) {
    return null;
  }
  const target: DestinationEndpointOptions & { destinationPath: string } = {
    destinationKind: options?.destinationKind || 'local',
    destinationServerId: options?.destinationServerId ?? null,
    destinationS3ProfileId: options?.destinationS3ProfileId ?? null,
    destinationPeerId: options?.destinationPeerId ?? null,
    destinationServer: options?.destinationServer ?? null,
    destinationS3Profile: options?.destinationS3Profile ?? null,
    destinationPeer: options?.destinationPeer ?? null,
    destinationS3Location: options?.destinationS3Location ?? null,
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
  options?: Omit<DestinationEndpointOptions, 'destinationPath'>
): DestinationConflict[] {
  if (!destinationPath.trim()) {
    return [];
  }
  const targetKind = options?.destinationKind || 'local';
  const target: DestinationEndpointOptions & { destinationPath: string } = {
    destinationKind: targetKind,
    destinationServerId: options?.destinationServerId ?? null,
    destinationS3ProfileId: options?.destinationS3ProfileId ?? null,
    destinationPeerId: options?.destinationPeerId ?? null,
    destinationServer: options?.destinationServer ?? null,
    destinationS3Profile: options?.destinationS3Profile ?? null,
    destinationPeer: options?.destinationPeer ?? null,
    destinationS3Location: options?.destinationS3Location ?? null,
    destinationPath,
  };

  // Nesting only applies on the same physical endpoint (local host, remote
  // server, S3 endpoint+bucket or peer).
  const overlaps: DestinationConflict[] = [];
  for (const config of configs) {
    if (excludeConfigId && config.id === excludeConfigId) {
      continue;
    }
    const configKind = config.destinationKind || 'local';
    if (configKind !== targetKind) {
      continue;
    }
    if (!destinationEndpointsMatch(config, target)) {
      continue;
    }
    if (targetKind === 'server') {
      if (pathsNest(normalizeRemotePath(destinationPath), normalizeRemotePath(config.destinationPath))) {
        overlaps.push({ id: config.id, name: config.name });
      }
      continue;
    }
    if (targetKind === 's3' || targetKind === 'peer') {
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
