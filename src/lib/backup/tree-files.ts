/**
 * Live browsing/reading of plain path-tree artifacts (local directory, SSH
 * directory or S3 object prefix). One directory at a time; symlinks are never
 * followed outside the tree root.
 */
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { pack } from 'tar-stream';
import { createGzip } from 'zlib';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { normalizeS3Prefix } from './destination';
import { confineS3KeyPath } from './local-paths';
import { S3_SOURCE_DIR_MODE, S3_SOURCE_FILE_MODE } from './s3-path-source';
import { joinS3Key, uploadFile, withS3Client, type S3ProfileConfig } from '@/lib/s3';
import {
  loadS3TreeManifest,
  S3_TREE_MANIFEST_NAME,
  s3TreeManifestKey,
  type S3TreeManifest,
  type S3TreeManifestFile,
} from '@/lib/s3/tree-manifest';
import {
  buildRsyncArgv,
  remotePathShellWord,
  runRsync,
  shellSingleQuote,
} from '@/lib/ssh/rsync';
import type { SshSession } from '@/lib/ssh/session';
import {
  streamRemoteCommandOutput,
  type SshCommandTarget,
} from '@/lib/ssh/stream-command';
import { TAR_LITERAL_NAMES } from './full-tar-dedup-path';
import { restoreRequestError } from './restore-errors';
import {
  captureLocalExistingDirMetadata,
  implicitParentSelectionPaths,
  restoreLocalExistingDirMetadata,
} from './restore-dir-metadata';

export type TreeEntryType = 'file' | 'dir' | 'symlink';

export type TreeEntry = {
  name: string;
  path: string;
  type: TreeEntryType;
  size: number;
  mtime: number;
  mode: number;
  linkTarget?: string;
};

export type LocalTreeLocation = { kind: 'local'; root: string };
export type SshTreeLocation = {
  kind: 'ssh';
  root: string;
  ssh: SshSession;
  target: SshCommandTarget;
};
export type S3TreeLocation = {
  kind: 's3';
  profile: S3ProfileConfig;
  bucket: string;
  prefix: string;
  /** File list of the run; null/omitted = everything under the prefix. */
  manifest?: S3TreeManifest | null;
};
export type TreeLocation = LocalTreeLocation | SshTreeLocation | S3TreeLocation;

/** Normalize a request path ('' for root); rejects traversal/absolute/NUL (a backslash is part of a name). */
export function normalizeTreeRequestPath(raw: string | null | undefined): string {
  if (raw == null) return '';
  if (typeof raw !== 'string') {
    throw restoreRequestError('Path must be a string', 'invalid-request');
  }
  if (raw.includes('\0')) {
    throw restoreRequestError('Path contains a NUL byte', 'invalid-request');
  }
  if (raw.startsWith('/')) {
    throw restoreRequestError(`Path must be relative: ${JSON.stringify(raw)}`, 'invalid-request');
  }
  const parts: string[] = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw restoreRequestError(`Path must not contain "..": ${JSON.stringify(raw)}`, 'invalid-request');
    }
    parts.push(segment);
  }
  return parts.join('/');
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Ensure no component of `rel` (relative to `root`) is a symlink. */
export async function assertLocalNoSymlinkPath(root: string, rel: string): Promise<void> {
  const parts = rel ? rel.split('/') : [];
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]!);
    const st = await fs.lstat(current);
    if (st.isSymbolicLink()) {
      throw restoreRequestError(
        `Refusing to follow symlink ${JSON.stringify(parts.slice(0, i + 1).join('/'))} inside the backup tree`,
        'not-restorable'
      );
    }
  }
}

