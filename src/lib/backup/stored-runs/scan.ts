import * as age from 'age-encryption';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import path from 'path';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import {
  backupHistory,
  type backupConfigs,
  type s3Profiles,
  type servers,
} from '@/lib/db/schema';
import { requireDecryptIdentities } from '@/lib/crypto/keys';
import { sha256Buffer } from '@/lib/peer/digest';
import {
  formatS3ArtifactPath,
  listObjectsUnderPrefixWithClient,
  parseS3ArtifactPath,
  withS3Client,
  type S3ObjectInfo,
  type S3ProfileConfig,
  type S3SendClient,
} from '@/lib/s3';
import { normalizeS3ProfileFields } from '@/lib/s3/normalize';
import {
  decodeS3TreeManifest,
  S3_TREE_MANIFEST_NAME,
  type S3TreeManifest,
} from '@/lib/s3/tree-manifest';
import { connectToServer, type SshSession } from '@/lib/ssh';
import {
  REMOTE_STANDARD_PATH,
} from '@/lib/ssh/remote-path';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';
import {
  MAX_MANIFEST_BYTES,
  parseChunkManifest,
  parseSealedChunkMetadata,
  readBoundedS3Body,
  manifestStoreResolvesToStore,
  isChunkManifestName,
  type ChunkManifest,
} from '@/lib/dedup';
import { buildRemoteSha256Command, parseSha256SumOutput } from '../verify-artifact';
import { isBackupArtifactFileName } from '../file-retention';
import { expandLocalPath } from '../local-paths';
import { normalizeS3Prefix } from '../destination';
import { parseRestoreSnapshot } from '../restore-snapshot';
import { parseVersionDirName } from '../version-names';
import {
  entryNameUnderDestination,
  loadVersionFolderStates,
  snapshotMatchesDestination,
} from '../version-folders';
import {
  collapsePathForCompare,
  normalizeRemotePath,
  resolveLocalBackupPath,
} from '../destination';
import { versionNameDate } from './time';
import type { StoredRunKind, StoredRunsScan } from './types';

type BackupConfigRow = typeof backupConfigs.$inferSelect;
type ServerRow = typeof servers.$inferSelect;
type S3ProfileRow = typeof s3Profiles.$inferSelect;

export type StoredRunsConfig = BackupConfigRow & {
  destinationServer?: ServerRow | null;
  destinationS3Profile?: S3ProfileRow | null;
};

export type StoredRunArchiveSource =
  | { kind: 'local'; path: string }
  | { kind: 'server'; path: string }
  | { kind: 's3'; bucket: string; key: string };

export type StoredRunCandidate = {
  id: string;
  kind: StoredRunKind;
  name: string;
  versionName: string | null;
  artifactPath: string;
  versionPath: string | null;
  time: Date;
  fromVersionName: boolean;
  complete: boolean;
  encrypted: boolean;
  dedup: boolean;
  fileCount: number | null;
  totalSize: number | null;
  artifactSize: number | null;
  artifactSha256: string | null;
  sourceHasFiles: boolean;
  archiveSource?: StoredRunArchiveSource;
};

export type StoredRunsScanDeps = {
  connectToServer?: typeof connectToServer;
  /** Test seam: use this client instead of opening one from the profile. */
  s3Client?: S3SendClient;
  signal?: AbortSignal;
};

export type StoredRunScanInternal = {
  candidates: StoredRunCandidate[];
  warnings: string[];
};

const PARTIAL_SUFFIX = '.partial';

function isPartialArtifactName(name: string): boolean {
  return name.startsWith('.') && name.endsWith(PARTIAL_SUFFIX);
}

const PATH_ARCHIVE_AGE_RE = /\.(?:tar\.gz|tgz)\.age$/i;

/**
 * Whether a file name can be a backup artifact for a destination scanned as a
 * tree (plain path backups). Those runs only produce an archive when age
 * encryption is on (`<name>.tar.gz.age`) or a dedup manifest; a plain tree
 * file may itself be named `*.tar.gz`, `*.sql.gz` and must stay tree content.
 */
function isRecognizedArtifactFile(treeCapable: boolean, name: string): boolean {
  if (!isBackupArtifactFileName(name)) return false;
  if (!treeCapable) return true;
  return isChunkManifestName(name) || PATH_ARCHIVE_AGE_RE.test(name);
}

function isHiddenMetadataEntry(name: string): boolean {
  return (
    name === '.lazybackup-chunks' ||
    name.startsWith('.deleting-') ||
    isPartialArtifactName(name)
  );
}

