/**
 * Packed archive checks for restore tests (Docker volume archives, packed
 * path/git archives, deduplicated archives).
 *
 * The same pass-1 safety scanner and local extraction code as a real restore
 * are used. When the temp filesystem cannot hold the extracted tree, the test
 * still reads the whole archive once (verifying every member and the chunk
 * store) and reports honestly that it was checked by reading, not extracted.
 */
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { createGunzip } from 'zlib';
import type { RestoreArtifactInput } from '../restore-input';
import {
  restorePathStreamLocal,
  scanPathRestoreArchive,
  type PathRestoreScan,
} from '../path-stream-restore';
import { extractTarGzArchive } from '../tar-extract';
import { diskSpaceInfo } from '@/lib/maintenance/disk-space';

const MIB = 1024 * 1024;

/** Conservative temp space needed to extract an archive of `rawBytes`. */
export function estimateExtractionNeedBytes(input: {
  rawBytes?: number | null;
  compressedBytes?: number | null;
  historyTotalSize?: number | null;
}): number {
  const candidates: number[] = [32 * MIB];
  if (input.rawBytes != null && input.rawBytes > 0) {
    candidates.push(Math.ceil(input.rawBytes * 1.1) + 16 * MIB);
  }
  if (input.historyTotalSize != null && input.historyTotalSize > 0) {
    candidates.push(input.historyTotalSize * 5 + 16 * MIB);
  }
  if (input.compressedBytes != null && input.compressedBytes > 0) {
    candidates.push(input.compressedBytes * 5 + 16 * MIB);
  }
  return Math.max(...candidates);
}

export async function checkTempSpace(
  needBytes: number,
  tmpDir: string = os.tmpdir()
): Promise<{ enough: boolean; freeBytes: number | null; needBytes: number; path: string }> {
  const info = await diskSpaceInfo(tmpDir).catch(() => null);
  if (!info) return { enough: true, freeBytes: null, needBytes, path: tmpDir };
  return {
    enough: info.freeBytes >= needBytes,
    freeBytes: info.freeBytes,
    needBytes,
    path: info.path,
  };
}

/** Read one archive pass with the same safety rules as the streamed restore. */
export async function scanArchiveInput(
  input: RestoreArtifactInput,
  signal?: AbortSignal
): Promise<PathRestoreScan> {
  signal?.throwIfAborted();
  const stream = input.kind === 'file' ? createReadStream(input.path) : input.open(signal);
  return scanPathRestoreArchive(stream, {
    allowExternalSymlinks: true,
    signal,
  });
}

export type TreeStats = {
  files: number;
  dirs: number;
  symlinks: number;
  bytes: number;
  entries: number;
};

export async function walkTreeStats(root: string): Promise<TreeStats> {
  const stats: TreeStats = { files: 0, dirs: 0, symlinks: 0, bytes: 0, entries: 0 };
  const rootStat = await fs.lstat(root);
  if (rootStat.isFile()) {
    return { files: 1, dirs: 0, symlinks: 0, bytes: rootStat.size, entries: 1 };
  }
  if (!rootStat.isDirectory()) {
    return stats;
  }
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const stat = await fs.lstat(full);
      stats.entries += 1;
      if (stat.isSymbolicLink()) {
        stats.symlinks += 1;
      } else if (stat.isDirectory()) {
        stats.dirs += 1;
        stack.push(full);
      } else if (stat.isFile()) {
        stats.files += 1;
        stats.bytes += stat.size;
      }
    }
  }
  return stats;
}

export type ArchiveCheckResult = {
  files: number;
  bytes: number;
  /** True when extracted and counted on disk; false for a read-only check. */
  extracted: boolean;
  members: number;
  externalSymlinks: number;
  note: string | null;
};

/**
 * Verify an archive by reading it (and extracting when there is room).
 * `scan` may be reused when the caller already opened a pass; otherwise one is
 * read here.
 */
export async function checkRestoreArchive(options: {
  input: RestoreArtifactInput;
  scan?: PathRestoreScan;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Force the read-only path (caller already decided space is tight). */
  skipExtract?: boolean;
  /** Why extraction was skipped, for the honest result note. */
  skipReason?: string | null;
  tempParentDir?: string;
}): Promise<ArchiveCheckResult> {
  const { input, signal } = options;
  const log = options.log ?? (() => {});
  const scan = options.scan ?? (await scanArchiveInput(input, signal));
  signal?.throwIfAborted();
  log(
    `Archive read: ${scan.regularFiles} file(s), ${scan.fileBytes} byte(s), ${scan.members} member(s)${
      scan.externalSymlinks > 0 ? `, ${scan.externalSymlinks} external symlink(s) ignored` : ''
    }`
  );

  if (options.skipExtract) {
    return {
      files: scan.regularFiles,
      bytes: scan.fileBytes,
      extracted: false,
      members: scan.members,
      externalSymlinks: scan.externalSymlinks,
      note:
        options.skipReason ??
        'Checked by reading the complete archive (not extracted)',
    };
  }

  const parent = options.tempParentDir ?? os.tmpdir();
  const tempDir = await fs.mkdtemp(path.join(parent, 'lazybackup-restore-test-extract-'));
  let extractedTempDir: string | null = null;
  try {
    signal?.throwIfAborted();
    let treePath: string;
    if (input.kind === 'file') {
      const extracted = await extractTarGzArchive(input.path, signal);
      treePath = extracted.treePath;
      extractedTempDir = extracted.tempDir;
    } else {
      const target = path.join(tempDir, 'tree');
      await restorePathStreamLocal({
        input,
        scan,
        target,
        signal,
      });
      treePath = target;
    }
    signal?.throwIfAborted();
    const stats = await walkTreeStats(treePath);
    if (stats.files !== scan.regularFiles + scan.hardlinkMembers || stats.bytes !== scan.extractedFileBytes) {
      throw new Error(
        `Restore test extraction mismatch: archive listed ${scan.regularFiles + scan.hardlinkMembers} file(s) and ${scan.extractedFileBytes} byte(s), extracted tree has ${stats.files} file(s) and ${stats.bytes} byte(s)`
      );
    }
    log(
      `Extracted archive to a temporary directory and counted ${stats.files} file(s), ${stats.bytes} byte(s)`
    );
    return {
      files: stats.files,
      bytes: stats.bytes,
      extracted: true,
      members: scan.members,
      externalSymlinks: scan.externalSymlinks,
      note: null,
    };
  } finally {
    if (extractedTempDir) {
      await fs.rm(extractedTempDir, { recursive: true, force: true }).catch(() => {});
    }
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Decompress a gz artifact pass into a local file (SQLite restore test).
 * Returns the written plaintext byte size.
 */
export async function gunzipInputToFile(
  input: RestoreArtifactInput,
  outputPath: string,
  signal?: AbortSignal
): Promise<number> {
  signal?.throwIfAborted();
  const source = input.kind === 'file' ? createReadStream(input.path) : input.open(signal);
  await pipeline(
    source,
    createGunzip(),
    createWriteStream(outputPath, { mode: 0o600 }),
    ...(signal ? [{ signal }] : [])
  );
  const stat = await fs.stat(outputPath);
  if (input.kind === 'stream' && input.rawSize != null && stat.size !== input.rawSize) {
    throw new Error(
      `Restored SQLite snapshot is incomplete: got ${stat.size} bytes, expected ${input.rawSize}`
    );
  }
  return stat.size;
}