export async function listLocalTreeDirectory(
  root: string,
  relPath: string,
  signal?: AbortSignal
): Promise<TreeEntry[]> {
  signal?.throwIfAborted();
  const rel = normalizeTreeRequestPath(relPath);
  const dirPath = rel ? path.join(root, ...rel.split('/')) : root;
  if (rel) {
    try {
      await assertLocalNoSymlinkPath(root, rel);
    } catch (error) {
      if (isMissingError(error)) {
        throw restoreRequestError(`Path not found in backup: ${rel || '/'}`, 'invalid-request');
      }
      throw error;
    }
  }
  const st = await fs.lstat(dirPath).catch((error) => {
    if (isMissingError(error)) {
      throw restoreRequestError(`Path not found in backup: ${rel || '/'}`, 'invalid-request');
    }
    throw error;
  });
  if (st.isSymbolicLink()) {
    throw restoreRequestError(
      `Refusing to follow symlink ${JSON.stringify(rel)} inside the backup tree`,
      'not-restorable'
    );
  }
  if (!st.isDirectory()) {
    throw restoreRequestError(`Not a directory in backup: ${rel || '/'}`, 'invalid-request');
  }
  const names = await fs.readdir(dirPath);
  names.sort((a, b) => a.localeCompare(b));
  const entries: TreeEntry[] = [];
  for (const name of names) {
    signal?.throwIfAborted();
    const full = path.join(dirPath, name);
    const entryStat = await fs.lstat(full);
    if (entryStat.isSymbolicLink()) {
      let linkTarget: string | undefined;
      try {
        linkTarget = await fs.readlink(full);
      } catch {
        linkTarget = undefined;
      }
      entries.push({
        name,
        path: rel ? `${rel}/${name}` : name,
        type: 'symlink',
        size: 0,
        mtime: Math.floor(entryStat.mtimeMs / 1000),
        mode: entryStat.mode & 0o7777,
        ...(linkTarget !== undefined ? { linkTarget } : {}),
      });
    } else if (entryStat.isDirectory()) {
      entries.push({
        name,
        path: rel ? `${rel}/${name}` : name,
        type: 'dir',
        size: 0,
        mtime: Math.floor(entryStat.mtimeMs / 1000),
        mode: entryStat.mode & 0o7777,
      });
    } else if (entryStat.isFile()) {
      entries.push({
        name,
        path: rel ? `${rel}/${name}` : name,
        type: 'file',
        size: entryStat.size,
        mtime: Math.floor(entryStat.mtimeMs / 1000),
        mode: entryStat.mode & 0o7777,
      });
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// SSH tree
// ---------------------------------------------------------------------------

function joinRemoteTreePath(root: string, rel: string): string {
  const trimmed = root.replace(/\/+$/, '');
  if (!rel) return root;
  if (!trimmed) return `/${rel}`;
  return `${trimmed}/${rel}`;
}

const SSH_LIST_PRIMARY_SCRIPT = (quoted: string) =>
  `p=${quoted}; ` +
  `LC_ALL=C find "$p" -mindepth 1 -maxdepth 1 -printf '%y\\0%s\\0%T@\\0%m\\0%f\\0%l\\0'`;

const SSH_LIST_FALLBACK_SCRIPT = (quoted: string) =>
  `p=${quoted}; ` +
  `find "$p" -mindepth 1 -maxdepth 1 -print0 | xargs -0 sh -c '` +
  `for f do if [ -L "$f" ]; then printf "l\\0"; elif [ -d "$f" ]; then printf "d\\0"; elif [ -f "$f" ]; then printf "f\\0"; else continue; fi; ` +
  `stat -c "%s" "$f"; printf "\\0"; stat -c "%Y" "$f"; printf "\\0"; stat -c "%a" "$f"; printf "\\0"; ` +
  `printf "%s\\0" "$(basename -- "$f")"; ` +
  `if [ -L "$f" ]; then printf "%s\\0" "$(readlink "$f")"; else printf "\\0"; fi; done' sh`;

function sshTreePathChecks(root: string, rel: string): string[] {
  const normalized = normalizeTreeRequestPath(rel);
  const parts = normalized ? normalized.split('/') : [];
  const checks: string[] = [];
  if (parts.length === 0) {
    const quoted = remotePathShellWord(joinRemoteTreePath(root, ''));
    checks.push(
      `if [ -L ${quoted} ]; then echo LB_SYMLINK >&2; exit 4; fi`,
      `if [ ! -d ${quoted} ]; then echo LB_NOT_DIR >&2; exit 3; fi`
    );
    return checks;
  }
  let prefix = '';
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const quoted = remotePathShellWord(joinRemoteTreePath(root, prefix));
    checks.push(`if [ -L ${quoted} ]; then echo LB_SYMLINK >&2; exit 4; fi`);
    checks.push(`if [ ! -d ${quoted} ]; then echo LB_NOT_DIR >&2; exit 3; fi`);
  }
  return checks;
}

export function buildSshListDirectoryCommand(root: string, rel: string, fallback = false): string {
  const normalized = normalizeTreeRequestPath(rel);
  const target = joinRemoteTreePath(root, normalized);
  const quoted = remotePathShellWord(target);
  const script = fallback
    ? SSH_LIST_FALLBACK_SCRIPT(quoted)
    : SSH_LIST_PRIMARY_SCRIPT(quoted);
  const checks = sshTreePathChecks(root, normalized);
  return `sh -lc ${shellSingleQuote(`${checks.join('; ')}; ${script}`)}`;
}

const SSH_VALIDATE_SELECTION_SCRIPT = [
  'root=$1',
  'shift',
  'for p in "$@"; do',
  '  if [ -z "$p" ]; then',
  '    if [ -L "$root" ]; then printf "LB_SYMLINK\\0%s\\0" "$root"; exit 4; fi',
  '    if [ ! -d "$root" ]; then printf "LB_MISSING\\0%s\\0" "$root"; exit 5; fi',
  '    continue',
  '  fi',
  '  base=${root%/}',
  '  if [ -z "$base" ]; then full="/$p"; else full="$base/$p"; fi',
  '  cur=$base',
  '  oldIFS=$IFS',
  '  IFS=/',
  '  set -f',
  '  for comp in $p; do',
  '    if [ -z "$cur" ]; then cur="/$comp"; else cur="$cur/$comp"; fi',
  '    if [ -L "$cur" ]; then IFS=$oldIFS; printf "LB_SYMLINK\\0%s\\0" "$cur"; exit 4; fi',
  '    if [ ! -e "$cur" ]; then IFS=$oldIFS; printf "LB_MISSING\\0%s\\0" "$p"; exit 5; fi',
  '    if [ "$cur" != "$full" ] && [ ! -d "$cur" ]; then IFS=$oldIFS; printf "LB_MISSING\\0%s\\0" "$p"; exit 5; fi',
  '  done',
  '  IFS=$oldIFS',
  '  set +f',
  'done',
  'printf "LB_OK\\0"',
].join('\n');

/** One remote shell command that validates every selected path exists and crosses no symlink. */
export function buildSshValidateSelectionCommand(
  root: string,
  selection: readonly string[]
): string {
  const args = selection.map((item) => shellSingleQuote(item)).join(' ');
  return `sh -c ${shellSingleQuote(SSH_VALIDATE_SELECTION_SCRIPT)} sh ${remotePathShellWord(root)}${args ? ` ${args}` : ''}`;
}

export function parseSshDirectoryListing(stdout: string, relPath: string): TreeEntry[] {
  const rel = normalizeTreeRequestPath(relPath);
  const fields = stdout.split('\0');
  // Each entry has 6 fields; the final empty piece after the trailing NUL is ignored.
  const entries: TreeEntry[] = [];
  for (let i = 0; i + 5 < fields.length; i += 6) {
    const typeChar = fields[i]!;
    if (!typeChar) continue;
    const size = Number(fields[i + 1] ?? '0');
    const mtimeRaw = Number(fields[i + 2] ?? '0');
    const modeRaw = fields[i + 3] ?? '0';
    const name = fields[i + 4]!;
    const linkTarget = fields[i + 5]!;
    if (!name || name === '.' || name === '..') continue;
    const type: TreeEntryType =
      typeChar === 'd' ? 'dir' : typeChar === 'l' ? 'symlink' : 'file';
    const entry: TreeEntry = {
      name,
      path: rel ? `${rel}/${name}` : name,
      type,
      size: Number.isFinite(size) ? Math.max(0, Math.floor(size)) : 0,
      mtime: Number.isFinite(mtimeRaw) ? Math.floor(mtimeRaw) : 0,
      mode: Number.isFinite(parseInt(modeRaw, 8)) ? parseInt(modeRaw, 8) & 0o7777 : 0o644,
    };
    if (type === 'symlink' && linkTarget) entry.linkTarget = linkTarget;
    entries.push(entry);
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

function sshListingFailure(
  result: { code: number | null; stderr?: string; stdout?: string },
  rel: string
): Error | null {
  const stderr = result.stderr || '';
  if (stderr.includes('LB_SYMLINK')) {
    return restoreRequestError(
      `Refusing to follow symlink in backup path: ${rel || '/'}`,
      'not-restorable'
    );
  }
  if (stderr.includes('LB_NOT_DIR')) {
    return restoreRequestError(`Path not found in backup: ${rel || '/'}`, 'invalid-request');
  }
  return null;
}

export async function listSshTreeDirectory(
  ssh: SshSession,
  root: string,
  relPath: string,
  signal?: AbortSignal
): Promise<TreeEntry[]> {
  const rel = normalizeTreeRequestPath(relPath);
  let result = await ssh.execCommand(buildSshListDirectoryCommand(root, rel), {
    signal,
  });
  let failure = sshListingFailure(result, rel);
  if (failure) throw failure;
  if (result.code !== 0) {
    const retry = await ssh.execCommand(buildSshListDirectoryCommand(root, rel, true), {
      signal,
    });
    failure = sshListingFailure(retry, rel);
    if (failure) throw failure;
    if (retry.code === 0) {
      result = retry;
    } else {
      throw new Error(
        `Failed to list ${rel || '/'} on the backup server: ${(retry.stderr || retry.stdout || '').trim() || `exit ${retry.code}`}`
      );
    }
  }
  if (result.code !== 0) {
    throw new Error(
      `Failed to list ${rel || '/'} on the backup server: ${(result.stderr || result.stdout || '').trim() || `exit ${result.code}`}`
    );
  }
  return parseSshDirectoryListing(result.stdout || '', rel);
}

function remoteOutputToReadable(
  handle: Awaited<ReturnType<typeof streamRemoteCommandOutput>>,
  label: string
): Readable {
  let finished = false;
  const generator = async function* (): AsyncGenerator<Buffer, void, void> {
    try {
      for await (const chunk of handle.stdout) {
        yield chunk;
      }
      const completion = await handle.completion;
      finished = true;
      if (completion.spawnError) throw completion.spawnError;
      if (completion.code !== 0) {
        throw new Error(
          `${label} failed (exit ${completion.code ?? completion.signal ?? 'unknown'}): ${completion.stderr.trim()}`
        );
      }
    } finally {
      if (!finished) {
        try {
          handle.kill();
        } catch {
          // already gone
        }
      }
    }
  };
  return Readable.from(generator());
}

// ---------------------------------------------------------------------------
// S3 tree
// ---------------------------------------------------------------------------

async function listS3DirectoryPages(
  profile: S3ProfileConfig,
  bucket: string,
  prefix: string,
  signal?: AbortSignal
): Promise<{ prefixes: string[]; objects: Array<{ key: string; size: number; lastModifiedMs: number }> }> {
  return withS3Client(profile, async (client) => {
    const prefixes: string[] = [];
    const objects: Array<{ key: string; size: number; lastModifiedMs: number }> = [];
    let continuationToken: string | undefined;
    const seenTokens = new Set<string>();
    do {
      signal?.throwIfAborted();
      const result = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          Delimiter: '/',
          ContinuationToken: continuationToken,
        }),
        signal ? { abortSignal: signal } : undefined
      );
      for (const cp of result.CommonPrefixes || []) {
        if (cp.Prefix) prefixes.push(cp.Prefix);
      }
      for (const obj of result.Contents || []) {
        if (!obj.Key || obj.Key.endsWith('/')) continue;
        objects.push({
          key: obj.Key,
          size: obj.Size ?? 0,
          lastModifiedMs: obj.LastModified?.getTime() ?? 0,
        });
      }
      if (!result.IsTruncated) {
        continuationToken = undefined;
      } else {
        const token = result.NextContinuationToken;
        if (!token) throw new Error('S3 listing was truncated without a continuation token');
        if (seenTokens.has(token)) throw new Error('S3 listing repeated a continuation token');
        seenTokens.add(token);
        continuationToken = token;
      }
    } while (continuationToken);
    return { prefixes, objects };
  });
}

/** S3 tree of one run: loads the file list the run recorded, when it did. */
export async function openS3TreeLocation(options: {
  profile: S3ProfileConfig;
  bucket: string;
  prefix: string;
  manifestSha256: string | null | undefined;
  signal?: AbortSignal;
}): Promise<S3TreeLocation> {
  const loaded = await withS3Client(options.profile, (client) =>
    loadS3TreeManifest(
      client,
      options.bucket,
      options.prefix,
      options.manifestSha256,
      options.signal
    )
  );
  return {
    kind: 's3',
    profile: options.profile,
    bucket: options.bucket,
    prefix: options.prefix,
    manifest: loaded.manifest,
  };
}

function manifestFileEntry(file: S3TreeManifestFile): TreeEntry {
  return {
    name: file.path.slice(file.path.lastIndexOf('/') + 1),
    path: file.path,
    type: 'file',
    size: file.size,
    mtime: Math.floor(file.mtimeMs / 1000),
    mode: 0o644,
  };
}

function manifestDirEntry(relPath: string): TreeEntry {
  return {
    name: relPath.slice(relPath.lastIndexOf('/') + 1),
    path: relPath,
    type: 'dir',
    size: 0,
    mtime: 0,
    mode: 0o755,
  };
}

function listManifestDirectory(manifest: S3TreeManifest, rel: string): TreeEntry[] {
  const base = rel ? `${rel}/` : '';
  const entries = new Map<string, TreeEntry>();
  for (const file of manifest.files) {
    if (!file.path.startsWith(base)) continue;
    const slash = file.path.indexOf('/', base.length);
    if (slash === -1) {
      entries.set(file.path, manifestFileEntry(file));
    } else {
      const dir = file.path.slice(0, slash);
      if (!entries.has(dir)) entries.set(dir, manifestDirEntry(dir));
    }
  }
  if (entries.size === 0) {
    throw restoreRequestError(`Path not found in backup: ${rel || '/'}`, 'invalid-request');
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function statManifestEntry(manifest: S3TreeManifest, rel: string): TreeEntry | null {
  let isDir = false;
  for (const file of manifest.files) {
    if (file.path === rel) return manifestFileEntry(file);
    if (file.path.startsWith(`${rel}/`)) isDir = true;
  }
  return isDir ? manifestDirEntry(rel) : null;
}

/** Objects of the tree selected by `selection` ('' = all); throws when one is missing. */
async function resolveS3Selection(
  source: S3TreeLocation,
  selection: readonly string[],
  signal?: AbortSignal
): Promise<Array<{ key: string; rel: string; size: number }>> {
  const base = normalizeS3Prefix(source.prefix);
  const keyOf = (rel: string) => (base ? `${base}/${rel}` : rel);
  const out = new Map<string, { key: string; rel: string; size: number }>();
  const add = (key: string, size: number) => {
    const rel = base && key.startsWith(`${base}/`) ? key.slice(base.length + 1) : key;
    if (!rel || rel === S3_TREE_MANIFEST_NAME || out.has(rel)) return;
    out.set(rel, { key, rel, size });
  };
  for (const selected of selection) {
    signal?.throwIfAborted();
    if (source.manifest) {
      const before = out.size;
      let found = false;
      for (const file of source.manifest.files) {
        if (selected === '' || file.path === selected || file.path.startsWith(`${selected}/`)) {
          found = true;
          add(keyOf(file.path), file.size);
        }
      }
      if (!found && out.size === before) {
        throw selected === ''
          ? restoreRequestError('Backup S3 tree is empty', 'artifact-missing')
          : restoreRequestError(`Path not found in backup: ${selected}`, 'invalid-request');
      }
      continue;
    }
    if (selected !== '') {
      const exact = await listS3ExactKey(source.profile, source.bucket, keyOf(selected), signal);
      if (exact) {
        add(keyOf(selected), exact.size);
        continue;
      }
    }
    const listPrefix = selected === '' ? (base ? `${base}/` : '') : `${keyOf(selected)}/`;
    const objects = await listS3PrefixObjects(source.profile, source.bucket, listPrefix, signal);
    if (objects.length === 0) {
      throw selected === ''
        ? restoreRequestError('Backup S3 tree is empty', 'artifact-missing')
        : restoreRequestError(`Path not found in backup: ${selected}`, 'invalid-request');
    }
    for (const obj of objects) add(obj.key, obj.size);
  }
  return [...out.values()];
}

export async function listS3TreeDirectory(
  profile: S3ProfileConfig,
  bucket: string,
  rootPrefix: string,
  relPath: string,
  signal?: AbortSignal
): Promise<TreeEntry[]> {
  const rel = normalizeTreeRequestPath(relPath);
  const base = normalizeS3Prefix(rootPrefix);
  const prefix = rel ? `${joinS3Key(base, rel)}/` : base ? `${base}/` : '';
  const { prefixes, objects } = await listS3DirectoryPages(profile, bucket, prefix, signal);
  const entries: TreeEntry[] = [];
  for (const cp of prefixes) {
    const name = cp.slice(prefix.length).replace(/\/+$/, '');
    if (!name) continue;
    entries.push({
      name,
      path: rel ? `${rel}/${name}` : name,
      type: 'dir',
      size: 0,
      mtime: 0,
      mode: 0o755,
    });
  }
  for (const obj of objects) {
    const name = obj.key.slice(prefix.length);
    if (!name || name.includes('/') || obj.key === s3TreeManifestKey(base)) continue;
    entries.push({
      name,
      path: rel ? `${rel}/${name}` : name,
      type: 'file',
      size: obj.size,
      mtime: Math.floor(obj.lastModifiedMs / 1000),
      mode: 0o644,
    });
  }
  if (entries.length === 0) {
    // An empty directory marker (`<prefix>/`) still means the directory exists.
    const marker = await listS3ExactKey(profile, bucket, prefix, signal);
    if (!marker) {
      throw restoreRequestError(`Path not found in backup: ${rel || '/'}`, 'invalid-request');
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

async function listS3ExactKey(
  profile: S3ProfileConfig,
  bucket: string,
  key: string,
  signal?: AbortSignal
): Promise<{ size: number; lastModifiedMs: number } | null> {
  return withS3Client(profile, async (client) => {
    const result = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 1 }),
      signal ? { abortSignal: signal } : undefined
    );
    const obj = (result.Contents || []).find((item) => item.Key === key);
    if (!obj) return null;
    return {
      size: obj.Size ?? 0,
      lastModifiedMs: obj.LastModified?.getTime() ?? 0,
    };
  });
}

async function listS3PrefixObjects(
  profile: S3ProfileConfig,
  bucket: string,
  prefix: string,
  signal?: AbortSignal,
  limit = 100_000
): Promise<Array<{ key: string; size: number; lastModifiedMs: number }>> {
  return withS3Client(profile, async (client) => {
    const out: Array<{ key: string; size: number; lastModifiedMs: number }> = [];
    let continuationToken: string | undefined;
    do {
      signal?.throwIfAborted();
      const result = await client.send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: continuationToken }),
        signal ? { abortSignal: signal } : undefined
      );
      for (const obj of result.Contents || []) {
        if (!obj.Key || obj.Key.endsWith('/')) continue;
        out.push({
          key: obj.Key,
          size: obj.Size ?? 0,
          lastModifiedMs: obj.LastModified?.getTime() ?? 0,
        });
        if (out.length > limit) {
          throw restoreRequestError(
            `Selection under s3://${bucket}/${prefix} exceeds ${limit} objects; narrow the selection`,
            'invalid-request'
          );
        }
      }
      continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined;
      if (result.IsTruncated && !continuationToken) {
        throw new Error('S3 listing was truncated without a continuation token');
      }
    } while (continuationToken);
    return out;
  });
}

