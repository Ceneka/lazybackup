/**
 * Path-tree restore test (non-packaged mirror/prefix backups).
 *
 * A tree backup cannot be loaded into a database; the test walks the stored
 * tree, compares file/byte counts with the backup run's recorded stats and
 * reads a bounded, deterministic sample of complete files. It reports exactly
 * what it checked (never claims all files were read).
 */
import { GetObjectCommand } from '@aws-sdk/client-s3';
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import path from 'path';
import { headObjectSize, withS3Client, listObjectsUnderPrefixWithClient } from '@/lib/s3';
import { loadS3TreeManifest, s3TreeManifestKey } from '@/lib/s3/tree-manifest';
import { normalizeS3Prefix } from '../destination';
import { formatS3ArtifactPath, parseS3ArtifactPath } from '@/lib/s3';
import { toS3ProfileConfig } from '../destination-prep';
import { connectToServer } from '@/lib/ssh';
import type { ServerRow } from './runner-types';
import { shellSingleQuote } from '@/lib/ssh/rsync';
import { parseVanishedFileCount } from '@/lib/ssh/rsync-output';
import { parseBackupSkippedSymlinks } from '../log-format';

export const TREE_SAMPLE_MAX_FILES = 32;
export const TREE_SAMPLE_MAX_BYTES = 32 * 1024 * 1024;

export type PathTreeCheckResult = {
  files: number;
  dirs: number;
  symlinks: number;
  entries: number;
  bytes: number;
  sampleFiles: number;
  sampleBytes: number;
  comparedRunCounts: boolean;
  expectedFiles: number | null;
  expectedBytes: number | null;
  note: string;
};

type FileEntry = { rel: string; size: number };

async function walkLocal(root: string): Promise<FileEntry[]> {
  const out: FileEntry[] = [];
  const stack: string[] = [''];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const dir = relDir ? path.join(root, relDir) : root;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relDir ? path.posix.join(relDir, entry.name) : entry.name;
      const full = path.join(root, rel);
      const stat = await fs.lstat(full);
      if (stat.isDirectory()) {
        stack.push(rel);
      } else if (stat.isFile()) {
        out.push({ rel, size: stat.size });
      }
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

async function readLocalFileToEnd(file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const stream = createReadStream(file);
    stream.on('data', (chunk) => {
      total += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
    });
    stream.once('error', reject);
    stream.once('end', () => resolve(total));
  });
}

type ParsedLogCounts = {
  isScp: boolean;
  rsyncTotal: { files: number | null; bytes: number | null } | null;
  rsyncBreakdown: {
    files: number;
    reg: number;
    dirs: number;
    links: number;
    bytes: number | null;
  } | null;
  s3Files: { files: number; bytes: number | null } | null;
};

function parseCountNumber(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value.replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function parseLogCounts(logOutput: string | null | undefined): ParsedLogCounts {
  const text = logOutput ?? '';
  const isScp = /SCP Backup Summary:|Backup Transfer \(scp\)/.test(text);
  const totalFilesMatch = /Number of files:\s*([\d,]+)/.exec(text);
  const totalBytesMatch = /Total file size:\s*([\d,]+)\s*bytes/.exec(text);
  const totalFiles = parseCountNumber(totalFilesMatch?.[1]);
  const totalBytes = parseCountNumber(totalBytesMatch?.[1]);
  const breakdownMatch = /Number of files:\s*([\d,]+)\s*\(([^)]*)\)/.exec(text);
  let rsyncBreakdown: ParsedLogCounts['rsyncBreakdown'] = null;
  if (breakdownMatch && totalFiles != null) {
    const parts = breakdownMatch[2] ?? '';
    rsyncBreakdown = {
      files: totalFiles,
      reg: parseCountNumber(/reg:\s*([\d,]+)/.exec(parts)?.[1]) ?? 0,
      dirs: parseCountNumber(/dir:\s*([\d,]+)/.exec(parts)?.[1]) ?? 0,
      links: parseCountNumber(/link:\s*([\d,]+)/.exec(parts)?.[1]) ?? 0,
      bytes: totalBytes,
    };
  }
  const s3FilesMatch = /^Files:\s*([\d,]+)\s*$/m.exec(text);
  const s3BytesMatch = /^Total size:\s*([\d,]+)\s*bytes\s*$/m.exec(text);
  const s3FileCount = parseCountNumber(s3FilesMatch?.[1]);
  const s3Files =
    s3FileCount != null
      ? { files: s3FileCount, bytes: parseCountNumber(s3BytesMatch?.[1]) }
      : null;
  const rsyncTotal =
    totalFiles != null || totalBytes != null
      ? { files: totalFiles, bytes: totalBytes }
      : null;
  return { isScp, rsyncTotal, rsyncBreakdown, s3Files };
}

