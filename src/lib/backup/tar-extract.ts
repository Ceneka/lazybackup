/**
 * Safe extraction of a `.tar.gz` archive into a fresh temp directory.
 * Shared by path restores and restore tests. The archive is read twice, like a
 * streamed restore: a full safety check, then a re-emitted clean tar piped
 * into system tar, so both ways drop the same symlinks and accept any number
 * of members.
 */
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  droppedLinkLines,
  extractPathRestoreTree,
  scanPathRestoreArchive,
  SINGLE_FILE_MEMBER_NAME,
} from './path-stream-restore';
import { removeTree } from './remove-tree';

export type ExtractedArchive = {
  /** The restored tree, or the single file of a one-file backup. */
  treePath: string;
  /** Remove with {@link removeTree}: it may hold read-only folders. */
  tempDir: string;
  /** Links left out of the tree, for the restore log (capped). */
  notes: string[];
  /** Symlinks in the tree (S3 targets cannot store them). */
  symlinks: number;
};

export async function extractTarGzArchive(
  archivePath: string,
  signal?: AbortSignal
): Promise<ExtractedArchive> {
  signal?.throwIfAborted();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-extract-'));
  try {
    const scan = await scanPathRestoreArchive(createReadStream(archivePath), {
      allowExternalSymlinks: true,
      signal,
    });
    signal?.throwIfAborted();
    // A subfolder: the archive's own root metadata must not loosen the private
    // temp folder.
    const treeDir = path.join(tempDir, 'tree');
    await fs.mkdir(treeDir);
    const { state } = await extractPathRestoreTree({
      open: () => createReadStream(archivePath),
      label: path.basename(archivePath),
      scan,
      dir: treeDir,
      signal,
    });
    return {
      treePath: scan.layout.kind === 'file' ? path.join(treeDir, SINGLE_FILE_MEMBER_NAME) : treeDir,
      tempDir,
      notes: droppedLinkLines(state),
      symlinks: scan.symlinks - state.droppedSymlinks,
    };
  } catch (error) {
    await removeTree(tempDir);
    throw error;
  }
}
