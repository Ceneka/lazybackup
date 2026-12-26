import type { Dirent } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import type { VersionRow } from './catalog';
import { OwnError } from './errors';

/**
 * Guards against the usual way a backup destroys itself: the source is suddenly
 * empty (a disk that is not mounted, a synced folder that logged out) and the
 * run stores "nothing" until retention has removed every good version.
 */

/** A gzip'd tar with no entries is about 30 bytes; one stored entry is well above this. */
const EMPTY_ARCHIVE_MAX_BYTES = 64;

/** True when this version may hold files. Unknown (older LazyBro, recovered) counts as yes. */
function mayHoldFiles(row: VersionRow): boolean {
  if (typeof row.file_count === 'number') return row.file_count > 0;
  return row.plain_bytes === null || row.plain_bytes > EMPTY_ARCHIVE_MAX_BYTES;
}

/**
 * True when an empty run would replace versions that have files. Once the owner
 * accepted an empty version (`file_count` 0 on the newest one), later empty runs
 * are the normal state again. An empty version of an older LazyBro was never
 * accepted by anyone, so it does not count.
 */
export function emptyRunNeedsConsent(versionsNewestFirst: VersionRow[]): boolean {
  const complete = versionsNewestFirst.filter((row) => row.status === 'complete');
  if (complete[0]?.file_count === 0) return false;
  return complete.some(mayHoldFiles);
}

export function emptySourceError(sourcePath: string): OwnError {
  return new OwnError(
    'source_empty',
    `The folder ${sourcePath} has no files now, but earlier backups do. Nothing was changed on your friend’s LazyBackup. If it is on a drive that is not connected, connect it. If you emptied it on purpose, choose “Back up the empty folder”.`
  );
}

export function unreadableSourceError(sourcePath: string): OwnError {
  return new OwnError(
    'source_unreadable',
    `LazyBro could not read any file in ${sourcePath}. Nothing was changed on your friend’s LazyBackup. Check the folder’s permissions and that its drive is connected.`
  );
}

/** A file or link that a run would store. A folder that cannot be listed is "unreadable". */
export async function firstFileState(root: string): Promise<'files' | 'empty' | 'unreadable'> {
  let unreadable = false;
  const queue: string[] = [root];
  while (queue.length > 0) {
    const dir = queue.pop()!;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      unreadable = true;
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() || entry.isSymbolicLink()) return 'files';
      if (entry.isDirectory()) queue.push(path.join(dir, entry.name));
    }
  }
  return unreadable ? 'unreadable' : 'empty';
}

/**
 * The version retention must not remove: the newest one that could read
 * everything. While files stay unreadable, newer versions lack them, so this is
 * their only copy. Older LazyBro versions did not record it; they count as full.
 */
export function newestFullVersionId(versionsNewestFirst: VersionRow[]): string | null {
  const full = versionsNewestFirst.find((row) => row.status === 'complete' && !row.unreadable_count);
  return full?.id ?? null;
}

export function unreadableNote(count: number): string {
  const items = count === 1 ? '1 file or folder' : `${count} files or folders`;
  return `The last backup left out ${items} LazyBro could not read. Your newest full version is kept until a backup can read everything.`;
}
