/**
 * Shapes of a plain path backup that need more than "copy the folder":
 * a source that is one file, and folders written one level too deep by
 * versions that pushed with `scp -r`.
 */
import fs from 'fs/promises';
import path from 'path';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { expandLocalPath } from '@/lib/backup/local-paths';
import { buildRemotePathKindCommand, parseRemotePathKind } from '@/lib/backup/remote-path-probe';
import { restoreRequestError } from '@/lib/backup/restore-errors';
import { parseRestoreSnapshot, type EffectiveRestoreConfig } from '@/lib/backup/restore-snapshot';
import type { SshSession } from '@/lib/ssh/session';

/** Whether the path source is a file (a missing source is left to the transfer to report). */
export async function detectSingleFileSource(
  sourceKind: string,
  sourcePath: string,
  sourceSsh: SshSession | null
): Promise<boolean> {
  if (sourceKind === 'local') {
    const stat = await fs.stat(expandLocalPath(sourcePath)).catch(() => null);
    return stat?.isFile() ?? false;
  }
  if (!sourceSsh) return false;
  const probe = await sourceSsh.execCommand(buildRemotePathKindCommand(sourcePath));
  return parseRemotePathKind(probe.stdout) === 'file';
}

/** Note it on the run, so a restore writes the file back instead of a folder. */
export async function recordSingleFileSource(historyId: string): Promise<void> {
  const row = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, historyId),
    columns: { configSnapshot: true },
  });
  const snapshot = parseRestoreSnapshot(row?.configSnapshot);
  if (!snapshot || snapshot.sourceIsFile) return;
  await db
    .update(backupHistory)
    .set({ configSnapshot: JSON.stringify({ ...snapshot, sourceIsFile: true }) })
    .where(eq(backupHistory.id, historyId));
}

/** The one file of a single-file backup inside its artifact folder. */
export function singleFileInTree(treePath: string, sourcePath: string): string {
  return path.join(treePath, path.posix.basename(sourcePath));
}

/** Restore source of a run: the file itself when the run copied one file into a folder. */
export async function singleFileOrTree(
  treePath: string,
  effective: Pick<EffectiveRestoreConfig, 'snapshot' | 'sourcePath'>
): Promise<string> {
  if (!effective.snapshot?.sourceIsFile) return treePath;
  const stat = await fs.stat(treePath);
  if (!stat.isDirectory()) return treePath;
  const file = singleFileInTree(treePath, effective.sourcePath);
  if (!(await fs.lstat(file).catch(() => null))?.isFile()) {
    throw restoreRequestError(`Backup file not found: ${file}`, 'artifact-missing');
  }
  return file;
}

/** Temp folder names earlier versions left as an extra level when relaying. */
const RELAY_DIR_RE = /^lazybackup-(?:relay|s3)-[A-Za-z0-9]{6}$/;

/**
 * Up to v0.10.0, a push to a server without rsync ran `scp -r`, which put the
 * whole tree inside one extra folder (named after the source, or after a
 * temporary relay folder) and recorded 0 files / 0 bytes. rsync always counts
 * at least the root folder, so those zeros identify such a run. Restoring it
 * as is would nest the data under the target. Null when the folder does not
 * have exactly that shape: then it is restored as stored.
 */
export async function unwrapNestedServerTree(options: {
  treePath: string;
  effective: Pick<EffectiveRestoreConfig, 'destinationKind' | 'sourcePath' | 'snapshot'>;
  history: { fileCount?: number | null; totalSize?: number | null };
}): Promise<{ treePath: string; log: string } | null> {
  const { treePath, effective, history } = options;
  if (effective.destinationKind !== 'server') return null;
  // Null means "not recorded", not "scp recorded nothing".
  if (history.fileCount !== 0 || history.totalSize !== 0) return null;
  const entries = await fs.readdir(treePath, { withFileTypes: true }).catch(() => []);
  if (entries.length === 0 || !entries.every((entry) => entry.isDirectory())) return null;
  const names = entries.map((entry) => entry.name);
  let chosen: string | null = null;
  if (names.every((name) => RELAY_DIR_RE.test(name))) {
    // Every run of an unversioned backup left its own relay folder: the last one is this run.
    const dated = await Promise.all(
      names.map(async (name) => ({
        name,
        mtimeMs: (await fs.stat(path.join(treePath, name))).mtimeMs,
      }))
    );
    dated.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (dated[1] && dated[1].mtimeMs === dated[0]!.mtimeMs) {
      throw restoreRequestError(
        `This backup holds several copies from earlier runs (${names.join(', ')}) and the newest cannot be told apart. Restore one of them with Browse files.`,
        'not-restorable'
      );
    }
    chosen = dated[0]!.name;
  } else if (names.length === 1) {
    const expected = path.posix.basename(effective.sourcePath.replace(/\/+$/, ''));
    // A linked copy was named after its parent's destination folder.
    if (names[0] === expected || effective.snapshot?.copyOfConfigId) chosen = names[0]!;
  }
  if (!chosen) return null;
  return {
    treePath: path.join(treePath, chosen),
    log: `Stored one level too deep by an earlier version: restoring the contents of "${chosen}"`,
  };
}
