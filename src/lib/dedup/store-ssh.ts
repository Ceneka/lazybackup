/**
 * SSH chunk store backend.
 *
 * Pack uploads stream a local file into a constant-size remote script that
 * writes packs/.tmp-<rand> and atomically renames it into place (`mv -f`).
 * Indexes and manifests use the same temp + `mv` pattern. Pack range reads are
 * binary-safe via `streamRemoteCommandToFile` (key-auth destinations): each
 * batch is ONE constant-size remote command that reads `packId offset length`
 * lines on stdin and emits `tail`/`head` slices to stdout, capped by the sum of
 * requested lengths and split locally by those lengths. Manifest and index
 * reads use the same binary-safe path.
 *
 * Remote listing uses `find ... -maxdepth 1 -type f -exec stat -c '%s %Y %n'
 * {} +`, supported by both GNU coreutils and BusyBox (verified on
 * Alpine/busybox). On a host without `stat -c`, listings fall back to names
 * from `find` with size 0 and mtime = now: conservative, so GC never deletes
 * objects whose age cannot be determined. `sweepTemp` falls back to `find
 * -mmin`.
 */
import { createHash, randomBytes } from 'crypto';
import fs from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';
import {
  streamRemoteCommandToFile,
  type SshCommandTarget,
  type StreamSpawn,
} from '@/lib/ssh/stream-command';
import {
  CHUNK_STORE_DIR,
  MAX_MANIFEST_BYTES,
  assertSafeManifestRelPath,
  isChunkManifestName,
} from './manifest';
import {
  INDEX_DIR,
  MAX_INDEX_BYTES,
  MAX_PACK_BYTES,
  PACKS_DIR,
  assertPackId,
  assertPackRanges,
  assertSafeIndexName,
  isSafeIndexName,
  isStoreTempFileName,
  packFileName,
  packIdFromPackFileName,
  type PackRange,
} from './pack-index';
import {
  ChunkMissingError,
  FSCK_DIR,
  readFileBounded,
  type ChunkStore,
  type StoreObjectInfo,
} from './store';

/** `find` tests that skip the root's `lost+found` (pruned before it is opened). */
const PRUNE_FSCK_DIR = `-path './${FSCK_DIR}' -prune -o`;

const REMOTE_STANDARD_PATH =
  'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH";';


/**
 * Shell lines that verify an uploaded temp file's exact byte size and (when
 * the remote host has `sha256sum` or `shasum -a 256`) its SHA-256 before the
 * atomic rename. BusyBox hosts without either tool still get the size check;
 * a mismatch removes the temp file via the trap and fails the upload.
 */
function uploadVerificationLines(size: number, sha256Hex: string): string[] {
  return [
    `size=$(wc -c < "$tmp" | tr -d ' ')`,
    `if [ "$size" != "${size}" ]; then printf 'uploaded size mismatch (expected ${size} bytes, got %s)\\n' "$size" >&2; exit 45; fi`,
    `sum=""`,
    `if command -v sha256sum >/dev/null 2>&1; then sum=$(sha256sum "$tmp"); elif command -v shasum >/dev/null 2>&1; then sum=$(shasum -a 256 "$tmp"); fi`,
    `if [ -n "$sum" ]; then sum=\${sum%% *}; if [ "$sum" != "${sha256Hex}" ]; then printf 'uploaded sha256 mismatch (expected ${sha256Hex})\\n' >&2; exit 46; fi; fi`,
  ];
}

/** The SSH stdout collector appends this marker when it hits its 64 MiB cap. */
function assertListingComplete(
  result: ChunkSshCommandResult,
  description: string,
  label: string
): void {
  if (result.stdout.trimEnd().endsWith('…(output truncated)')) {
    throw new Error(
      `Failed to list ${description} in ${label}: remote listing output was truncated`
    );
  }
}

const DELETE_BATCH_SIZE = 500;
const READ_BATCH_RANGES = 128;

export type ChunkSshCommandResult = {
  code: number | null;
  signal?: NodeJS.Signals | string | null;
  stdout: string;
  stderr: string;
};

export type ChunkSshSession = {
  execCommand(
    command: string,
    options?: { stdin?: string | Buffer; stdinPath?: string; signal?: AbortSignal }
  ): Promise<ChunkSshCommandResult>;
  putFile?(localPath: string, remotePath: string): Promise<void>;
};