function positiveCount(value?: number | null): number | null {
  return value != null && value > 0 ? value : null;
}

type CompareRunCountsInput = {
  files: number;
  dirs: number;
  symlinks: number;
  symlinkBytes?: number;
  bytes: number;
  expectedFileCount?: number | null;
  expectedTotalSize?: number | null;
  /** Backup run log: method/count convention and skipped-symlink warnings. */
  logOutput?: string | null;
  enableFileRetention?: boolean;
  destinationKind?: string | null;
};

type CompareRunCountsResult = {
  compared: boolean;
  expectedFiles: number | null;
  expectedBytes: number | null;
  note: string;
};

export function compareRunCounts(input: CompareRunCountsInput): CompareRunCountsResult {
  const logCounts = parseLogCounts(input.logOutput);
  const skipped = parseBackupSkippedSymlinks(input.logOutput);
  const isS3 = input.destinationKind === 's3';
  const symlinkBytes = input.symlinkBytes ?? 0;
  const historyFiles = positiveCount(input.expectedFileCount);
  const historyBytes = positiveCount(input.expectedTotalSize);
  // rsync's `Number of files` / `Total file size` include every source symlink,
  // including the ones `--safe-links` skipped, and the root directory. The
  // warning block lists the skipped links so their entries/bytes are explained.
  const skippedCount = skipped.source === 'rsync' ? skipped.count : 0;
  const skippedTargetBytes = skipped.source === 'rsync' ? skipped.targetBytes : 0;
  // Files that vanished while being read are in the run's totals but were never
  // stored; their sizes are unknown.
  const vanishedCount = parseVanishedFileCount(input.logOutput);
  const allowedMissing = skippedCount + vanishedCount;
  const missingSizesKnown =
    vanishedCount === 0 && (skippedCount === 0 || skipped.detailLines >= skippedCount);
  const allowedText =
    `${skippedCount} skipped symlink(s)` +
    (vanishedCount > 0 ? ` and ${vanishedCount} file(s) that vanished during the backup` : '');

  type Convention =
    | {
        kind: 'rsync-breakdown';
        reg: number;
        dirs: number;
        links: number;
        totalFiles: number | null;
        totalBytes: number | null;
      }
    | {
        kind: 'rsync-total';
        files: number | null;
        bytes: number | null;
      }
    | { kind: 'files'; files: number | null; bytes: number | null };

  let convention: Convention;
  if (isS3 && logCounts.s3Files) {
    convention = {
      kind: 'files',
      files: logCounts.s3Files.files,
      bytes: logCounts.s3Files.bytes ?? historyBytes,
    };
  } else if (isS3) {
    // S3 objects are regular files only: no dirs, no symlinks, and skipped
    // symlinks were never part of the upload counts.
    convention = { kind: 'files', files: historyFiles, bytes: historyBytes };
  } else if (logCounts.isScp) {
    convention = {
      kind: 'files',
      files: logCounts.rsyncTotal?.files ?? historyFiles,
      bytes: logCounts.rsyncTotal?.bytes ?? historyBytes,
    };
  } else if (logCounts.rsyncBreakdown) {
    convention = {
      kind: 'rsync-breakdown',
      reg: logCounts.rsyncBreakdown.reg,
      dirs: logCounts.rsyncBreakdown.dirs,
      links: logCounts.rsyncBreakdown.links,
      totalFiles: logCounts.rsyncBreakdown.files ?? historyFiles,
      totalBytes: logCounts.rsyncBreakdown.bytes ?? historyBytes,
    };
  } else if (logCounts.s3Files && !logCounts.rsyncTotal) {
    // S3 source downloaded to a local/SSH tree: the log counts regular files.
    convention = {
      kind: 'files',
      files: logCounts.s3Files.files,
      bytes: logCounts.s3Files.bytes ?? historyBytes,
    };
  } else if (logCounts.rsyncTotal) {
    convention = {
      kind: 'rsync-total',
      files: logCounts.rsyncTotal.files ?? historyFiles,
      bytes: logCounts.rsyncTotal.bytes ?? historyBytes,
    };
  } else {
    convention = { kind: 'rsync-total', files: historyFiles, bytes: historyBytes };
  }

  const expectedFiles =
    convention.kind === 'rsync-breakdown'
      ? convention.totalFiles
      : convention.files;
  const expectedBytes =
    convention.kind === 'rsync-breakdown'
      ? convention.totalBytes
      : convention.bytes;

  const expectedHadFiles =
    convention.kind === 'rsync-breakdown'
      ? convention.reg > 0
      : convention.kind === 'files'
        ? (convention.files ?? 0) > 0
        : (convention.files ?? 0) > 1 || (convention.bytes ?? 0) > 0;
  if (expectedHadFiles && input.files === 0) {
    throw new Error(
      'Stored path tree is empty: the backup run recorded files but the stored tree has no regular files'
    );
  }

  if (input.enableFileRetention) {
    return {
      compared: false,
      expectedFiles,
      expectedBytes,
      note: 'file retention is enabled; file counts are not compared',
    };
  }

  if (expectedFiles == null && expectedBytes == null) {
    return {
      compared: false,
      expectedFiles: null,
      expectedBytes: null,
      note: 'run history had no recorded counts to compare',
    };
  }

  let extra = 0;
  let extraBytes = 0;
  let explainedMissing = 0;

  if (convention.kind === 'rsync-breakdown') {
    const expectedDirs = Math.max(0, convention.dirs - 1);
    const missingFiles = Math.max(0, convention.reg - input.files);
    const missingDirs = Math.max(0, expectedDirs - input.dirs);
    const missingLinks = Math.max(0, convention.links - input.symlinks);
    const totalMissing = missingFiles + missingDirs + missingLinks;
    explainedMissing = Math.min(totalMissing, allowedMissing);
    const unexplained = totalMissing - explainedMissing;
    if (unexplained > 0) {
      throw new Error(
        `Path tree file count mismatch: backup run recorded ${expectedFiles ?? convention.reg + convention.dirs + convention.links} file(s), stored tree has ${input.files} file(s), ${input.dirs} director${input.dirs === 1 ? 'y' : 'ies'} and ${input.symlinks} symlink(s); ${unexplained} missing after accounting for ${allowedText}`
      );
    }
    extra =
      Math.max(0, input.files - convention.reg) +
      Math.max(0, input.dirs - expectedDirs) +
      Math.max(0, input.symlinks - convention.links);
    if (convention.totalBytes != null) {
      const expectedRegular = Math.max(
        0,
        convention.totalBytes -
          symlinkBytes -
          (missingSizesKnown ? skippedTargetBytes : 0)
      );
      if (input.bytes < expectedRegular) {
        if (missingSizesKnown) {
          throw new Error(
            `Path tree size mismatch: backup run recorded ${convention.totalBytes} byte(s), stored tree has ${input.bytes} regular-file bytes; expected at least ${expectedRegular} byte(s) after symlink targets`
          );
        }
      } else {
        extraBytes = input.bytes - expectedRegular;
      }
    }
  } else if (convention.kind === 'rsync-total') {
    if (convention.files != null) {
      // rsync counts its root directory too; the walk counts subdirectories only.
      const storedEntries = input.files + input.dirs + input.symlinks + 1;
      const missing = Math.max(0, convention.files - storedEntries);
      explainedMissing = Math.min(missing, allowedMissing);
      const unexplained = missing - explainedMissing;
      if (unexplained > 0) {
        throw new Error(
          `Path tree file count mismatch: backup run recorded ${convention.files} file(s), stored tree has ${storedEntries} entries including its root (${input.files} files, ${input.dirs} directories, ${input.symlinks} symlinks); ${unexplained} missing after accounting for ${allowedText}`
        );
      }
      extra = Math.max(0, storedEntries - convention.files);
    }
    if (convention.bytes != null) {
      const expectedRegular = Math.max(
        0,
        convention.bytes -
          symlinkBytes -
          (missingSizesKnown ? skippedTargetBytes : 0)
      );
      if (input.bytes < expectedRegular) {
        if (missingSizesKnown) {
          throw new Error(
            `Path tree size mismatch: backup run recorded ${convention.bytes} byte(s), stored tree has ${input.bytes} regular-file bytes; expected at least ${expectedRegular} byte(s) after symlink targets`
          );
        }
      } else {
        extraBytes = input.bytes - expectedRegular;
      }
    }
  } else {
    if (convention.files != null) {
      const missing = Math.max(0, convention.files - input.files);
      explainedMissing = Math.min(missing, vanishedCount);
      if (missing > explainedMissing) {
        throw new Error(
          `Path tree file count mismatch: backup run recorded ${convention.files} file(s), stored tree has ${input.files} file(s); ${missing} missing`
        );
      }
      extra = Math.max(0, input.files - convention.files);
    }
    if (convention.bytes != null) {
      if (input.bytes < convention.bytes && vanishedCount === 0) {
        throw new Error(
          `Path tree size mismatch: backup run recorded ${convention.bytes} byte(s), stored tree has ${input.bytes} byte(s); ${convention.bytes - input.bytes} missing`
        );
      }
      extraBytes = Math.max(0, input.bytes - convention.bytes);
    }
  }

  const parts: string[] = [];
  if (extra > 0) {
    parts.push(
      `${extra} more than the last run recorded; files deleted at the source are kept`
    );
  }
  if (explainedMissing > 0) {
    parts.push(`${explainedMissing} fewer than recorded; explained by ${vanishedCount > 0 ? 'files that vanished during the backup or skipped symlinks' : 'skipped symlinks'}`);
  }
  if (parts.length === 0) {
    if (extraBytes > 0) {
      parts.push(`${extraBytes} byte(s) more than the last run recorded`);
    } else {
      parts.push(
        `counts match run history (${expectedFiles ?? '—'} files, ${expectedBytes ?? '—'} bytes)`
      );
    }
  }
  return {
    compared: true,
    expectedFiles,
    expectedBytes,
    note: parts.join('; '),
  };
}