function candidateId(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

function normalizeForSamePath(
  config: Pick<StoredRunsConfig, 'destinationKind' | 'destinationPath'>,
  value: string
): string | null {
  const kind = config.destinationKind || 'local';
  if (kind === 's3') {
    const parsed = parseS3ArtifactPath(value);
    if (!parsed) return null;
    return `s3://${parsed.bucket}/${normalizeS3Prefix(parsed.key)}`;
  }
  if (kind === 'server') {
    return collapsePathForCompare(normalizeRemotePath(value));
  }
  return collapsePathForCompare(resolveLocalBackupPath(value));
}

async function loadUsedNames(config: StoredRunsConfig): Promise<{
  usedNames: Set<string>;
  usedPaths: Set<string>;
}> {
  const rows = await db.query.backupHistory.findMany({
    where: eq(backupHistory.configId, config.id),
    columns: { artifactPath: true, versionPath: true, configSnapshot: true },
  });
  const usedNames = new Set<string>();
  const usedPaths = new Set<string>();
  for (const row of rows) {
    const snapshot = parseRestoreSnapshot(row.configSnapshot);
    if (!snapshotMatchesDestination(snapshot, config)) continue;
    for (const value of [row.versionPath, row.artifactPath]) {
      if (!value) continue;
      const normalized = normalizeForSamePath(config, value);
      if (normalized) usedPaths.add(normalized);
      if (config.destinationPath) {
        const name = entryNameUnderDestination(value, {
          destinationKind: config.destinationKind,
          destinationServerId: config.destinationServerId,
          destinationS3ProfileId: config.destinationS3ProfileId,
          destinationPeerId: config.destinationPeerId,
          destinationPath: config.destinationPath,
          destinationServer: config.destinationServer ?? null,
          destinationS3Profile: config.destinationS3Profile ?? null,
        });
        if (name) usedNames.add(name);
      }
    }
  }
  return { usedNames, usedPaths };
}

function hasUsedRootPath(
  config: StoredRunsConfig,
  usedPaths: Set<string>,
  basePath: string
): boolean {
  const normalized = normalizeForSamePath(config, basePath);
  return normalized !== null && usedPaths.has(normalized);
}

/** Decode a version/folder time, falling back to the stored mtime. */
function resolveCandidateTime(
  versionName: string | null,
  timeZone: string,
  mtimeMs: number
): { time: Date; fromVersionName: boolean } {
  if (versionName) {
    const fromName = versionNameDate(versionName, timeZone);
    if (fromName) return { time: fromName, fromVersionName: true };
  }
  const mtime = Number.isFinite(mtimeMs) && mtimeMs > 0 ? new Date(mtimeMs) : new Date();
  return { time: mtime, fromVersionName: false };
}

function parseManifestAt(bytes: Buffer, relPath: string): ChunkManifest {
  if (bytes.byteLength > MAX_MANIFEST_BYTES) {
    throw new Error(`Chunk manifest exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`);
  }
  const manifest = parseChunkManifest(bytes);
  if (!manifestStoreResolvesToStore(relPath, manifest.store)) {
    throw new Error(
      `Chunk manifest store ${JSON.stringify(manifest.store)} does not match its location`
    );
  }
  return manifest;
}

async function manifestTotalSize(manifest: ChunkManifest): Promise<number | null> {
  if (manifest.encryption !== 'age') return manifest.rawSize ?? null;
  if (!manifest.sealed) return null;
  try {
    const identities = await requireDecryptIdentities();
    const decrypter = new age.Decrypter();
    for (const identity of identities) decrypter.addIdentity(identity);
    const plain = await decrypter.decrypt(Buffer.from(manifest.sealed, 'base64'));
    const sealed = parseSealedChunkMetadata(Buffer.from(plain as Uint8Array));
    return sealed.rawSize;
  } catch {
    return null;
  }
}

async function buildManifestFields(
  bytes: Buffer,
  relPath: string
): Promise<Pick<
  StoredRunCandidate,
  | 'kind'
  | 'dedup'
  | 'encrypted'
  | 'artifactSize'
  | 'artifactSha256'
  | 'totalSize'
  | 'fileCount'
  | 'sourceHasFiles'
>> {
  const manifest = parseManifestAt(bytes, relPath);
  return {
    kind: 'dedup',
    dedup: true,
    encrypted: manifest.encryption === 'age',
    artifactSize: bytes.byteLength,
    artifactSha256: sha256Buffer(bytes),
    totalSize: await manifestTotalSize(manifest),
    fileCount: 1,
    sourceHasFiles: true,
  };
}

type TreeStats = {
  files: number;
  dirs: number;
  links: number;
  linkBytes: number;
  bytes: number;
};

async function localTreeStats(root: string): Promise<TreeStats> {
  const stats: TreeStats = { files: 0, dirs: 0, links: 0, linkBytes: 0, bytes: 0 };
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (dir === root && isHiddenMetadataEntry(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const st = await fs.lstat(full);
      if (st.isSymbolicLink()) {
        stats.links += 1;
        const target = await fs.readlink(full).catch(() => '');
        stats.linkBytes += Buffer.byteLength(target);
      } else if (st.isDirectory()) {
        stats.dirs += 1;
        stack.push(full);
      } else if (st.isFile()) {
        stats.files += 1;
        stats.bytes += st.size;
      }
    }
  }
  return stats;
}

function parseRemoteTreeStats(stdout: string): TreeStats | null {
  const match = stdout.match(
    /LB_TREE files=(\d+) dirs=(\d+) links=(\d+) linkbytes=(\d+) bytes=(\d+)/
  );
  if (!match) return null;
  return {
    files: Number(match[1]),
    dirs: Number(match[2]),
    links: Number(match[3]),
    linkBytes: Number(match[4]),
    bytes: Number(match[5]),
  };
}

function buildRemoteTreeStatsScript(): string {
  return [
    'root="$1"',
    `[ -d "$root" ] || { echo LB_NOT_DIR; exit 3; }`,
    `files=$(find "$root" -type f | wc -l | tr -d ' ')`,
    `dirs=$(find "$root" -mindepth 1 -type d | wc -l | tr -d ' ')`,
    `links=$(find "$root" -type l | wc -l | tr -d ' ')`,
    `linkbytes=$(find "$root" -type l -exec sh -c 'for l do printf "%s" "$(readlink "$l")"; done' sh {} + 2>/dev/null | wc -c | tr -d ' ')`,
    `bytes=$(LC_ALL=C find "$root" -type f -exec wc -c {} + 2>/dev/null | awk '!(NF == 2 && $2 == "total") {s+=$1} END{printf "%.0f", s+0}')`,
    `printf 'LB_TREE files=%s dirs=%s links=%s linkbytes=%s bytes=%s\\n' "$files" "$dirs" "$links" "$linkbytes" "$bytes"`,
  ].join('\n');
}

async function remoteTreeStats(ssh: SshSession, root: string): Promise<TreeStats> {
  const result = await ssh.execCommand(
    `${REMOTE_STANDARD_PATH} sh -c ${shellSingleQuote(buildRemoteTreeStatsScript())} sh ${remotePathShellWord(root)}`
  );
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    if (result.stdout.includes('LB_NOT_DIR')) {
      throw new Error(`Not a folder on the destination server: ${root}`);
    }
    throw new Error(`Could not read the stored tree ${root}: ${detail || `exit ${result.code ?? 'unknown'}`}`);
  }
  const parsed = parseRemoteTreeStats(result.stdout || '');
  if (!parsed) {
    throw new Error(`Could not read the stored tree ${root}: unexpected listing output`);
  }
  return parsed;
}