// ---------------------------------------------------------------------------
// Common tree operations
// ---------------------------------------------------------------------------

export async function listTreeDirectory(
  loc: TreeLocation,
  relPath: string,
  signal?: AbortSignal
): Promise<TreeEntry[]> {
  if (loc.kind === 'local') return listLocalTreeDirectory(loc.root, relPath, signal);
  if (loc.kind === 'ssh') return listSshTreeDirectory(loc.ssh, loc.root, relPath, signal);
  if (loc.manifest) return listManifestDirectory(loc.manifest, normalizeTreeRequestPath(relPath));
  return listS3TreeDirectory(loc.profile, loc.bucket, loc.prefix, relPath, signal);
}

/** Resolve one tree entry by its relative path (null when missing). */
export async function statTreeEntry(
  loc: TreeLocation,
  relPath: string,
  signal?: AbortSignal
): Promise<TreeEntry | null> {
  const rel = normalizeTreeRequestPath(relPath);
  if (loc.kind === 'local') {
    if (rel) {
      const parts = rel.split('/');
      let current = loc.root;
      try {
        for (let i = 0; i < parts.length - 1; i += 1) {
          current = path.join(current, parts[i]!);
          const st = await fs.lstat(current);
          if (st.isSymbolicLink()) {
            throw restoreRequestError(
              `Refusing to follow symlink ${JSON.stringify(parts.slice(0, i + 1).join('/'))} inside the backup tree`,
              'not-restorable'
            );
          }
        }
      } catch (error) {
        if (isMissingError(error)) return null;
        throw error;
      }
    }
    const full = rel ? path.join(loc.root, ...rel.split('/')) : loc.root;
    const st = await fs.lstat(full).catch((error) => {
      if (isMissingError(error)) return null;
      throw error;
    });
    if (!st) return null;
    const name = rel ? rel.split('/').pop()! : path.basename(loc.root);
    if (st.isSymbolicLink()) {
      const linkTarget = await fs.readlink(full).catch(() => undefined);
      return {
        name,
        path: rel,
        type: 'symlink',
        size: 0,
        mtime: Math.floor(st.mtimeMs / 1000),
        mode: st.mode & 0o7777,
        ...(linkTarget !== undefined ? { linkTarget } : {}),
      };
    }
    if (st.isDirectory()) {
      return {
        name,
        path: rel,
        type: 'dir',
        size: 0,
        mtime: Math.floor(st.mtimeMs / 1000),
        mode: st.mode & 0o7777,
      };
    }
    if (st.isFile()) {
      return {
        name,
        path: rel,
        type: 'file',
        size: st.size,
        mtime: Math.floor(st.mtimeMs / 1000),
        mode: st.mode & 0o7777,
      };
    }
    return null;
  }
  if (loc.kind === 'ssh') {
    if (!rel) {
      return { name: '', path: '', type: 'dir', size: 0, mtime: 0, mode: 0o755 };
    }
    const parentRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    const entries = await listSshTreeDirectory(loc.ssh, loc.root, parentRel, signal);
    return entries.find((entry) => entry.name === base) ?? null;
  }
  const base = normalizeS3Prefix(loc.prefix);
  const key = joinS3Key(base, rel);
  if (!rel) {
    return { name: '', path: '', type: 'dir', size: 0, mtime: 0, mode: 0o755 };
  }
  if (loc.manifest) return statManifestEntry(loc.manifest, rel);
  const exact = await listS3ExactKey(loc.profile, loc.bucket, key, signal);
  if (exact) {
    return {
      name: rel.split('/').pop()!,
      path: rel,
      type: 'file',
      size: exact.size,
      mtime: Math.floor(exact.lastModifiedMs / 1000),
      mode: 0o644,
    };
  }
  // Directory: either has objects under key/ or a directory marker.
  const marker = await listS3ExactKey(loc.profile, loc.bucket, `${key}/`, signal);
  const children = await listS3DirectoryPages(loc.profile, loc.bucket, `${key}/`, signal);
  if (marker || children.objects.length > 0 || children.prefixes.length > 0) {
    return {
      name: rel.split('/').pop()!,
      path: rel,
      type: 'dir',
      size: 0,
      mtime: 0,
      mode: 0o755,
    };
  }
  return null;
}