export async function testLocalPathTree(options: {
  root: string;
  expectedFileCount?: number | null;
  expectedTotalSize?: number | null;
  logOutput?: string | null;
  enableFileRetention?: boolean;
  destinationKind?: string | null;
  signal?: AbortSignal;
  log?: (line: string) => void;
}): Promise<PathTreeCheckResult> {
  const log = options.log ?? (() => {});
  options.signal?.throwIfAborted();
  const stat = await fs.lstat(options.root).catch(() => null);
  if (!stat) throw new Error(`Stored path tree not found: ${options.root}`);
  if (stat.isFile()) {
    log(`Reading the single stored file ${options.root}`);
    options.signal?.throwIfAborted();
    const bytes = await readLocalFileToEnd(options.root);
    const compared = compareRunCounts({
      files: 1,
      dirs: 0,
      symlinks: 0,
      bytes,
      expectedFileCount: options.expectedFileCount,
      expectedTotalSize: options.expectedTotalSize,
      logOutput: options.logOutput,
      enableFileRetention: options.enableFileRetention,
      destinationKind: options.destinationKind,
    });
    return {
      files: 1,
      dirs: 0,
      symlinks: 0,
      entries: 1,
      bytes,
      sampleFiles: 1,
      sampleBytes: bytes,
      comparedRunCounts: compared.compared,
      expectedFiles: compared.expectedFiles,
      expectedBytes: compared.expectedBytes,
      note:
        compared.compared
          ? `Read the stored file completely; ${compared.note}`
          : `Read the stored file completely; ${compared.note}`,
    };
  }
  if (!stat.isDirectory()) {
    throw new Error(`Stored path tree is not a directory or regular file: ${options.root}`);
  }

  // Walk counts everything without reading file data.
  let files = 0;
  let dirs = 0;
  let symlinks = 0;
  let symlinkBytes = 0;
  let bytes = 0;
  const stack = [options.root];
  while (stack.length > 0) {
    options.signal?.throwIfAborted();
    const dir = stack.pop()!;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const st = await fs.lstat(full);
      if (st.isSymbolicLink()) {
        symlinks += 1;
        const target = await fs.readlink(full).catch(() => '');
        symlinkBytes += Buffer.byteLength(target);
      } else if (st.isDirectory()) {
        dirs += 1;
        stack.push(full);
      } else if (st.isFile()) {
        files += 1;
        bytes += st.size;
      }
    }
  }
  const compared = compareRunCounts({
    files,
    dirs,
    symlinks,
    symlinkBytes,
    bytes,
    expectedFileCount: options.expectedFileCount,
    expectedTotalSize: options.expectedTotalSize,
    logOutput: options.logOutput,
    enableFileRetention: options.enableFileRetention,
    destinationKind: options.destinationKind,
  });

  const list = await walkLocal(options.root);
  let sampleFiles = 0;
  let sampleBytes = 0;
  const sampleNames: string[] = [];
  for (const file of list) {
    options.signal?.throwIfAborted();
    if (sampleFiles >= TREE_SAMPLE_MAX_FILES) break;
    if (sampleFiles > 0 && sampleBytes + file.size > TREE_SAMPLE_MAX_BYTES) continue;
    const full = path.join(options.root, ...file.rel.split('/'));
    const read = await readLocalFileToEnd(full);
    if (read !== file.size) {
      throw new Error(
        `Stored file ${file.rel} changed while being read (${read} of ${file.size} bytes)`
      );
    }
    sampleFiles += 1;
    sampleBytes += read;
    if (sampleNames.length < 5) sampleNames.push(file.rel);
    if (sampleBytes >= TREE_SAMPLE_MAX_BYTES) break;
  }
  log(
    `Path tree: ${files} file(s), ${dirs} director${dirs === 1 ? 'y' : 'ies'}, ${bytes} byte(s); read ${sampleFiles} complete sample file(s) (${sampleBytes} bytes)`
  );
  const expectedNote = compared.note;
  return {
    files,
    dirs,
    symlinks,
    entries: files + dirs + symlinks,
    bytes,
    sampleFiles,
    sampleBytes,
    comparedRunCounts: compared.compared,
    expectedFiles: compared.expectedFiles,
    expectedBytes: compared.expectedBytes,
    note:
      sampleFiles === list.length
        ? `Read all ${sampleFiles} file(s); ${expectedNote}`
        : `Read a bounded sample of ${sampleFiles} of ${files} file(s) (${sampleBytes} bytes); ${expectedNote}`,
  };
}

