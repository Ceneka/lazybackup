/**
 * Power-loss durability for received objects. A verified ACK makes the other
 * side delete its copy, so the bytes and the directory entry must be on disk
 * before the ACK is sent, not only in the page cache.
 */
import fs from 'fs/promises';
import path from 'path';

/** Filesystems that cannot fsync (some network/FUSE mounts, directories on Windows). */
const UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EISDIR', 'EACCES', 'EBADF']);

function ignoreUnsupported(error: unknown): void {
  const code = (error as NodeJS.ErrnoException)?.code ?? '';
  if (!UNSUPPORTED.has(code)) throw error;
}

async function syncPath(target: string, flags: string): Promise<void> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(target, flags);
    await handle.sync();
  } catch (error) {
    ignoreUnsupported(error);
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Called through this object so tests can observe the order of the calls. */
export const durable = {
  /** Flush a file's bytes. A real I/O error (EIO, ENOSPC) is thrown. */
  syncFile: (filePath: string): Promise<void> => syncPath(filePath, 'r+'),
  /** Flush a directory entry (the rename or the new folder in it). */
  syncDir: (dirPath: string): Promise<void> => syncPath(dirPath, 'r'),
};

/**
 * Move a finished temp file into place so that it survives a power cut.
 * `createdDir`: what an earlier `mkdir(…, { recursive: true })` for this
 * destination returned, when the caller already made the folders.
 */
export async function commitDurably(
  tempPath: string,
  destPath: string,
  createdDir?: string
): Promise<void> {
  const dir = path.dirname(destPath);
  const firstCreated = (await fs.mkdir(dir, { recursive: true })) ?? createdDir;
  await durable.syncFile(tempPath);
  await fs.rename(tempPath, destPath);
  await durable.syncDir(dir);
  if (!firstCreated) return;
  // New folders: their own entries live in their parents.
  const stop = path.dirname(path.resolve(firstCreated));
  let current = path.resolve(dir);
  while (current !== stop) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
    await durable.syncDir(current);
  }
}