export type SshChunkStreamFile = (options: {
  remoteCommand: string;
  outputPath: string;
  signal?: AbortSignal;
  maxBytes?: number;
  stdin?: string | Buffer;
}) => Promise<{ bytes: number; stderr?: string }>;

export type SshChunkStoreOptions = {
  session: ChunkSshSession;
  /** Destination base path on the remote host; `~/…` expands on the server. */
  basePath: string;
  /**
   * Key-auth command target for binary reads (`streamRemoteCommandToFile`).
   * Required for reads unless `streamFile` is injected.
   */
  commandTarget?: SshCommandTarget;
  /** Injectable binary-stream seam for tests. */
  streamFile?: SshChunkStreamFile;
  /** Injectable spawn seam passed through to `streamRemoteCommandToFile`. */
  spawnImpl?: StreamSpawn;
  label?: string;
};

function joinRemotePath(base: string, rel: string): string {
  const trimmed = base.replace(/\/+$/, '');
  if (!rel) return trimmed === '' ? '/' : trimmed;
  return trimmed === '' ? `/${rel}` : `${trimmed}/${rel}`;
}

function manifestRemoteDir(basePath: string, relPath: string): string {
  const segments = relPath.split('/');
  segments.pop();
  return joinRemotePath(basePath, segments.join('/'));
}