const MAX_SSH_VALIDATE_BATCH_BYTES = 48 * 1024;

function sshValidateFailure(
  result: { code: number | null; signal?: NodeJS.Signals | null; stdout?: string; stderr?: string }
): Error | null {
  const fields = (result.stdout || '').split('\0');
  const symlinkAt = fields.indexOf('LB_SYMLINK');
  if (symlinkAt >= 0 || result.code === 4) {
    const bad = symlinkAt >= 0 ? fields[symlinkAt + 1] || '' : '';
    return restoreRequestError(
      `Refusing to follow symlink${bad ? ` ${JSON.stringify(bad)}` : ''} inside the backup tree`,
      'not-restorable'
    );
  }
  const missingAt = fields.indexOf('LB_MISSING');
  if (missingAt >= 0 || result.code === 5) {
    const bad = missingAt >= 0 ? fields[missingAt + 1] || '' : '';
    return restoreRequestError(
      `Path not found in backup: ${bad}`,
      'invalid-request'
    );
  }
  if (result.code === 0 && fields[0] === 'LB_OK') return null;
  if (result.signal) {
    return new Error(`Remote path validation failed: terminated by signal ${result.signal}`);
  }
  return new Error(
    `Failed to validate the selected paths on the backup server: ${
      (result.stderr || result.stdout || '').trim() || `exit ${result.code}`
    }`
  );
}