type RemoteTopLevelEntry = {
  name: string;
  kind: 'dir' | 'file' | 'other';
  size: number;
  mtimeMs: number;
};

function buildRemoteTopLevelScript(): string {
  return [
    'cd "$1" 2>/dev/null || exit 0',
    `find . -mindepth 1 -maxdepth 1 -exec sh -c '`,
    `for p do`,
    `  case "$p" in .) continue;; esac`,
    `  if [ -L "$p" ]; then printf "O\\t%s\\000" "$p"`,
    `  elif [ -d "$p" ]; then printf "D\\t%s\\000" "$p"`,
    `  elif [ -f "$p" ]; then`,
    `    info=$(stat -c "%s %Y" -- "$p" 2>/dev/null) || { printf "O\\t%s\\000" "$p"; continue; }`,
    `    printf "F %s %s %s\\000" "\${info%% *}" "\${info#* }" "$p"`,
    `  else printf "O\\t%s\\000" "$p"; fi`,
    `done' sh {} +`,
  ].join('\n');
}

async function remoteListTopLevel(
  ssh: SshSession,
  dirPath: string
): Promise<RemoteTopLevelEntry[]> {
  const result = await ssh.execCommand(
    `${REMOTE_STANDARD_PATH} sh -c ${shellSingleQuote(buildRemoteTopLevelScript())} sh ${remotePathShellWord(dirPath)}`
  );
  if (result.code !== 0) {
    throw new Error(
      `Could not list ${dirPath} on the destination server: ${(result.stderr || result.stdout || '').trim() || `exit ${result.code ?? 'unknown'}`}`
    );
  }
  const entries: RemoteTopLevelEntry[] = [];
  // Records are NUL-terminated so names with newlines cannot forge entries.
  for (const line of (result.stdout || '').split('\0')) {
    if (!line) continue;
    if (line.startsWith('D\t') || line.startsWith('O\t')) {
      entries.push({
        name: stripDotSlash(line.slice(2)),
        kind: line[0] === 'D' ? 'dir' : 'other',
        size: 0,
        mtimeMs: 0,
      });
      continue;
    }
    if (line.startsWith('F ')) {
      const first = line.indexOf(' ', 2);
      const second = first >= 0 ? line.indexOf(' ', first + 1) : -1;
      if (first < 0 || second < 0) continue;
      const size = Number(line.slice(2, first));
      const mtime = Number(line.slice(first + 1, second));
      entries.push({
        name: stripDotSlash(line.slice(second + 1)),
        kind: 'file',
        size: Number.isFinite(size) ? size : 0,
        mtimeMs: Number.isFinite(mtime) ? mtime * 1000 : 0,
      });
    }
  }
  return entries;
}

function stripDotSlash(name: string): string {
  return name.startsWith('./') ? name.slice(2) : name;
}

async function remoteStatEntry(
  ssh: SshSession,
  targetPath: string
): Promise<{ size: number; mtimeMs: number } | null> {
  const result = await ssh.execCommand(
    `${REMOTE_STANDARD_PATH} stat -c '%s %Y' -- ${remotePathShellWord(targetPath)}`
  );
  if (result.code !== 0) return null;
  const [sizeRaw, mtimeRaw] = (result.stdout || '').trim().split(/\s+/);
  const size = Number(sizeRaw);
  const mtime = Number(mtimeRaw);
  if (!Number.isFinite(size) || !Number.isFinite(mtime)) return null;
  return { size, mtimeMs: mtime * 1000 };
}

async function remoteReadFileBytes(
  ssh: SshSession,
  filePath: string,
  maxBytes: number
): Promise<Buffer> {
  const result = await ssh.execCommand(
    `${REMOTE_STANDARD_PATH} sh -c ${shellSingleQuote('base64 < "$1"')} sh ${remotePathShellWord(filePath)}`
  );
  if (result.code !== 0) {
    throw new Error(
      `Could not read ${filePath} on the destination server: ${(result.stderr || result.stdout || '').trim() || `exit ${result.code ?? 'unknown'}`}`
    );
  }
  const clean = (result.stdout || '').replace(/\s+/g, '');
  if (clean.length > Math.ceil((maxBytes * 4) / 3) + 8) {
    throw new Error(`File ${filePath} exceeds maximum size of ${maxBytes} bytes`);
  }
  return Buffer.from(clean, 'base64');
}