function describeResult(result: ChunkSshCommandResult): string {
  const detail = (result.stderr || result.stdout || '').trim();
  return detail || `exit ${result.code ?? 'unknown'}`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Rel path of a `find . -maxdepth 2` manifest line, or null when it must be ignored. */
function manifestRelFromFindPath(rawLine: string): string | null {
  let rel = rawLine;
  if (rel.startsWith('./')) rel = rel.slice(2);
  const segments = rel.split('/');
  if (segments.length < 1 || segments.length > 2) return null;
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  if (segments[0] === CHUNK_STORE_DIR) return null;
  if (segments.length === 2 && segments[0]!.startsWith('.')) return null;
  const baseName = segments[segments.length - 1]!;
  if (!isChunkManifestName(baseName)) return null;
  return segments.length === 2 ? `${segments[0]}/${baseName}` : baseName;
}

export class SshChunkStore implements ChunkStore {
  readonly label: string;
  readonly basePath: string;
  private readonly session: ChunkSshSession;
  private readonly storeDirRemote: string;
  private readonly commandTarget?: SshCommandTarget;
  private readonly streamFile: SshChunkStreamFile;

  constructor(options: SshChunkStoreOptions) {
    if (!options.basePath.trim()) {
      throw new Error('SSH chunk store basePath is required');
    }
    this.basePath = options.basePath;
    this.session = options.session;
    this.storeDirRemote = joinRemotePath(this.basePath, CHUNK_STORE_DIR);
    this.commandTarget = options.commandTarget;
    this.label =
      options.label ??
      (options.commandTarget
        ? `ssh ${options.commandTarget.username}@${options.commandTarget.host}:${this.basePath}`
        : `ssh ${this.basePath}`);
    if (options.streamFile) {
      this.streamFile = options.streamFile;
    } else {
      const target = this.commandTarget;
      const spawnImpl = options.spawnImpl;
      this.streamFile = async ({
        remoteCommand,
        outputPath,
        signal,
        maxBytes,
        stdin,
      }) => {
        if (!target) {
          throw new Error(
            `SSH chunk store ${this.label} requires an SSH key target (commandTarget) for binary reads`
          );
        }
        return streamRemoteCommandToFile({
          ...target,
          remoteCommand,
          outputPath,
          signal,
          maxBytes,
          stdin,
          spawnImpl,
        });
      };
    }
  }

  private async exec(
    command: string,
    options?: { stdin?: string | Buffer; stdinPath?: string; signal?: AbortSignal }
  ): Promise<ChunkSshCommandResult> {
    return this.session.execCommand(`${REMOTE_STANDARD_PATH} ${command}`, options);
  }

  private async listDirObjects(
    dirRemote: string,
    mapName: (name: string) => string | null,
    description: string,
    signal?: AbortSignal
  ): Promise<StoreObjectInfo[]> {
    signal?.throwIfAborted();
    const dirWord = remotePathShellWord(dirRemote);
    const statCommand =
      `if [ -d ${dirWord} ]; then cd ${dirWord} && ` +
      `find . -maxdepth 1 -type f -exec stat -c '%s %Y %n' {} +; fi`;
    const result = await this.exec(statCommand, { signal });
    const items: StoreObjectInfo[] = [];
    if (result.code === 0) {
      assertListingComplete(result, description, this.label);
      let parsed = true;
      for (const line of result.stdout.split('\n')) {
        if (!line) continue;
        const match = /^(\d+) (\d+(?:\.\d+)?) (.*)$/.exec(line);
        if (!match) {
          parsed = false;
          break;
        }
        let name = match[3]!;
        if (name.startsWith('./')) name = name.slice(2);
        const mapped = mapName(name);
        if (!mapped) continue;
        items.push({
          name: mapped,
          size: Number(match[1]),
          mtimeMs: Math.round(Number(match[2]) * 1000),
        });
      }
      if (parsed) {
        items.sort((a, b) => a.name.localeCompare(b.name));
        return items;
      }
    }

    // Hosts without `stat -c`: get exact sizes with `wc -c` (POSIX, BusyBox
    // and GNU). mtime is reported as "now" so GC never deletes an object it
    // cannot prove is old.
    const fallback = await this.exec(
      `if [ -d ${dirWord} ]; then cd ${dirWord} && find . -maxdepth 1 -type f -exec wc -c {} +; fi`,
      { signal }
    );
    if (fallback.code !== 0) {
      throw new Error(
        `Failed to list ${description} in ${this.label}: ${describeResult(fallback)}`
      );
    }
    assertListingComplete(fallback, description, this.label);
    const now = Date.now();
    const fallbackItems: StoreObjectInfo[] = [];
    for (const rawLine of fallback.stdout.split('\n')) {
      if (!rawLine) continue;
      const match = /^\s*(\d+)\s+(.*)$/.exec(rawLine);
      if (!match) continue;
      let name = match[2]!;
      if (name === 'total') continue;
      if (name.startsWith('./')) name = name.slice(2);
      const mapped = mapName(name);
      if (!mapped) continue;
      fallbackItems.push({ name: mapped, size: Number(match[1]), mtimeMs: now });
    }
    fallbackItems.sort((a, b) => a.name.localeCompare(b.name));
    return fallbackItems;
  }

  async listPacks(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    return this.listDirObjects(
      joinRemotePath(this.storeDirRemote, PACKS_DIR),
      (name) => packIdFromPackFileName(name),
      'chunk packs',
      signal
    );
  }

  async listIndexes(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    return this.listDirObjects(
      joinRemotePath(this.storeDirRemote, INDEX_DIR),
      (name) => (isSafeIndexName(name) ? name : null),
      'chunk indexes',
      signal
    );
  }

  async putPack(packId: string, localFilePath: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    assertPackId(packId);
    const packName = packFileName(packId);
    const stat = await fs.stat(localFilePath);
    if (stat.size > MAX_PACK_BYTES) {
      throw new Error(
        `Pack ${packName} exceeds maximum size of ${MAX_PACK_BYTES} bytes (${stat.size} bytes)`
      );
    }
    const storeWord = remotePathShellWord(this.storeDirRemote);
    const tempName = `.tmp-${randomBytes(12).toString('hex')}`;
    const lines = [
      'set -e',
      REMOTE_STANDARD_PATH,
      'umask 077',
      `store=${storeWord}`,
      'mkdir -p "$store/packs" "$store/index"',
      `tmp="$store/packs/${tempName}"`,
      `final="$store/packs/${packName}"`,
      `trap 'rm -f "$tmp"' 0`,
      'cat > "$tmp"',
      ...uploadVerificationLines(stat.size, packId),
      'mv -f "$tmp" "$final"',
    ];
    const result = await this.exec(lines.join('\n'), {
      stdinPath: localFilePath,
      signal,
    });
    if (result.code !== 0) {
      throw new Error(
        `Failed to upload pack ${packName} to ${this.label}: ${describeResult(result)}`
      );
    }
  }

  async putIndex(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    assertSafeIndexName(name);
    const storeWord = remotePathShellWord(this.storeDirRemote);
    const tempName = `.tmp-${randomBytes(12).toString('hex')}`;
    const sha256Hex = createHash('sha256').update(bytes).digest('hex');
    const lines = [
      'set -e',
      REMOTE_STANDARD_PATH,
      'umask 077',
      `store=${storeWord}`,
      'mkdir -p "$store/index"',
      `tmp="$store/index/${tempName}"`,
      `final="$store/index/${name}"`,
      `trap 'rm -f "$tmp"' 0`,
      'cat > "$tmp"',
      ...uploadVerificationLines(bytes.byteLength, sha256Hex),
      'mv -f "$tmp" "$final"',
    ];
    const result = await this.exec(lines.join('\n'), {
      stdin: Buffer.from(bytes),
      signal,
    });
    if (result.code !== 0) {
      throw new Error(
        `Failed to write chunk index ${name} to ${this.label}: ${describeResult(result)}`
      );
    }
  }

  private async readRemoteBytes(
    remotePath: string,
    maxBytes: number,
    description: string,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'lazybackup-chunks-read-'));
    const outputPath = path.join(tempDir, 'file');
    try {
      await this.streamFile({
        remoteCommand: `cat ${remotePathShellWord(remotePath)}`,
        outputPath,
        signal,
        maxBytes,
      });
      return await readFileBounded(outputPath, maxBytes, description);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async readIndex(name: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    assertSafeIndexName(name);
    const remotePath = joinRemotePath(joinRemotePath(this.storeDirRemote, INDEX_DIR), name);
    try {
      return await this.readRemoteBytes(
        remotePath,
        MAX_INDEX_BYTES,
        `Chunk index ${name} in ${this.label}`,
        signal
      );
    } catch (error) {
      if (error instanceof ChunkMissingError) throw error;
      const message = describeError(error);
      if (/No such file|does not exist|Cannot open|not found/i.test(message)) {
        throw new ChunkMissingError(name, this.label, 'index');
      }
      throw error;
    }
  }

  async readPackRanges(
    packId: string,
    ranges: readonly PackRange[],
    signal?: AbortSignal
  ): Promise<Uint8Array[]> {
    signal?.throwIfAborted();
    assertPackId(packId);
    assertPackRanges(ranges);
    if (ranges.length === 0) return [];
    const packName = packFileName(packId);
    const storeWord = remotePathShellWord(this.storeDirRemote);
    // Constant-size script: all pack/offset/length data goes over stdin; only
    // the validated 64-hex pack id is embedded for the missing-pack check.
    const remoteCommand =
      `store=${storeWord}; ` +
      `if [ ! -f "$store/packs/${packId}.pack" ]; then printf 'MISSING %s\\n' ${packId} >&2; exit 44; fi; ` +
      `cd "$store" || exit 1; ` +
      `while read -r p o l; do tail -c +$((o+1)) "packs/$p.pack" | head -c "$l"; done`;
    const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'lazybackup-chunks-read-'));
    const outputPath = path.join(tempDir, 'ranges.bin');
    try {
      const results: Uint8Array[] = [];
      for (let start = 0; start < ranges.length; start += READ_BATCH_RANGES) {
        signal?.throwIfAborted();
        const batch = ranges.slice(start, start + READ_BATCH_RANGES);
        const batchBytes = batch.reduce((sum, range) => sum + range.length, 0);
        const stdin = batch
          .map((range) => `${packId} ${range.offset} ${range.length}\n`)
          .join('');
        try {
          await this.streamFile({
            remoteCommand,
            outputPath,
            signal,
            maxBytes: batchBytes,
            stdin,
          });
        } catch (error) {
          const message = describeError(error);
          const missing = /MISSING ([0-9a-f]{64})/.exec(message);
          if (missing) {
            throw new ChunkMissingError(`${missing[1]}.pack`, this.label, 'pack');
          }
          throw error;
        }
        const description = `Pack ${packName} range output in ${this.label}`;
        let bytes: Buffer;
        try {
          bytes = await readFileBounded(outputPath, batchBytes, description);
        } catch (error) {
          if (/exceeds maximum size/i.test(describeError(error))) {
            throw new Error(
              `Pack ${packName} in ${this.label} integrity check failed: ${describeError(error)}`
            );
          }
          throw error;
        }
        if (bytes.byteLength !== batchBytes) {
          throw new Error(
            `Pack ${packName} in ${this.label} integrity check failed: expected exactly ${batchBytes} bytes, got ${bytes.byteLength}`
          );
        }
        let offset = 0;
        for (const range of batch) {
          results.push(bytes.subarray(offset, offset + range.length));
          offset += range.length;
        }
      }
      return results;
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async deleteRemoteFiles(
    dirRemote: string,
    names: string[],
    what: string,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    if (names.length === 0) return;
    const dirWord = remotePathShellWord(dirRemote);
    for (let start = 0; start < names.length; start += DELETE_BATCH_SIZE) {
      signal?.throwIfAborted();
      const batch = names.slice(start, start + DELETE_BATCH_SIZE);
      const quoted = batch.map((name) => shellSingleQuote(name)).join(' ');
      const result = await this.exec(
        `if [ -d ${dirWord} ]; then cd ${dirWord} && rm -f ${quoted}; fi`,
        { signal }
      );
      if (result.code !== 0) {
        throw new Error(
          `Failed to delete ${what} from ${this.label}: ${describeResult(result)}`
        );
      }
    }
  }

  async deletePacks(packIds: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const packId of packIds) assertPackId(packId);
    await this.deleteRemoteFiles(
      joinRemotePath(this.storeDirRemote, PACKS_DIR),
      packIds.map((packId) => packFileName(packId)),
      'chunk packs',
      signal
    );
  }

  async deleteIndexes(names: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const name of names) assertSafeIndexName(name);
    await this.deleteRemoteFiles(
      joinRemotePath(this.storeDirRemote, INDEX_DIR),
      names,
      'chunk indexes',
      signal
    );
  }

  async putManifest(
    relPath: string,
    bytes: Uint8Array,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    assertSafeManifestRelPath(relPath);
    const finalRemote = joinRemotePath(this.basePath, relPath);
    const dirRemote = manifestRemoteDir(this.basePath, relPath);
    const tmpRemote = joinRemotePath(
      dirRemote,
      `.${path.posix.basename(relPath)}.${randomBytes(6).toString('hex')}.tmp`
    );
    const sha256Hex = createHash('sha256').update(bytes).digest('hex');
    const command = [
      'set -e',
      REMOTE_STANDARD_PATH,
      'umask 077',
      `tmp=${remotePathShellWord(tmpRemote)}`,
      `final=${remotePathShellWord(finalRemote)}`,
      `trap 'rm -f "$tmp"' 0`,
      `mkdir -p ${remotePathShellWord(dirRemote)}`,
      'cat > "$tmp"',
      ...uploadVerificationLines(bytes.byteLength, sha256Hex),
      'mv -f "$tmp" "$final"',
    ].join('\n');
    const result = await this.exec(command, { stdin: Buffer.from(bytes), signal });
    if (result.code !== 0) {
      throw new Error(
        `Failed to write chunk manifest ${relPath} to ${this.label}: ${describeResult(result)}`
      );
    }
  }

  async readManifest(relPath: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    assertSafeManifestRelPath(relPath);
    const remotePath = joinRemotePath(this.basePath, relPath);
    try {
      return await this.readRemoteBytes(
        remotePath,
        MAX_MANIFEST_BYTES,
        `Chunk manifest ${relPath} in ${this.label}`,
        signal
      );
    } catch (error) {
      if (error instanceof ChunkMissingError) {
        const missing = new Error(
          `Chunk manifest ${relPath} not found in ${this.label}`
        ) as NodeJS.ErrnoException;
        missing.code = 'ENOENT';
        throw missing;
      }
      const message = describeError(error);
      if (/No such file|does not exist|Cannot open|not found/i.test(message)) {
        const missing = new Error(
          `Chunk manifest ${relPath} not found in ${this.label}`
        ) as NodeJS.ErrnoException;
        missing.code = 'ENOENT';
        throw missing;
      }
      throw error;
    }
  }

  async listManifests(signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted();
    const baseWord = remotePathShellWord(this.basePath);
    const result = await this.exec(
      `if [ -d ${baseWord} ]; then cd ${baseWord} && find . -maxdepth 2 ${PRUNE_FSCK_DIR} -type f -name '*.chunks.json' -print; fi`,
      { signal }
    );
    if (result.code !== 0) {
      throw new Error(
        `Failed to list chunk manifests in ${this.label}: ${describeResult(result)}`
      );
    }
    assertListingComplete(result, 'chunk manifests', this.label);
    const manifests = new Set<string>();
    for (const rawLine of result.stdout.split('\n')) {
      if (!rawLine) continue;
      const rel = manifestRelFromFindPath(rawLine);
      if (rel) manifests.add(rel);
    }
    return [...manifests].sort();
  }

  /**
   * Manifests with size, mtime and inode (`stat -c '%s %Y %i %n'`, GNU and
   * BusyBox). A host without `stat -c` (or an unparsable line) falls back to
   * names with size 0, which the manifest cache never trusts.
   */
  async listManifestInfos(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    signal?.throwIfAborted();
    const baseWord = remotePathShellWord(this.basePath);
    const result = await this.exec(
      `if [ -d ${baseWord} ]; then cd ${baseWord} && ` +
        `find . -maxdepth 2 ${PRUNE_FSCK_DIR} -type f -name '*.chunks.json' -exec stat -c '%s %Y %i %n' {} +; fi`,
      { signal }
    );
    if (result.code === 0) {
      assertListingComplete(result, 'chunk manifests', this.label);
      const infos = new Map<string, StoreObjectInfo>();
      let parsed = true;
      for (const line of result.stdout.split('\n')) {
        if (!line) continue;
        const match = /^(\d+) (\d+(?:\.\d+)?) (\d+) (.*)$/.exec(line);
        if (!match) {
          parsed = false;
          break;
        }
        const rel = manifestRelFromFindPath(match[4]!);
        if (!rel) continue;
        infos.set(rel, {
          name: rel,
          size: Number(match[1]),
          mtimeMs: Math.round(Number(match[2]) * 1000),
          inode: Number(match[3]),
        });
      }
      if (parsed) {
        return [...infos.values()].sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0
        );
      }
    }
    const now = Date.now();
    return (await this.listManifests(signal)).map((name) => ({ name, size: 0, mtimeMs: now }));
  }

  private async sweepTempDir(
    dirRemote: string,
    olderThanMs: number,
    signal?: AbortSignal
  ): Promise<number> {
    signal?.throwIfAborted();
    const dirWord = remotePathShellWord(dirRemote);
    const statCommand =
      `if [ -d ${dirWord} ]; then cd ${dirWord} && ` +
      `find . -maxdepth 1 -type f -name '.tmp-*' -exec stat -c '%Y %n' {} +; fi`;
    const result = await this.exec(statCommand, { signal });
    const now = Date.now();
    const oldNames: string[] = [];
    if (result.code === 0) {
      assertListingComplete(result, 'temp files', this.label);
      for (const line of result.stdout.split('\n')) {
        if (!line) continue;
        const space = line.indexOf(' ');
        if (space <= 0) continue;
        const epoch = Number(line.slice(0, space));
        if (!Number.isFinite(epoch)) continue;
        let name = line.slice(space + 1);
        if (name.startsWith('./')) name = name.slice(2);
        if (!isStoreTempFileName(name)) continue;
        if (now - epoch * 1000 >= olderThanMs) oldNames.push(name);
      }
    } else {
      // Portable fallback when stat -c is unavailable: find -mmin uses whole
      // minutes; round up so a fresh temp file is never swept early.
      const minutes = Math.ceil(olderThanMs / 60_000);
      const fallback = await this.exec(
        `if [ -d ${dirWord} ]; then cd ${dirWord} && ` +
          `find . -maxdepth 1 -type f -name '.tmp-*' -mmin +${minutes} -print; fi`,
        { signal }
      );
      if (fallback.code !== 0) {
        throw new Error(
          `Failed to sweep temp files in ${this.label}: ${describeResult(fallback)}`
        );
      }
      for (const rawLine of fallback.stdout.split('\n')) {
        if (!rawLine) continue;
        let name = rawLine;
        if (name.startsWith('./')) name = name.slice(2);
        if (isStoreTempFileName(name)) oldNames.push(name);
      }
    }
    for (const name of oldNames) {
      signal?.throwIfAborted();
      const target = joinRemotePath(dirRemote, name);
      const removed = await this.exec(`rm -f ${remotePathShellWord(target)}`, {
        signal,
      });
      if (removed.code !== 0) {
        throw new Error(
          `Failed to remove stale temp file ${name} in ${this.label}: ${describeResult(removed)}`
        );
      }
    }
    return oldNames.length;
  }

  async sweepTemp(olderThanMs: number, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const packsRemoved = await this.sweepTempDir(
      joinRemotePath(this.storeDirRemote, PACKS_DIR),
      olderThanMs,
      signal
    );
    const indexRemoved = await this.sweepTempDir(
      joinRemotePath(this.storeDirRemote, INDEX_DIR),
      olderThanMs,
      signal
    );
    return packsRemoved + indexRemoved;
  }

  async dispose(): Promise<void> {
    // No local staging directories or cached clients to release.
  }
}

export function createSshChunkStore(options: SshChunkStoreOptions): SshChunkStore {
  return new SshChunkStore(options);
}