function parseRemoteStats(
  stdout: string
): {
  files: number;
  dirs: number;
  links: number;
  linkBytes: number;
  bytes: number;
  sampleFiles: number;
  sampleBytes: number;
} | null {
  const match = stdout.match(
    /LB_STATS files=(\d+) dirs=(\d+) links=(\d+) linkbytes=(\d+) bytes=(\d+) sample_files=(\d+) sample_bytes=(\d+)/
  );
  if (!match) return null;
  return {
    files: Number(match[1]),
    dirs: Number(match[2]),
    links: Number(match[3]),
    linkBytes: Number(match[4]),
    bytes: Number(match[5]),
    sampleFiles: Number(match[6]),
    sampleBytes: Number(match[7]),
  };
}

/**
 * Remote script: count files/dirs/links and bytes, then read a bounded sample
 * of complete files to /dev/null and report both.
 */
export function buildRemoteTreeCheckCommand(root: string): string {
  const quotedRoot = shellSingleQuote(root);
  return [
    `root=${quotedRoot}`,
    `[ -d "$root" ] || { echo LB_NOT_DIR; exit 3; }`,
    `files=$(find "$root" -type f | wc -l | tr -d ' ')`,
    `dirs=$(find "$root" -mindepth 1 -type d | wc -l | tr -d ' ')`,
    `links=$(find "$root" -type l | wc -l | tr -d ' ')`,
    `linkbytes=$(find "$root" -type l -exec sh -c 'for l do printf "%s" "$(readlink "$l")"; done' sh {} + 2>/dev/null | wc -c | tr -d ' ')`,
    // wc adds a `total` line per batch; stored paths are absolute, so it is unmistakable.
    `bytes=$(LC_ALL=C find "$root" -type f -exec wc -c {} + 2>/dev/null | awk '!(NF == 2 && $2 == "total") {s+=$1} END{printf "%.0f", s+0}')`,
    `sf=0; sb=0`,
    `while IFS= read -r f; do`,
    // A name with a line break arrives in pieces: not sampled.
    `  [ -f "$f" ] || continue`,
    `  [ "$sf" -ge ${TREE_SAMPLE_MAX_FILES} ] && break`,
    `  sz=$(wc -c < "$f" 2>/dev/null) || { echo "LB_SAMPLE_FAIL"; exit 4; }`,
    `  if [ "$sf" -gt 0 ] && [ $((sb + sz)) -gt ${TREE_SAMPLE_MAX_BYTES} ]; then continue; fi`,
    `  cat -- "$f" >/dev/null 2>&1 || { echo "LB_SAMPLE_FAIL"; exit 4; }`,
    `  sf=$((sf+1)); sb=$((sb+sz))`,
    `  [ "$sb" -ge ${TREE_SAMPLE_MAX_BYTES} ] && break`,
    // A here-document keeps the loop (and its counters) in this shell.
    `done <<LB_FILES`,
    `$(find "$root" -type f | LC_ALL=C sort | head -n 500)`,
    `LB_FILES`,
    `printf 'LB_STATS files=%s dirs=%s links=%s linkbytes=%s bytes=%s sample_files=%s sample_bytes=%s\\n' "$files" "$dirs" "$links" "$linkbytes" "$bytes" "$sf" "$sb"`,
  ].join('\n');
}