async function validateSshTreeSelection(
  loc: SshTreeLocation,
  selection: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  let batch: string[] = [];
  let batchBytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    signal?.throwIfAborted();
    const result = await loc.ssh.execCommand(
      buildSshValidateSelectionCommand(loc.root, batch),
      signal ? { signal } : undefined
    );
    const failure = sshValidateFailure(result);
    if (failure) throw failure;
    batch = [];
    batchBytes = 0;
  };
  for (const selected of selection) {
    const cost = Buffer.byteLength(shellSingleQuote(selected), 'utf8') + 1;
    const single = buildSshValidateSelectionCommand(loc.root, [selected]);
    if (Buffer.byteLength(single, 'utf8') > MAX_SSH_VALIDATE_BATCH_BYTES) {
      throw restoreRequestError(
        'Selection path is too long to validate over SSH',
        'invalid-request'
      );
    }
    if (batchBytes + cost > MAX_SSH_VALIDATE_BATCH_BYTES) await flush();
    batch.push(selected);
    batchBytes += cost;
  }
  await flush();
}

/** Validate every selected path exists; rejects paths through symlinks. */
export async function validateTreeSelection(
  loc: TreeLocation,
  selection: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  if (loc.kind === 'ssh') {
    await validateSshTreeSelection(loc, selection, signal);
    return;
  }
  for (const selected of selection) {
    signal?.throwIfAborted();
    if (selected === '') {
      if (loc.kind === 'local') {
        const st = await fs.lstat(loc.root).catch(() => null);
        if (st?.isSymbolicLink()) {
          throw restoreRequestError(
            `Refusing to follow symlink ${JSON.stringify(loc.root)} inside the backup tree`,
            'not-restorable'
          );
        }
        if (!st?.isDirectory()) {
          throw restoreRequestError('Backup tree root is missing', 'artifact-missing');
        }
      }
      continue;
    }
    if (loc.kind === 'local') {
      try {
        await assertLocalNoSymlinkPath(loc.root, selected);
      } catch (error) {
        if (isMissingError(error)) {
          throw restoreRequestError(
            `Path not found in backup: ${selected}`,
            'invalid-request'
          );
        }
        throw error;
      }
      const full = path.join(loc.root, ...selected.split('/'));
      const st = await fs.lstat(full).catch((error) => {
        if (isMissingError(error)) return null;
        throw error;
      });
      if (!st) {
        throw restoreRequestError(
          `Path not found in backup: ${selected}`,
          'invalid-request'
        );
      }
    } else {
      const entry = await statTreeEntry(loc, selected, signal);
      if (!entry) {
        throw restoreRequestError(
          `Path not found in backup: ${selected}`,
          'invalid-request'
        );
      }
    }
  }
}