function joinPath(base: string, name: string): string {
  const trimmed = base.replace(/\/+$/, '') || '/';
  return trimmed === '/' ? `/${name}` : `${trimmed}/${name}`;
}

type CandidateSeed = Omit<StoredRunCandidate, 'id'> & { idKey: string };

function withId(seed: CandidateSeed): StoredRunCandidate {
  const { idKey, ...rest } = seed;
  return { id: candidateId(idKey), ...rest };
}

function treeCandidate(seed: {
  idKey: string;
  name: string;
  versionName: string | null;
  artifactPath: string;
  versionPath: string | null;
  time: Date;
  fromVersionName: boolean;
  complete: boolean;
  stats: TreeStats;
  sourceIsFile?: boolean;
}): StoredRunCandidate {
  const { stats } = seed;
  const hasFiles = stats.files > 0 || stats.links > 0;
  return withId({
    idKey: seed.idKey,
    kind: 'tree',
    name: seed.name,
    versionName: seed.versionName,
    artifactPath: seed.artifactPath,
    versionPath: seed.versionPath,
    time: seed.time,
    fromVersionName: seed.fromVersionName,
    complete: seed.complete,
    encrypted: false,
    dedup: false,
    fileCount: stats.files + stats.dirs + stats.links + 1,
    totalSize: stats.bytes + stats.linkBytes,
    artifactSize: null,
    artifactSha256: null,
    sourceHasFiles: hasFiles,
  });
}

function archiveCandidate(seed: {
  idKey: string;
  name: string;
  versionName: string | null;
  artifactPath: string;
  versionPath: string | null;
  time: Date;
  fromVersionName: boolean;
  encrypted: boolean;
  size: number;
  archiveSource: StoredRunArchiveSource;
}): StoredRunCandidate {
  return withId({
    idKey: seed.idKey,
    kind: 'archive',
    name: seed.name,
    versionName: seed.versionName,
    artifactPath: seed.artifactPath,
    versionPath: seed.versionPath,
    time: seed.time,
    fromVersionName: seed.fromVersionName,
    complete: true,
    encrypted: seed.encrypted,
    dedup: false,
    fileCount: 1,
    totalSize: seed.size,
    artifactSize: seed.size,
    artifactSha256: null,
    sourceHasFiles: true,
    archiveSource: seed.archiveSource,
  });
}

function manifestCandidate(seed: {
  idKey: string;
  name: string;
  versionName: string | null;
  artifactPath: string;
  versionPath: string | null;
  time: Date;
  fromVersionName: boolean;
  fields: Awaited<ReturnType<typeof buildManifestFields>>;
}): StoredRunCandidate {
  return withId({
    idKey: seed.idKey,
    name: seed.name,
    versionName: seed.versionName,
    artifactPath: seed.artifactPath,
    versionPath: seed.versionPath,
    time: seed.time,
    fromVersionName: seed.fromVersionName,
    complete: true,
    ...seed.fields,
  });
}

async function scanLocalDestination(options: {
  config: StoredRunsConfig;
  timeZone: string;
  usedNames: Set<string>;
  usedPaths: Set<string>;
  foreign: Set<string>;
}): Promise<StoredRunScanInternal> {
  const { config, timeZone, usedNames, usedPaths, foreign } = options;
  const base = expandLocalPath(config.destinationPath);
  const warnings: string[] = [];
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(base, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { candidates: [], warnings };
    throw error;
  }
  const treeCapable =
    (config.sourceType || 'path') === 'path' &&
    (config.destinationKind || 'local') === 'local';
  const candidates: StoredRunCandidate[] = [];
  const versionEntries = entries.filter(
    (entry) => entry.isDirectory() && parseVersionDirName(entry.name) !== null
  );
  for (const entry of versionEntries) {
    const versionName = entry.name;
    if (foreign.has(versionName) || usedNames.has(versionName)) continue;
    const folder = path.join(base, versionName);
    const folderEntries = await fs.readdir(folder, { withFileTypes: true });
    const visible = folderEntries.filter(
      (item) => !(item.isFile() && isPartialArtifactName(item.name))
    );
    if (visible.length === 0) continue;
    const only = visible.length === 1 ? visible[0]! : null;
    const stat = await fs.stat(folder).catch(() => null);
    const fallbackMtime = stat?.mtimeMs ?? Date.now();
    const { time, fromVersionName } = resolveCandidateTime(
      versionName,
      timeZone,
      fallbackMtime
    );
    if (only && only.isFile() && isRecognizedArtifactFile(treeCapable, only.name)) {
      const createdAt = await scanLocalFileArtifact({
        config,
        base,
        folder,
        name: only.name,
        versionName,
        time,
        fromVersionName,
        usedNames,
        foreign,
        warnings,
      });
      if (createdAt) candidates.push(createdAt);
      continue;
    }
    if (!treeCapable) {
      const artifactFiles = visible.filter(
        (item) => item.isFile() && isBackupArtifactFileName(item.name)
      );
      if (artifactFiles.length === 1) {
        const artifact = artifactFiles[0]!;
        const created = await scanLocalFileArtifact({
          config,
          base,
          folder,
          name: artifact.name,
          versionName,
          time,
          fromVersionName,
          usedNames,
          foreign,
          warnings,
        });
        if (created) candidates.push(created);
      }
      continue;
    }
    const stats = await localTreeStats(folder);
    candidates.push(
      treeCandidate({
        idKey: `version:${versionName}`,
        name: versionName,
        versionName,
        artifactPath: folder,
        versionPath: folder,
        time,
        fromVersionName,
        complete: false,
        stats,
      })
    );
  }

  const topArtifacts = entries.filter(
    (entry) =>
      entry.isFile() &&
      !isPartialArtifactName(entry.name) &&
      isRecognizedArtifactFile(treeCapable, entry.name) &&
      !foreign.has(entry.name) &&
      !usedNames.has(entry.name)
  );
  const otherTop = entries.filter(
    (entry) =>
      !isHiddenMetadataEntry(entry.name) &&
      !versionEntries.some((version) => version.name === entry.name) &&
      !topArtifacts.some((artifact) => artifact.name === entry.name)
  );
  const rootTreeAllowed =
    treeCapable &&
    versionEntries.length === 0 &&
    foreign.size === 0 &&
    !hasUsedRootPath(config, usedPaths, base) &&
    entries.some((entry) => !isHiddenMetadataEntry(entry.name));

  // A folder with other entries is a tree, not a set of archives, even when
  // the tree happens to contain a file named like an archive.
  if (treeCapable && otherTop.length > 0) {
    if (!rootTreeAllowed) return { candidates, warnings };
    const stat = await fs.stat(base).catch(() => null);
    const { time, fromVersionName } = resolveCandidateTime(
      null,
      timeZone,
      stat?.mtimeMs ?? Date.now()
    );
    const stats = await localTreeStats(base);
    if (stats.files + stats.dirs + stats.links > 0) {
      candidates.push(
        treeCandidate({
          idKey: 'tree:root',
          name: path.basename(base) || base,
          versionName: null,
          artifactPath: base,
          versionPath: null,
          time,
          fromVersionName,
          complete: false,
          stats,
        })
      );
    }
    return { candidates, warnings };
  }

  for (const artifact of topArtifacts) {
    const created = await scanLocalFileArtifact({
      config,
      base,
      folder: base,
      name: artifact.name,
      versionName: null,
      time: resolveCandidateTime(null, timeZone, Date.now()).time,
      fromVersionName: false,
      usedNames,
      foreign,
      warnings,
    });
    if (created) candidates.push(created);
  }
  return { candidates, warnings };
}