export async function testRemotePathTree(options: {
  server: ServerRow;
  root: string;
  expectedFileCount?: number | null;
  expectedTotalSize?: number | null;
  logOutput?: string | null;
  enableFileRetention?: boolean;
  destinationKind?: string | null;
  signal?: AbortSignal;
  log?: (line: string) => void;
}): Promise<PathTreeCheckResult> {
  const log = options.log ?? (() => {});
  options.signal?.throwIfAborted();
  const server = {
    ...options.server,
    password: options.server.password || null,
    privateKey: options.server.privateKey || null,
    sshKeyId: options.server.sshKeyId || null,
    systemKeyPath: options.server.systemKeyPath || null,
  };
  const ssh = await connectToServer(
    server,
    options.signal ? { signal: options.signal } : undefined
  );
  try {
    const result = await ssh.execCommand(buildRemoteTreeCheckCommand(options.root), {
      signal: options.signal,
    });
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || 'remote check failed').trim();
      if (result.stdout.includes('LB_SAMPLE_FAIL')) {
        throw new Error(`Could not read a sample file from ${options.root}: ${detail}`);
      }
      if (result.stdout.includes('LB_NOT_DIR')) {
        throw new Error(`Stored path tree is not a directory on ${server.name}: ${options.root}`);
      }
      throw new Error(`Remote path tree check failed: ${detail}`);
    }
    const stats = parseRemoteStats(result.stdout);
    if (!stats) {
      throw new Error(`Remote path tree check returned no stats: ${result.stdout.trim()}`);
    }
    const compared = compareRunCounts({
      files: stats.files,
      dirs: stats.dirs,
      symlinks: stats.links,
      symlinkBytes: stats.linkBytes,
      bytes: stats.bytes,
      expectedFileCount: options.expectedFileCount,
      expectedTotalSize: options.expectedTotalSize,
      logOutput: options.logOutput,
      enableFileRetention: options.enableFileRetention,
      destinationKind: options.destinationKind,
    });
    log(
      `Remote path tree on ${server.name}: ${stats.files} file(s), ${stats.bytes} byte(s); read ${stats.sampleFiles} complete sample file(s) (${stats.sampleBytes} bytes)`
    );
    const expectedNote = compared.note;
    return {
      files: stats.files,
      dirs: stats.dirs,
      symlinks: stats.links,
      entries: stats.files + stats.dirs + stats.links,
      bytes: stats.bytes,
      sampleFiles: stats.sampleFiles,
      sampleBytes: stats.sampleBytes,
      comparedRunCounts: compared.compared,
      expectedFiles: compared.expectedFiles,
      expectedBytes: compared.expectedBytes,
      note:
        stats.sampleFiles >= stats.files && stats.files > 0
          ? `Read all ${stats.files} file(s) on ${server.name}; ${expectedNote}`
          : `Read a bounded sample of ${stats.sampleFiles} of ${stats.files} file(s) on ${server.name} (${stats.sampleBytes} bytes); ${expectedNote}`,
    };
  } finally {
    ssh.dispose();
  }
}