export type TreeWalkItem = {
  entry: TreeEntry;
  /** For files/symlinks: open the raw content stream. */
  openFile?: () => Promise<Readable>;
};

/** Walk selected tree paths recursively (never following symlinks). */
export async function* walkTreeSelection(
  loc: TreeLocation,
  selection: readonly string[],
  signal?: AbortSignal
): AsyncGenerator<TreeWalkItem, void, void> {
  const visited = new Set<string>();
  const visit = async function* (relPath: string): AsyncGenerator<TreeWalkItem, void, void> {
    if (visited.has(relPath)) return;
    visited.add(relPath);
    const entry = await statTreeEntry(loc, relPath, signal);
    if (!entry) {
      throw restoreRequestError(`Path not found in backup: ${relPath}`, 'invalid-request');
    }
    if (entry.type === 'dir') {
      yield { entry };
      const children = await listTreeDirectory(loc, relPath, signal);
      for (const child of children) {
        yield* visit(child.path);
      }
      return;
    }
    if (entry.type === 'file') {
      yield {
        entry,
        openFile: () => openTreeFileStream(loc, relPath, signal),
      };
      return;
    }
    // Symlink: include as a link (never followed).
    yield { entry };
  };
  for (const selected of selection) {
    if (selected === '') {
      const rootEntry: TreeEntry = {
        name: '',
        path: '',
        type: 'dir',
        size: 0,
        mtime: 0,
        mode: 0o755,
      };
      yield { entry: rootEntry };
      const children = await listTreeDirectory(loc, '', signal);
      for (const child of children) {
        yield* visit(child.path);
      }
      continue;
    }
    yield* visit(selected);
  }
}

/** Open one regular file's bytes (symlinks and directories refused). */
export async function openTreeFileStream(
  loc: TreeLocation,
  relPath: string,
  signal?: AbortSignal
): Promise<Readable> {
  const rel = normalizeTreeRequestPath(relPath);
  if (!rel) {
    throw restoreRequestError('Cannot download the backup root as a file', 'invalid-request');
  }
  const entry = await statTreeEntry(loc, rel, signal);
  if (!entry) {
    throw restoreRequestError(`Path not found in backup: ${rel}`, 'invalid-request');
  }
  if (entry.type === 'symlink') {
    throw restoreRequestError(
      `Refusing to follow symlink ${rel} while downloading`,
      'not-restorable'
    );
  }
  if (entry.type !== 'file') {
    throw restoreRequestError(`${rel} is a directory`, 'invalid-request');
  }
  if (loc.kind === 'local') {
    const full = path.join(loc.root, ...rel.split('/'));
    return createReadStream(full);
  }
  if (loc.kind === 'ssh') {
    const remotePath = joinRemoteTreePath(loc.root, rel);
    const handle = await streamRemoteCommandOutput({
      ...loc.target,
      remoteCommand: `cat -- ${remotePathShellWord(remotePath)}`,
      signal,
      label: 'SSH file download',
    });
    return remoteOutputToReadable(handle, `Download of ${rel}`);
  }
  const key = joinS3Key(normalizeS3Prefix(loc.prefix), rel);
  const result = await withS3Client(loc.profile, (client) =>
    client.send(
      new GetObjectCommand({ Bucket: loc.bucket, Key: key }),
      signal ? { abortSignal: signal } : undefined
    )
  );
  if (!result.Body) {
    throw restoreRequestError(`Object not found: s3://${loc.bucket}/${key}`, 'artifact-missing');
  }
  return Readable.from(result.Body as AsyncIterable<Uint8Array>);
}

/** Open the raw bytes of a symlink target? Not needed: symlinks are metadata only. */
/**
 * Expand a selection containing the root (`''`) to its top-level children so
 * rsync never receives the root itself (its metadata must stay untouched).
 */
export async function expandRootTreeSelection(
  loc: TreeLocation,
  selection: readonly string[],
  signal?: AbortSignal
): Promise<string[]> {
  if (!selection.includes('')) return [...selection];
  const children = await listTreeDirectory(loc, '', signal);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const child of children) {
    if (!child.path || seen.has(child.path)) continue;
    seen.add(child.path);
    out.push(child.path);
  }
  return out;
}

export function symlinkTargetOf(entry: TreeEntry): Buffer {
  return Buffer.from(entry.linkTarget ?? '', 'utf8');
}

// ---------------------------------------------------------------------------
// Streaming tar.gz from tree selection
// ---------------------------------------------------------------------------

