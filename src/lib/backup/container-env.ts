/**
 * Container-aware hints for local paths.
 *
 * Inside Docker/Podman, "this host" is the LazyBackup container: /srv/data only
 * exists there when the host folder was mounted. Paths on the container's own
 * filesystem disappear when the container is recreated.
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { expandLocalPath } from './local-paths';

export type ContainerFileExists = (filePath: string) => Promise<boolean>;

const defaultFileExists: ContainerFileExists = async (filePath) => {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
};

/** Docker creates /.dockerenv; Podman creates /run/.containerenv. */
export async function detectRunningInContainer(
  fileExists: ContainerFileExists = defaultFileExists
): Promise<boolean> {
  return (await fileExists('/.dockerenv')) || (await fileExists('/run/.containerenv'));
}

export type PathDeviceInfo = { dev: number | bigint };
export type PathDeviceStat = (filePath: string) => Promise<PathDeviceInfo | null>;

async function defaultStatDevice(filePath: string): Promise<PathDeviceInfo | null> {
  try {
    const info = await fs.stat(filePath);
    return { dev: info.dev };
  } catch {
    return null;
  }
}

async function nearestExistingDevice(
  targetPath: string,
  stat: PathDeviceStat
): Promise<bigint | number | null> {
  let resolved: string;
  try {
    resolved = expandLocalPath(targetPath);
  } catch {
    return null;
  }
  let current = resolved;
  while (true) {
    const info = await stat(current);
    if (info) return info.dev;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * This process's own container (when running inside Docker/Podman), so a
 * "stop containers" step never stops LazyBackup itself. Docker sets the
 * hostname to the short container id by default; cgroup paths hold the full id.
 */
export type OwnContainerIdentity = { hostname: string; ids: string[] };

const HEX_ID_RE = /[0-9a-f]{12,64}/i;

export async function detectOwnContainerIdentity(deps: {
  isInContainer?: () => Promise<boolean>;
  fileExists?: ContainerFileExists;
  hostname?: () => string;
  readFile?: (filePath: string) => Promise<string>;
} = {}): Promise<OwnContainerIdentity | null> {
  const inContainer = await (
    deps.isInContainer ??
    (() => detectRunningInContainer(deps.fileExists))
  )().catch(() => false);
  if (!inContainer) return null;

  const hostname = (deps.hostname ?? os.hostname)().trim().toLowerCase();
  const ids = new Set<string>();
  if (hostname && HEX_ID_RE.test(hostname) && hostname.length >= 12) ids.add(hostname);
  const readFile = deps.readFile ?? ((filePath: string) => fs.readFile(filePath, 'utf8'));
  for (const filePath of ['/proc/self/cgroup', '/proc/self/mountinfo']) {
    try {
      const text = await readFile(filePath);
      for (const match of text.matchAll(new RegExp(HEX_ID_RE.source, 'gi'))) {
        ids.add(match[0].toLowerCase());
      }
    } catch {
      // Not readable (non-Linux or restricted): hostname comparison still works.
    }
  }
  return { hostname, ids: [...ids] };
}

/** Compare a docker inspect result with this process's container identity. */
export function isOwnContainer(
  container: { id?: string | null; hostname?: string | null; name?: string | null },
  own: OwnContainerIdentity | null | undefined
): boolean {
  if (!own) return false;
  const id = (container.id ?? '').toLowerCase();
  const ownHostname = own.hostname.toLowerCase();
  if (id) {
    for (const ownId of own.ids) {
      if (ownId && (id === ownId || id.startsWith(ownId) || ownId.startsWith(id))) {
        return true;
      }
    }
  }
  const containerHostname = (container.hostname ?? '').trim().toLowerCase();
  if (ownHostname && containerHostname && containerHostname === ownHostname) return true;
  return Boolean(ownHostname && container.name && container.name.toLowerCase() === ownHostname);
}

/**
 * Whether a target is on a mounted volume inside a container: its st_dev
 * differs from `/` (using the nearest existing parent while the target does
 * not exist yet). Null when it cannot be determined.
 */
export async function isPathOnMountedVolume(
  targetPath: string,
  deps: { root?: string; stat?: PathDeviceStat } = {}
): Promise<boolean | null> {
  const root = deps.root ?? '/';
  const stat = deps.stat ?? defaultStatDevice;
  const rootInfo = await stat(root);
  if (!rootInfo) return null;
  const targetDev = await nearestExistingDevice(targetPath, stat);
  if (targetDev === null) return null;
  return String(targetDev) !== String(rootInfo.dev);
}