async function scanLocalFileArtifact(options: {
  config: StoredRunsConfig;
  base: string;
  folder: string;
  name: string;
  versionName: string | null;
  time: Date;
  fromVersionName: boolean;
  usedNames: Set<string>;
  foreign: Set<string>;
  warnings: string[];
}): Promise<StoredRunCandidate | null> {
  const { folder, name, versionName, time, fromVersionName, warnings } = options;
  const filePath = path.join(folder, name);
  if (isChunkManifestName(name)) {
    try {
      const bytes = await fs.readFile(filePath);
      const relPath = versionName ? `${versionName}/${name}` : name;
      const fields = await buildManifestFields(bytes, relPath);
      const versionPath = versionName ? folder : null;
      return manifestCandidate({
        idKey: versionName ? `version:${versionName}` : `file:${name}`,
        name,
        versionName,
        artifactPath: filePath,
        versionPath,
        time,
        fromVersionName,
        fields,
      });
    } catch (error) {
      warnings.push(
        `Skipped ${filePath}: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  }
  const stat = await fs.stat(filePath);
  const resolved = versionName
    ? { time, fromVersionName }
    : resolveCandidateTime(null, 'UTC', stat.mtimeMs);
  return archiveCandidate({
    idKey: versionName ? `version:${versionName}` : `file:${name}`,
    name,
    versionName,
    artifactPath: filePath,
    versionPath: versionName ? folder : null,
    time: resolved.time,
    fromVersionName: resolved.fromVersionName,
    encrypted: name.endsWith('.age'),
    size: stat.size,
    archiveSource: { kind: 'local', path: filePath },
  });
}

async function scanRemoteDestination(options: {
  config: StoredRunsConfig;
  timeZone: string;
  usedNames: Set<string>;
  usedPaths: Set<string>;
  foreign: Set<string>;
  deps: StoredRunsScanDeps;
}): Promise<StoredRunScanInternal> {
  const { config, timeZone, usedNames, usedPaths, foreign, deps } = options;
  const connect = deps.connectToServer ?? connectToServer;
  const server = config.destinationServer;
  if (!server) throw new Error('Destination server is missing from backup configuration');
  const ssh = await connect(server);
  const warnings: string[] = [];
  const candidates: StoredRunCandidate[] = [];
  const base = config.destinationPath.replace(/\/+$/, '') || '/';
  try {
    const entries = await remoteListTopLevel(ssh, base);
    const treeCapable =
      (config.sourceType || 'path') === 'path' &&
      (config.destinationKind || 'server') === 'server';
    const versionEntries = entries.filter(
      (entry) => entry.kind === 'dir' && parseVersionDirName(entry.name) !== null
    );
    for (const entry of versionEntries) {
      const versionName = entry.name;
      if (foreign.has(versionName) || usedNames.has(versionName)) continue;
      const folder = joinPath(base, versionName);
      const folderEntries = await remoteListTopLevel(ssh, folder);
      const visible = folderEntries.filter(
        (item) => !(item.kind === 'file' && isPartialArtifactName(item.name))
      );
      if (visible.length === 0) continue;
      const only = visible.length === 1 ? visible[0]! : null;
      const stat =
        entry.mtimeMs > 0 ? { size: entry.size, mtimeMs: entry.mtimeMs } : await remoteStatEntry(ssh, folder);
      const { time, fromVersionName } = resolveCandidateTime(
        versionName,
        timeZone,
        stat?.mtimeMs ?? Date.now()
      );
      if (only && only.kind === 'file' && isRecognizedArtifactFile(treeCapable, only.name)) {
        const created = await scanRemoteFileArtifact({
          config,
          base,
          folder,
          name: only.name,
          versionName,
          time,
          fromVersionName,
          entry: only,
          ssh,
          warnings,
        });
        if (created) candidates.push(created);
        continue;
      }
      if (!treeCapable) {
        const artifactFiles = visible.filter(
          (item) => item.kind === 'file' && isBackupArtifactFileName(item.name)
        );
        if (artifactFiles.length === 1) {
          const created = await scanRemoteFileArtifact({
            config,
            base,
            folder,
            name: artifactFiles[0]!.name,
            versionName,
            time,
            fromVersionName,
            entry: artifactFiles[0]!,
            ssh,
            warnings,
          });
          if (created) candidates.push(created);
        }
        continue;
      }
      try {
        const stats = await remoteTreeStats(ssh, folder);
        candidates.push(
          treeCandidate({
            idKey: `version:${versionName}`,
            name: versionName,
            versionName,
            artifactPath: folder,
            versionPath: folder,
            time,
            fromVersionName,
            complete: false,
            stats,
          })
        );
      } catch (error) {
        warnings.push(
          `Skipped ${folder}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    const topArtifacts = entries.filter(
      (entry) =>
        entry.kind === 'file' &&
        !isPartialArtifactName(entry.name) &&
        isRecognizedArtifactFile(treeCapable, entry.name) &&
        !foreign.has(entry.name) &&
        !usedNames.has(entry.name)
    );
    const otherTop = entries.filter(
      (entry) =>
        !isHiddenMetadataEntry(entry.name) &&
        !versionEntries.some((version) => version.name === entry.name) &&
        !topArtifacts.some((artifact) => artifact.name === entry.name)
    );
    const rootTreeAllowed =
      treeCapable &&
      versionEntries.length === 0 &&
      foreign.size === 0 &&
      !hasUsedRootPath(config, usedPaths, base) &&
      entries.some((entry) => !isHiddenMetadataEntry(entry.name));

    if (treeCapable && otherTop.length > 0) {
      if (!rootTreeAllowed) return { candidates, warnings };
      const stat = await remoteStatEntry(ssh, base);
      const { time, fromVersionName } = resolveCandidateTime(
        null,
        timeZone,
        stat?.mtimeMs ?? Date.now()
      );
      try {
        const stats = await remoteTreeStats(ssh, base);
        if (stats.files + stats.dirs + stats.links > 0) {
          candidates.push(
            treeCandidate({
              idKey: 'tree:root',
              name: path.posix.basename(base) || base,
              versionName: null,
              artifactPath: base,
              versionPath: null,
              time,
              fromVersionName,
              complete: false,
              stats,
            })
          );
        }
      } catch (error) {
        warnings.push(
          `Skipped ${base}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      return { candidates, warnings };
    }

    for (const artifact of topArtifacts) {
      const created = await scanRemoteFileArtifact({
        config,
        base,
        folder: base,
        name: artifact.name,
        versionName: null,
        time: resolveCandidateTime(null, timeZone, artifact.mtimeMs).time,
        fromVersionName: false,
        entry: artifact,
        ssh,
        warnings,
      });
      if (created) candidates.push(created);
    }
    return { candidates, warnings };
  } finally {
    ssh.dispose();
  }
}

async function scanRemoteFileArtifact(options: {
  config: StoredRunsConfig;
  base: string;
  folder: string;
  name: string;
  versionName: string | null;
  time: Date;
  fromVersionName: boolean;
  entry: RemoteTopLevelEntry;
  ssh: SshSession;
  warnings: string[];
}): Promise<StoredRunCandidate | null> {
  const { base, folder, name, versionName, time, fromVersionName, entry, ssh, warnings } =
    options;
  const remotePath = joinPath(folder, name);
  if (isChunkManifestName(name)) {
    try {
      const bytes = await remoteReadFileBytes(ssh, remotePath, MAX_MANIFEST_BYTES);
      const relPath = versionName
        ? path.posix.relative(base, remotePath)
        : name;
      const fields = await buildManifestFields(bytes, relPath);
      return manifestCandidate({
        idKey: versionName ? `version:${versionName}` : `file:${name}`,
        name,
        versionName,
        artifactPath: remotePath,
        versionPath: versionName ? folder : null,
        time,
        fromVersionName,
        fields,
      });
    } catch (error) {
      warnings.push(
        `Skipped ${remotePath}: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  }
  const stat =
    entry.size > 0 || entry.mtimeMs > 0
      ? { size: entry.size, mtimeMs: entry.mtimeMs }
      : await remoteStatEntry(ssh, remotePath);
  if (!stat) {
    warnings.push(`Skipped ${remotePath}: could not read its size on the destination server`);
    return null;
  }
  const resolved = versionName
    ? { time, fromVersionName }
    : resolveCandidateTime(null, 'UTC', stat.mtimeMs);
  return archiveCandidate({
    idKey: versionName ? `version:${versionName}` : `file:${name}`,
    name,
    versionName,
    artifactPath: remotePath,
    versionPath: versionName ? folder : null,
    time: resolved.time,
    fromVersionName: resolved.fromVersionName,
    encrypted: name.endsWith('.age'),
    size: stat.size,
    archiveSource: { kind: 'server', path: remotePath },
  });
}

async function readS3ObjectBytes(
  client: S3SendClient,
  bucket: string,
  key: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Buffer> {
  const response = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    signal ? { abortSignal: signal } : undefined
  );
  if (!response.Body) throw new Error(`S3 object ${key} returned no body`);
  const bytes = await readBoundedS3Body(response.Body, maxBytes, `S3 object ${key}`);
  return Buffer.from(bytes);
}

function relativeS3Key(key: string, basePrefix: string): string | null {
  const base = normalizeS3Prefix(basePrefix);
  if (!base) return key;
  if (key === base) return '';
  if (key.startsWith(`${base}/`)) return key.slice(base.length + 1);
  return null;
}

function s3TreeFromManifest(
  bytes: Buffer,
  bytesHash: string,
  manifest: S3TreeManifest
): Pick<StoredRunCandidate, 'kind' | 'dedup' | 'encrypted' | 'artifactSize' | 'artifactSha256' | 'fileCount' | 'totalSize' | 'sourceHasFiles'> {
  return {
    kind: 'tree',
    dedup: false,
    encrypted: false,
    artifactSize: null,
    artifactSha256: bytesHash,
    fileCount: manifest.files.length,
    totalSize: manifest.files.reduce((sum, file) => sum + file.size, 0),
    sourceHasFiles: manifest.files.length > 0,
  };
}

async function scanS3Destination(options: {
  config: StoredRunsConfig;
  timeZone: string;
  usedNames: Set<string>;
  usedPaths: Set<string>;
  foreign: Set<string>;
  deps: StoredRunsScanDeps;
}): Promise<StoredRunScanInternal> {
  const { config, timeZone, usedNames, usedPaths, foreign, deps } = options;
  const profile = config.destinationS3Profile;
  if (!profile) throw new Error('Destination S3 profile is missing from backup configuration');
  const normalized = normalizeS3ProfileFields({
    endpoint: profile.endpoint,
    region: profile.region,
    bucket: profile.bucket,
    accessKeyId: profile.accessKeyId,
    secretAccessKey: profile.secretAccessKey,
    forcePathStyle: profile.forcePathStyle ?? true,
  }) as S3ProfileConfig;
  const bucket = normalized.bucket;
  const basePrefix = normalizeS3Prefix(config.destinationPath);
  const warnings: string[] = [];
  const candidates: StoredRunCandidate[] = [];

  const run = async (client: S3SendClient) => {
    const objects = await listObjectsUnderPrefixWithClient(
      client,
      bucket,
      basePrefix,
      deps.signal ? { signal: deps.signal } : undefined
    );
    const byRel = new Map<string, S3ObjectInfo>();
    for (const object of objects) {
      const rel = relativeS3Key(object.key, basePrefix);
      if (rel !== null && rel.length > 0) byRel.set(rel, object);
    }
    const markerRel = S3_TREE_MANIFEST_NAME;
    const marker = byRel.get(markerRel);
    if (marker) {
      try {
        const bytes = await readS3ObjectBytes(
          client,
          bucket,
          marker.key,
          MAX_MANIFEST_BYTES,
          deps.signal
        );
        const manifest = decodeS3TreeManifest(bytes);
        const rootArtifactPath = formatS3ArtifactPath(bucket, basePrefix);
        if (
          manifest.files.length > 0 &&
          !hasUsedRootPath(config, usedPaths, rootArtifactPath)
        ) {
          const maxMtime = objects.reduce(
            (max, object) => Math.max(max, object.lastModifiedMs),
            0
          );
          const { time, fromVersionName } = resolveCandidateTime(
            null,
            timeZone,
            maxMtime
          );
          const fields = s3TreeFromManifest(bytes, sha256Buffer(bytes), manifest);
          candidates.push(
            withId({
              idKey: 'tree:root',
              name: path.posix.basename(basePrefix) || basePrefix || bucket,
              versionName: null,
              artifactPath: rootArtifactPath,
              versionPath: null,
              time,
              fromVersionName,
              complete: true,
              ...fields,
            })
          );
        }
      } catch (error) {
        warnings.push(
          `Skipped ${formatS3ArtifactPath(bucket, marker.key)}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      return;
    }

    const versionGroups = new Map<string, S3ObjectInfo[]>();
    const topLevel: Array<{ name: string; object: S3ObjectInfo }> = [];
    for (const object of objects) {
      const rel = relativeS3Key(object.key, basePrefix);
      if (rel === null || rel.length === 0) continue;
      const segments = rel.split('/');
      if (segments.length === 1) {
        topLevel.push({ name: segments[0]!, object });
        continue;
      }
      if (parseVersionDirName(segments[0]!) !== null) {
        const group = versionGroups.get(segments[0]!) ?? [];
        group.push(object);
        versionGroups.set(segments[0]!, group);
      }
    }

    for (const [versionName, group] of versionGroups) {
      if (foreign.has(versionName) || usedNames.has(versionName)) continue;
      const folderPrefix = basePrefix ? `${basePrefix}/${versionName}` : versionName;
      const folderArtifactPath = formatS3ArtifactPath(bucket, folderPrefix);
      const direct: Array<{ name: string; object: S3ObjectInfo }> = [];
      let nestedCount = 0;
      for (const object of group) {
        const rel = relativeS3Key(object.key, basePrefix)!;
        const rest = rel.slice(versionName.length + 1);
        if (!rest.includes('/')) direct.push({ name: rest, object });
        else nestedCount += 1;
      }
      const fallbackMtime = group.reduce(
        (max, object) => Math.max(max, object.lastModifiedMs),
        0
      );
      const { time, fromVersionName } = resolveCandidateTime(
        versionName,
        timeZone,
        fallbackMtime
      );
      if (direct.length === 1 && nestedCount === 0) {
        const only = direct[0]!;
        if (only.name !== S3_TREE_MANIFEST_NAME && isBackupArtifactFileName(only.name)) {
          const created = await scanS3FileArtifact({
            client,
            bucket,
            folderArtifactPath,
            name: only.name,
            object: only.object,
            versionName,
            time,
            fromVersionName,
            warnings,
            deps,
          });
          if (created) candidates.push(created);
          continue;
        }
      }
      const markerObj = direct.find((item) => item.name === S3_TREE_MANIFEST_NAME);
      if (!markerObj) continue;
      try {
        const bytes = await readS3ObjectBytes(
          client,
          bucket,
          markerObj.object.key,
          MAX_MANIFEST_BYTES,
          deps.signal
        );
        const manifest = decodeS3TreeManifest(bytes);
        if (manifest.files.length === 0) continue;
        const fields = s3TreeFromManifest(bytes, sha256Buffer(bytes), manifest);
        candidates.push(
          withId({
            idKey: `version:${versionName}`,
            name: versionName,
            versionName,
            artifactPath: folderArtifactPath,
            versionPath: folderArtifactPath,
            time,
            fromVersionName,
            complete: true,
            ...fields,
          })
        );
      } catch (error) {
        warnings.push(
          `Skipped ${markerObj.object.key}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    for (const entry of topLevel) {
      if (
        !isBackupArtifactFileName(entry.name) ||
        foreign.has(entry.name) ||
        usedNames.has(entry.name)
      ) {
        continue;
      }
      const created = await scanS3FileArtifact({
        client,
        bucket,
        folderArtifactPath: null,
        name: entry.name,
        object: entry.object,
        versionName: null,
        time: resolveCandidateTime(null, timeZone, entry.object.lastModifiedMs).time,
        fromVersionName: false,
        warnings,
        deps,
      });
      if (created) candidates.push(created);
    }
    void usedPaths;
  };

  if (deps.s3Client) {
    await run(deps.s3Client);
  } else {
    await withS3Client(normalized, (client) => run(client));
  }
  return { candidates, warnings };
}

async function scanS3FileArtifact(options: {
  client: S3SendClient;
  bucket: string;
  folderArtifactPath: string | null;
  name: string;
  object: S3ObjectInfo;
  versionName: string | null;
  time: Date;
  fromVersionName: boolean;
  warnings: string[];
  deps: StoredRunsScanDeps;
}): Promise<StoredRunCandidate | null> {
  const {
    client,
    bucket,
    folderArtifactPath,
    name,
    object,
    versionName,
    time,
    fromVersionName,
    warnings,
    deps,
  } = options;
  if (isChunkManifestName(name)) {
    try {
      const bytes = await readS3ObjectBytes(client, bucket, object.key, MAX_MANIFEST_BYTES, deps.signal);
      const relPath = versionName ? `${versionName}/${name}` : name;
      const fields = await buildManifestFields(bytes, relPath);
      return manifestCandidate({
        idKey: versionName ? `version:${versionName}` : `file:${name}`,
        name,
        versionName,
        artifactPath: formatS3ArtifactPath(bucket, object.key),
        versionPath: versionName ? folderArtifactPath : null,
        time,
        fromVersionName,
        fields,
      });
    } catch (error) {
      warnings.push(
        `Skipped ${formatS3ArtifactPath(bucket, object.key)}: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  }
  return archiveCandidate({
    idKey: versionName ? `version:${versionName}` : `file:${name}`,
    name,
    versionName,
    artifactPath: formatS3ArtifactPath(bucket, object.key),
    versionPath: versionName ? folderArtifactPath : null,
    time,
    fromVersionName,
    encrypted: name.endsWith('.age'),
    size: object.size,
    archiveSource: { kind: 's3', bucket, key: object.key },
  });
}

export async function scanDestinationCandidates(options: {
  config: StoredRunsConfig;
  timeZone: string;
  deps: StoredRunsScanDeps;
}): Promise<StoredRunScanInternal> {
  const { config, timeZone, deps } = options;
  const { usedNames, usedPaths } = await loadUsedNames(config);
  const destinationKind = config.destinationKind || 'local';
  const states = await loadVersionFolderStates(config);
  const foreign = states.foreign;
  const shared = {
    config,
    timeZone,
    usedNames,
    usedPaths,
    foreign,
    deps,
  };
  let result: StoredRunScanInternal;
  if (destinationKind === 'local') {
    result = await scanLocalDestination(shared);
  } else if (destinationKind === 'server') {
    result = await scanRemoteDestination(shared);
  } else if (destinationKind === 's3') {
    result = await scanS3Destination(shared);
  } else {
    throw new Error(`Finding backups in storage is not supported for destination kind ${destinationKind}`);
  }
  result.candidates.sort((a, b) => {
    const diff = b.time.getTime() - a.time.getTime();
    return diff !== 0 ? diff : b.name.localeCompare(a.name);
  });
  return result;
}