export async function writeTarPackEntry(
  packer: ReturnType<typeof pack>,
  header: {
    name: string;
    type: 'file' | 'directory' | 'symlink';
    size: number;
    mode: number;
    mtime: number;
    linkname?: string;
  },
  data?: Readable
): Promise<void> {
  const sink = packer.entry({
    name: header.name,
    type: header.type,
    size: header.size,
    mode: header.mode,
    mtime: new Date(header.mtime * 1000),
    ...(header.linkname !== undefined ? { linkname: header.linkname } : {}),
  });
  if (!data || header.size === 0) {
    await new Promise<void>((resolve, reject) => {
      sink.once('error', reject);
      sink.once('finish', resolve);
      sink.end(Buffer.alloc(0));
    });
    return;
  }
  await pipeline(data, sink);
}

export const MAX_SSH_TREE_DOWNLOAD_COMMAND_BYTES = 64 * 1024;

/** Single remote tar stream of the selected paths; argv is bounded explicitly. */
export function buildSshTreeDownloadCommand(
  root: string,
  selection: readonly string[]
): string {
  const paths = selection.includes('') ? ['.'] : [...selection];
  if (paths.length === 0) {
    throw restoreRequestError('Select at least one path to download', 'invalid-request');
  }
  const args = paths.map((item) => shellSingleQuote(item)).join(' ');
  const literal = args.includes('\\') ? [`${TAR_LITERAL_NAMES} `, ' $u'] : ['', ''];
  const command = `${literal[0]}tar${literal[1]} -czf - -C ${remotePathShellWord(root)} -- ${args}`;
  if (Buffer.byteLength(command, 'utf8') > MAX_SSH_TREE_DOWNLOAD_COMMAND_BYTES) {
    throw restoreRequestError(
      'Selection is too large to download over SSH in one request; download a folder or select fewer paths',
      'invalid-request'
    );
  }
  return command;
}

/**
 * Stream a tar.gz of the selected tree entries. The selection is validated
 * before the stream starts; symlinks escaping the backup root are skipped for
 * local/S3 trees and archived as links (never followed) by the remote tar.
 */
export async function createTreeTarGzStream(
  loc: TreeLocation,
  selection: readonly string[],
  signal?: AbortSignal
): Promise<Readable> {
  await validateTreeSelection(loc, selection, signal);
  if (loc.kind === 'ssh') {
    const handle = await streamRemoteCommandOutput({
      ...loc.target,
      remoteCommand: buildSshTreeDownloadCommand(loc.root, selection),
      signal,
      label: 'SSH tree download',
    });
    return remoteOutputToReadable(handle, 'Download of selected paths');
  }
  const packer = pack();
  const gzip = createGzip();
  packer.pipe(gzip);
  void (async () => {
    try {
      for await (const item of walkTreeSelection(loc, selection, signal)) {
        signal?.throwIfAborted();
        const entry = item.entry;
        if (entry.path === '' && entry.type === 'dir') continue;
        if (entry.type === 'dir') {
          await writeTarPackEntry(packer, {
            name: entry.path,
            type: 'directory',
            size: 0,
            mode: entry.mode,
            mtime: entry.mtime,
          });
        } else if (entry.type === 'symlink') {
          const target = entry.linkTarget ?? '';
          // Only include symlinks whose target stays inside the backup tree.
          if (!target || target.startsWith('/')) continue;
          const normalized = path.posix.normalize(
            path.posix.join(path.posix.dirname(entry.path), target)
          );
          if (normalized === '..' || normalized.startsWith('../')) continue;
          await writeTarPackEntry(packer, {
            name: entry.path,
            type: 'symlink',
            size: 0,
            mode: entry.mode,
            mtime: entry.mtime,
            linkname: target,
          });
        } else if (entry.type === 'file' && item.openFile) {
          const stream = await item.openFile();
          try {
            await writeTarPackEntry(
              packer,
              {
                name: entry.path,
                type: 'file',
                size: entry.size,
                mode: entry.mode,
                mtime: entry.mtime,
              },
              stream
            );
          } catch (error) {
            stream.destroy();
            throw error;
          }
        }
      }
      packer.finalize();
    } catch (error) {
      packer.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  })();
  return gzip;
}

// ---------------------------------------------------------------------------
// Bounded tree search
// ---------------------------------------------------------------------------

export const TREE_SEARCH_MAX_DIRS = 200;
export const TREE_SEARCH_MAX_ENTRIES = 20_000;
export const TREE_SEARCH_MAX_MS = 5_000;
export const TREE_SEARCH_MAX_RESULTS = 200;

export async function searchTree(
  loc: TreeLocation,
  startPath: string,
  query: string,
  limit: number,
  signal?: AbortSignal
): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
  const needle = query.trim().toLowerCase();
  const start = normalizeTreeRequestPath(startPath);
  const results: TreeEntry[] = [];
  const deadline = Date.now() + TREE_SEARCH_MAX_MS;
  let visitedDirs = 0;
  let visitedEntries = 0;
  let truncated = false;
  const queue: string[] = [start];
  while (queue.length > 0) {
    if (signal?.aborted) signal.throwIfAborted();
    if (Date.now() > deadline || visitedDirs >= TREE_SEARCH_MAX_DIRS || visitedEntries >= TREE_SEARCH_MAX_ENTRIES) {
      truncated = true;
      break;
    }
    const dir = queue.shift()!;
    visitedDirs += 1;
    let entries: TreeEntry[];
    try {
      entries = await listTreeDirectory(loc, dir, signal);
    } catch (error) {
      if (dir === start) throw error;
      continue;
    }
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > TREE_SEARCH_MAX_ENTRIES) {
        truncated = true;
        break;
      }
      if (!needle || entry.path.toLowerCase().includes(needle) || entry.name.toLowerCase().includes(needle)) {
        results.push(entry);
        if (results.length >= limit) {
          truncated = true;
          return { entries: results, truncated };
        }
      }
      if (entry.type === 'dir') queue.push(entry.path);
    }
  }
  return { entries: results, truncated };
}

// ---------------------------------------------------------------------------
// Tree copy helpers for selective restore
// ---------------------------------------------------------------------------

/**
 * Copy selected files with rsync using a NUL-separated `--files-from` list
 * (handles spaces/newlines/odd names without argv limits; preserves relative
 * paths; never touches the destination root or implied parent directories;
 * never deletes anything at the destination).
 */