export async function testS3PathTree(options: {
  artifactPath: string;
  destinationS3Profile: Parameters<typeof toS3ProfileConfig>[0];
  /** The run's `artifactSha256`: which files a restore of it reads. */
  manifestSha256?: string | null;
  expectedFileCount?: number | null;
  expectedTotalSize?: number | null;
  logOutput?: string | null;
  enableFileRetention?: boolean;
  destinationKind?: string | null;
  signal?: AbortSignal;
  log?: (line: string) => void;
}): Promise<PathTreeCheckResult> {
  const log = options.log ?? (() => {});
  options.signal?.throwIfAborted();
  const parsed = parseS3ArtifactPath(options.artifactPath);
  if (!parsed) throw new Error(`Invalid S3 artifact path: ${options.artifactPath}`);
  const profile = toS3ProfileConfig(options.destinationS3Profile);
  const prefix = normalizeS3Prefix(parsed.key);
  return withS3Client(profile, async (client) => {
    let objects = await listObjectsUnderPrefixWithClient(
      client,
      profile.bucket,
      prefix,
      { signal: options.signal }
    );
    const { manifest, warning } = await loadS3TreeManifest(
      client,
      profile.bucket,
      prefix,
      options.manifestSha256,
      options.signal
    );
    if (warning) log(`WARNING: ${warning}`);
    if (manifest) {
      const byKey = new Map(objects.map((object) => [object.key, object]));
      const missing: string[] = [];
      objects = [];
      for (const file of manifest.files) {
        const key = prefix ? `${prefix}/${file.path}` : file.path;
        let object = byKey.get(key);
        if (!object) {
          // MinIO leaves `a/b` out of listings while an object `a` exists.
          const size = await headObjectSize(profile, key, { signal: options.signal });
          if (size !== null) object = { key, size, lastModifiedMs: 0 };
        }
        if (object) objects.push(object);
        else missing.push(file.path);
        if (missing.length >= 20 && !options.enableFileRetention) break;
      }
      if (missing.length > 0 && !options.enableFileRetention) {
        throw new Error(
          `Files of this run are missing from S3 (${missing.length >= 20 ? 'at least ' : ''}${missing.length}): ${missing.slice(0, 5).map((name) => JSON.stringify(name)).join(', ')}`
        );
      }
    } else {
      objects = objects.filter((object) => object.key !== s3TreeManifestKey(prefix));
    }
    if (objects.length === 0) {
      throw new Error(`No objects found under ${formatS3ArtifactPath(profile.bucket, prefix)}`);
    }
    let bytes = 0;
    const sorted = [...objects].sort((a, b) => a.key.localeCompare(b.key));
    for (const obj of sorted) bytes += obj.size ?? 0;

    let sampleFiles = 0;
    let sampleBytes = 0;
    for (const obj of sorted) {
      options.signal?.throwIfAborted();
      if (sampleFiles >= TREE_SAMPLE_MAX_FILES) break;
      const size = obj.size ?? 0;
      if (sampleFiles > 0 && sampleBytes + size > TREE_SAMPLE_MAX_BYTES) continue;
      const response = await client.send(
        new GetObjectCommand({ Bucket: profile.bucket, Key: obj.key }),
        { abortSignal: options.signal }
      );
      if (!response.Body) throw new Error(`S3 object ${obj.key} returned no body`);
      let read = 0;
      for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
        options.signal?.throwIfAborted();
        read += chunk.byteLength;
        if (read > TREE_SAMPLE_MAX_BYTES + 1 && sampleFiles > 0) {
          throw new Error(`S3 object ${obj.key} exceeded the sample read limit`);
        }
      }
      if (obj.size != null && read !== obj.size) {
        throw new Error(
          `S3 object ${obj.key} changed while being read (${read} of ${obj.size} bytes)`
        );
      }
      sampleFiles += 1;
      sampleBytes += read;
      if (sampleBytes >= TREE_SAMPLE_MAX_BYTES) break;
    }
    const compared = compareRunCounts({
      files: sorted.length,
      dirs: 0,
      symlinks: 0,
      bytes,
      expectedFileCount: options.expectedFileCount,
      expectedTotalSize: options.expectedTotalSize,
      logOutput: options.logOutput,
      enableFileRetention: options.enableFileRetention,
      destinationKind: options.destinationKind ?? 's3',
    });
    log(
      `S3 path tree ${options.artifactPath}: ${sorted.length} object(s), ${bytes} byte(s); read ${sampleFiles} complete sample object(s) (${sampleBytes} bytes)`
    );
    const expectedNote = compared.note;
    return {
      files: sorted.length,
      dirs: 0,
      symlinks: 0,
      entries: sorted.length,
      bytes,
      sampleFiles,
      sampleBytes,
      comparedRunCounts: compared.compared,
      expectedFiles: compared.expectedFiles,
      expectedBytes: compared.expectedBytes,
      note:
        sampleFiles >= sorted.length
          ? `Read all ${sorted.length} object(s) from S3; ${expectedNote}`
          : `Read a bounded sample of ${sampleFiles} of ${sorted.length} object(s) from S3 (${sampleBytes} bytes); ${expectedNote}`,
    };
  });
}
