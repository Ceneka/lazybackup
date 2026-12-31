/**
 * Container-aware hints for local paths.
 *
 * Inside Docker/Podman, "this host" is the LazyBackup container: /srv/data only
 * exists there when the host folder was mounted. Paths on the container's own
 * filesystem disappear when the container is recreated.
 */
import fs from 'fs/promises';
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

export const CONTAINER_LOCAL_SOURCE_HINT =
  'This is a folder inside the LazyBackup container, not on the host machine. To back up a folder of the machine, mount it (for example -v /srv/data:/source/data:ro) or add the machine as a Server over SSH.';

export function localSourceNotAccessibleMessage(
  sourcePath: string,
  inContainer: boolean
): string {
  const base = `Not accessible: ${sourcePath}`;
  return inContainer ? `${base}. ${CONTAINER_LOCAL_SOURCE_HINT}` : base;
}

export const CONTAINER_LOCAL_DESTINATION_WARNING =
  'This destination is inside the LazyBackup container and not under BACKUP_STORAGE_PATH. Files saved here can disappear when the container is recreated. Use a path under BACKUP_STORAGE_PATH, or mount a host folder there.';

export const CONTAINER_RESTORE_TARGET_WARNING =
  'This restore target is inside the LazyBackup container, not on a mounted volume. Restored files can disappear when the container is recreated. Restore to a mounted folder (for example under /backups) or onto an SSH server instead.';