export async function runRsyncSelected(options: {
  sourcePath: string;
  destinationPath: string;
  paths: readonly string[];
  rsh?: string;
  preserveMetadata?: boolean;
  /** Extra rsync flags (e.g. `S3_TREE_RESTORE_RSYNC_FLAGS`). */
  extraFlags?: readonly string[];
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string }> {
  const dir = await fs.mkdtemp(path.join((await import('os')).tmpdir(), 'lazybackup-rsync-list-'));
  const listPath = path.join(dir, 'files.list');
  try {
    // `./` prefix keeps entries that start with `#` or `-` literal (rsync
    // --files-from still treats those as comment/option lines otherwise).
    const payload = Buffer.concat(
      options.paths.flatMap((item) => [
        Buffer.from(`./${item}`, 'utf8'),
        Buffer.from([0]),
      ])
    );
    await fs.writeFile(listPath, payload, { mode: 0o600 });
    const source = options.sourcePath.endsWith('/')
      ? options.sourcePath
      : `${options.sourcePath}/`;
    const localDest = path.isAbsolute(options.destinationPath);
    const dirSnap = localDest
      ? await captureLocalExistingDirMetadata(
          options.destinationPath,
          implicitParentSelectionPaths(options.paths)
        )
      : [];
    try {
      return await runRsync(
        buildRsyncArgv({
          sourcePath: source,
          destinationPath: options.destinationPath,
          additionalOptions: [
            `--files-from=${listPath}`,
            '--from0',
            '--relative',
            '--recursive',
            '--no-implied-dirs',
            ...(options.extraFlags ?? []),
          ],
          preserveMetadata: options.preserveMetadata,
          checksum: true,
          ...(options.rsh ? { rsh: options.rsh } : {}),
        }),
        { signal: options.signal }
      );
    } finally {
      if (dirSnap.length > 0) await restoreLocalExistingDirMetadata(dirSnap);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * S3 objects carry no mode or owner, so a restore must not apply the staged
 * ones: files already at the target keep theirs, new files get 0644/0755
 * limited by the umask.
 */
export const S3_TREE_RESTORE_RSYNC_FLAGS = ['--no-perms', '--no-owner', '--no-group'] as const;

export const S3_TREE_RESTORE_NOTE =
  'Note: S3 trees hold no permissions, owners, symlinks or empty folders. Existing files kept their permissions; new ones got the defaults.';

/** Download selected objects of an S3 tree into a local directory (validates first). */
export async function downloadS3TreeSelection(options: {
  source: S3TreeLocation;
  selection: readonly string[];
  destDir: string;
  signal?: AbortSignal;
}): Promise<{ files: number; bytes: number }> {
  const { source, selection, signal } = options;
  const keys = await resolveS3Selection(source, selection, signal);
  await fs.mkdir(options.destDir, { recursive: true });
  const chmodDirs = new Set<string>();
  const ensureDir = async (dir: string): Promise<void> => {
    await fs.mkdir(dir, { recursive: true, mode: S3_SOURCE_DIR_MODE });
    const rel = path.relative(options.destDir, dir);
    if (rel && !rel.startsWith('..')) {
      let current = options.destDir;
      for (const part of rel.split(path.sep)) {
        current = path.join(current, part);
        if (chmodDirs.has(current)) continue;
        chmodDirs.add(current);
        await fs.chmod(current, S3_SOURCE_DIR_MODE).catch(() => {});
      }
    }
  };
  let bytes = 0;
  for (const item of keys) {
    signal?.throwIfAborted();
    const target = confineS3KeyPath(options.destDir, item.rel);
    await ensureDir(path.dirname(target));
    const result = await withS3Client(source.profile, (client) =>
      client.send(
        new GetObjectCommand({ Bucket: source.bucket, Key: item.key }),
        signal ? { abortSignal: signal } : undefined
      )
    );
    if (!result.Body) {
      throw restoreRequestError(
        `Object not found: s3://${source.bucket}/${item.key}`,
        'artifact-missing'
      );
    }
    await pipeline(
      Readable.from(result.Body as AsyncIterable<Uint8Array>),
      createWriteStream(target, { mode: S3_SOURCE_FILE_MODE }),
      ...(signal ? [{ signal }] : [])
    );
    await fs.chmod(target, S3_SOURCE_FILE_MODE).catch(() => {});
    bytes += item.size;
  }
  return { files: keys.length, bytes };
}

/** Copy selected S3-tree objects to another S3 prefix (overwrites only selected keys). */
export async function copyS3TreeSelection(options: {
  source: S3TreeLocation;
  targetProfile: S3ProfileConfig;
  targetBucket: string;
  targetPrefix: string;
  selection: readonly string[];
  signal?: AbortSignal;
}): Promise<{ files: number; bytes: number }> {
  const { source, selection, signal } = options;
  const keys = await resolveS3Selection(source, selection, signal);
  let bytes = 0;
  for (const item of keys) {
    signal?.throwIfAborted();
    const result = await withS3Client(source.profile, (client) =>
      client.send(
        new GetObjectCommand({ Bucket: source.bucket, Key: item.key }),
        signal ? { abortSignal: signal } : undefined
      )
    );
    if (!result.Body) {
      throw restoreRequestError(`Object not found: s3://${source.bucket}/${item.key}`, 'artifact-missing');
    }
    const targetBase = normalizeS3Prefix(options.targetPrefix);
    const targetKey = targetBase ? `${targetBase}/${item.rel}` : item.rel;
    const tempDir = await fs.mkdtemp(path.join((await import('os')).tmpdir(), 'lazybackup-s3-copy-'));
    const tempFile = path.join(tempDir, 'object');
    try {
      await pipeline(
        Readable.from(result.Body as AsyncIterable<Uint8Array>),
        (await import('fs')).createWriteStream(tempFile, { mode: 0o600 }),
        ...(signal ? [{ signal }] : [])
      );
      const uploaded = await uploadFile(options.targetProfile, tempFile, targetKey, {
        signal,
        verifyLanded: false,
      });
      bytes += uploaded.size;
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  return { files: keys.length, bytes };
}
