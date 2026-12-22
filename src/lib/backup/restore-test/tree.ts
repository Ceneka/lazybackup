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
import { withS3Client, listObjectsUnderPrefixWithClient } from '@/lib/s3';
import { normalizeS3Prefix } from '../destination';
import { formatS3ArtifactPath, parseS3ArtifactPath } from '@/lib/s3';
import { toS3ProfileConfig } from '../destination-prep';
import { connectToServer } from '@/lib/ssh';
import type { ServerRow } from './runner-types';
import { shellSingleQuote } from '@/lib/ssh/rsync';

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

function compareRunCounts(input: {
  files: number;
  dirs: number;
  symlinks: number;
  symlinkBytes?: number;
  bytes: number;
  expectedFileCount?: number | null;
  expectedTotalSize?: number | null;
}): {
  compared: boolean;
  expectedFiles: number | null;
  expectedBytes: number | null;
} {
  const expectedFiles =
    input.expectedFileCount != null && input.expectedFileCount > 0
      ? input.expectedFileCount
      : null;
  const expectedBytes =
    input.expectedTotalSize != null && input.expectedTotalSize > 0
      ? input.expectedTotalSize
      : null;
  const symlinkBytes = input.symlinkBytes ?? 0;
  if (expectedFiles != null) {
    const entries = input.files + input.dirs + input.symlinks;
    // rsync reports its root directory too; the SCP fallback reports regular
    // files only (no dirs/symlinks). Accept either authoritative form.
    const acceptable = new Set([input.files, entries, entries + 1]);
    if (!acceptable.has(expectedFiles)) {
      throw new Error(
        `Path tree file count mismatch: backup run recorded ${expectedFiles} file(s), stored tree has ${entries} entries (${input.files} files, ${input.dirs} directories, ${input.symlinks} symlinks)`
      );
    }
  }
  if (expectedBytes != null) {
    // rsync's total file size also counts symlink target strings.
    const acceptable = new Set([input.bytes, input.bytes + symlinkBytes]);
    if (!acceptable.has(expectedBytes)) {
      throw new Error(
        `Path tree size mismatch: backup run recorded ${expectedBytes} byte(s), stored tree has ${input.bytes} regular-file bytes${symlinkBytes > 0 ? ` plus ${symlinkBytes} symlink target bytes` : ''}`
      );
    }
  }
  return {
    compared: expectedFiles != null || expectedBytes != null,
    expectedFiles,
    expectedBytes,
  };
}

export async function testLocalPathTree(options: {
  root: string;
  expectedFileCount?: number | null;
  expectedTotalSize?: number | null;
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
      note: 'Read the stored file completely',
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
  const expectedNote = compared.compared
    ? `counts match run history (${compared.expectedFiles ?? '—'} files, ${compared.expectedBytes ?? '—'} bytes)`
    : 'run history had no recorded counts to compare';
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
    `bytes=$(find "$root" -type f -exec wc -c {} + 2>/dev/null | awk '{s+=$1} END{printf "%.0f", s+0}')`,
    `sf=0; sb=0`,
    `for f in $(find "$root" -type f | LC_ALL=C sort | head -n 500); do`,
    `  [ "$sf" -ge ${TREE_SAMPLE_MAX_FILES} ] && break`,
    `  sz=$(wc -c < "$f" 2>/dev/null) || { echo "LB_SAMPLE_FAIL"; exit 4; }`,
    `  if [ "$sf" -gt 0 ] && [ $((sb + sz)) -gt ${TREE_SAMPLE_MAX_BYTES} ]; then continue; fi`,
    `  cat -- "$f" >/dev/null 2>&1 || { echo "LB_SAMPLE_FAIL"; exit 4; }`,
    `  sf=$((sf+1)); sb=$((sb+sz))`,
    `  [ "$sb" -ge ${TREE_SAMPLE_MAX_BYTES} ] && break`,
    `done`,
    `printf 'LB_STATS files=%s dirs=%s links=%s linkbytes=%s bytes=%s sample_files=%s sample_bytes=%s\\n' "$files" "$dirs" "$links" "$linkbytes" "$bytes" "$sf" "$sb"`,
  ].join('\n');
}

export async function testRemotePathTree(options: {
  server: ServerRow;
  root: string;
  expectedFileCount?: number | null;
  expectedTotalSize?: number | null;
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
    });
    log(
      `Remote path tree on ${server.name}: ${stats.files} file(s), ${stats.bytes} byte(s); read ${stats.sampleFiles} complete sample file(s) (${stats.sampleBytes} bytes)`
    );
    const expectedNote = compared.compared
      ? `counts match run history (${compared.expectedFiles ?? '—'} files, ${compared.expectedBytes ?? '—'} bytes)`
      : 'run history had no recorded counts to compare';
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
  expectedFileCount?: number | null;
  expectedTotalSize?: number | null;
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
    const objects = await listObjectsUnderPrefixWithClient(
      client,
      profile.bucket,
      prefix,
      { signal: options.signal }
    );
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
    });
    log(
      `S3 path tree ${options.artifactPath}: ${sorted.length} object(s), ${bytes} byte(s); read ${sampleFiles} complete sample object(s) (${sampleBytes} bytes)`
    );
    const expectedNote = compared.compared
      ? `counts match run history (${compared.expectedFiles ?? '—'} files, ${compared.expectedBytes ?? '—'} bytes)`
      : 'run history had no recorded counts to compare';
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
