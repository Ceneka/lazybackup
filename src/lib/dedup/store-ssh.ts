/**
 * SSH chunk store backend.
 *
 * Writes are staged locally in bounded batches (auto-flushed at ~64 MiB or
 * ~1024 chunks) and committed one batch at a time: `flush` ships a local tar
 * over SSH into `.lazybackup-chunks/.incoming-<rand>` and a fixed-size remote
 * loop moves each validated chunk into its final shard with `mv` (same
 * filesystem = atomic rename). Reads are
 * binary-safe via `streamRemoteCommandToFile` (key-auth destinations): batches
 * of up to 32 chunks are streamed as `tar cf -` archives. Manifest writes are
 * temp-file + `mv`; manifest reads use the same binary-safe path so the
 * manifest SHA check sees the exact bytes.
 *
 * Remote listing uses `find ... -exec stat -c '%s %Y %n' {} +`, supported by
 * both GNU coreutils and BusyBox (verified on Alpine/busybox). On a host
 * without `stat -c`, `listChunks` falls back to names from `find` with size 0
 * and mtime = now: conservative, so GC never deletes chunks whose age cannot
 * be determined. `sweepIncoming` falls back to `find -mmin`.
 */
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { promisify } from 'util';
import { extract } from 'tar-stream';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';
import {
  streamRemoteCommandToFile,
  type SshCommandTarget,
  type StreamSpawn,
} from '@/lib/ssh/stream-command';
import {
  CHUNK_STORE_DIR,
  MAX_MANIFEST_BYTES,
  MAX_STORED_CHUNK_BYTES,
  assertSafeChunkFileName,
  assertSafeManifestRelPath,
  isChunkManifestName,
  isSafeChunkFileName,
} from './manifest';
import {
  ChunkMissingError,
  readFileBounded,
  type ChunkInfo,
  type ChunkStore,
} from './store';

const execFileAsync = promisify(execFile);

const REMOTE_STANDARD_PATH =
  'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH";';

const READ_BATCH_SIZE = 32;
const READ_TAR_OVERHEAD_BYTES = 64 * 1024;
const DELETE_BATCH_SIZE = 500;
const AUTO_FLUSH_BYTES = 64 * 1024 * 1024;
const AUTO_FLUSH_CHUNKS = 1024;
const INCOMING_PREFIX = '.incoming-';
const INCOMING_NAME_RE = /^\.incoming-[A-Za-z0-9._-]+$/;

// Linux caps a single argv string at MAX_ARG_STRLEN (128 KiB). A chunk name is
// at most 2 + 1 + 64 + 7 = 74 chars (~77 quoted):
// - readBatch embeds its 32 names twice in one shell command (~5 KiB);
// - deleteChunks embeds its 500 names once (~39 KiB).
// Both stay comfortably below the limit.

type StagingBatch = {
  dir: string;
  names: Set<string>;
  /** Reserved count/bytes including in-flight writes (used for admission). */
  reservedCount: number;
  reservedBytes: number;
  inFlight: Set<Promise<void>>;
  closed: boolean;
};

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
  /** Local directory for upload staging (defaults to os.tmpdir()). */
  stagingRoot?: string;
  /** Auto-flush the pending batch at this size in bytes (default 64 MiB). */
  autoFlushBytes?: number;
  /** Auto-flush the pending batch at this many chunks (default 1024). */
  autoFlushChunks?: number;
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

async function extractTarFile(
  filePath: string,
  expectedNames: ReadonlySet<string>
): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    const source = createReadStream(filePath);
    const parser = extract();
    const entries = new Map<string, Buffer>();
    let settled = false;

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      source.destroy();
      parser.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    source.on('error', fail);
    parser.on('error', fail);
    parser.on('entry', (header, stream, next) => {
      if (settled) {
        stream.resume();
        return;
      }
      const name = header.name.replace(/^\.\//, '');
      if (header.type !== 'file') {
        fail(
          new Error(
            `Unexpected tar entry type ${String(header.type)} for ${name}`
          )
        );
        return;
      }
      if (!expectedNames.has(name)) {
        fail(new Error(`Unexpected tar entry ${name}`));
        return;
      }
      if (entries.has(name)) {
        fail(new Error(`Duplicate tar entry ${name}`));
        return;
      }
      if (
        typeof header.size !== 'number' ||
        header.size < 0 ||
        header.size > MAX_STORED_CHUNK_BYTES
      ) {
        fail(
          new Error(
            `Tar entry ${name} is too large (${header.size} bytes; limit ${MAX_STORED_CHUNK_BYTES})`
          )
        );
        return;
      }
      const chunks: Buffer[] = [];
      let received = 0;
      stream.on('data', (chunk: unknown) => {
        if (settled) return;
        const bytes = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk as Uint8Array);
        received += bytes.byteLength;
        if (received > MAX_STORED_CHUNK_BYTES) {
          fail(
            new Error(
              `Tar entry ${name} exceeds maximum size of ${MAX_STORED_CHUNK_BYTES} bytes`
            )
          );
          stream.destroy();
          return;
        }
        chunks.push(bytes);
      });
      stream.on('error', fail);
      stream.on('end', () => {
        if (settled) return;
        if (received > header.size) {
          fail(
            new Error(
              `Tar entry ${name} exceeds its declared size (${received} > ${header.size})`
            )
          );
          return;
        }
        entries.set(name, Buffer.concat(chunks, received));
        next();
      });
    });
    parser.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve(entries);
    });
    source.pipe(parser);
  });
}

export class SshChunkStore implements ChunkStore {
  readonly label: string;
  readonly basePath: string;
  private readonly session: ChunkSshSession;
  private readonly storeDirRemote: string;
  private readonly commandTarget?: SshCommandTarget;
  private readonly streamFile: SshChunkStreamFile;
  private readonly stagingRoot: string;
  private readonly autoFlushBytes: number;
  private readonly autoFlushChunks: number;
  private activeBatch: StagingBatch | null = null;
  private activeBatchPromise: Promise<StagingBatch> | null = null;
  private stagingDir: string | null = null;
  private stagingDirPromise: Promise<string> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private flushError: { error: unknown } | null = null;

  constructor(options: SshChunkStoreOptions) {
    if (!options.basePath.trim()) {
      throw new Error('SSH chunk store basePath is required');
    }
    this.basePath = options.basePath;
    this.session = options.session;
    this.storeDirRemote = joinRemotePath(this.basePath, CHUNK_STORE_DIR);
    this.commandTarget = options.commandTarget;
    this.stagingRoot = options.stagingRoot ?? tmpdir();
    this.autoFlushBytes = options.autoFlushBytes ?? AUTO_FLUSH_BYTES;
    this.autoFlushChunks = options.autoFlushChunks ?? AUTO_FLUSH_CHUNKS;
    if (
      !Number.isInteger(this.autoFlushBytes) ||
      this.autoFlushBytes < 1 ||
      !Number.isInteger(this.autoFlushChunks) ||
      this.autoFlushChunks < 1
    ) {
      throw new Error('SSH chunk store auto-flush thresholds must be positive integers');
    }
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

  async listChunks(signal?: AbortSignal): Promise<Map<string, ChunkInfo>> {
    signal?.throwIfAborted();
    const storeWord = remotePathShellWord(this.storeDirRemote);
    const statCommand = `if [ -d ${storeWord} ]; then cd ${storeWord} && find . -type f -exec stat -c '%s %Y %n' {} +; fi`;
    const result = await this.exec(statCommand, { signal });
    const chunks = new Map<string, ChunkInfo>();
    const parseStat = result.code === 0;
    if (parseStat) {
      for (const line of result.stdout.split('\n')) {
        if (!line) continue;
        const match = /^(\d+) (\d+(?:\.\d+)?) (.*)$/.exec(line);
        if (!match) {
          // Unexpected output: do not guess ages, fall back to the safe listing.
          return this.listChunksFallback(signal);
        }
        let name = match[3]!;
        if (name.startsWith('./')) name = name.slice(2);
        if (!isSafeChunkFileName(name)) continue;
        chunks.set(name, {
          size: Number(match[1]),
          mtimeMs: Math.round(Number(match[2]) * 1000),
        });
      }
      return chunks;
    }
    return this.listChunksFallback(signal);
  }

  /**
   * Hosts without `stat -c`: list names only. Size is reported as 0 and the
   * mtime as "now" so GC never deletes a chunk it cannot prove is old.
   */
  private async listChunksFallback(
    signal?: AbortSignal
  ): Promise<Map<string, ChunkInfo>> {
    const storeWord = remotePathShellWord(this.storeDirRemote);
    const result = await this.exec(
      `if [ -d ${storeWord} ]; then cd ${storeWord} && find . -type f; fi`,
      { signal }
    );
    if (result.code !== 0) {
      throw new Error(
        `Failed to list chunks in ${this.label}: ${describeResult(result)}`
      );
    }
    const chunks = new Map<string, ChunkInfo>();
    const now = Date.now();
    for (const rawLine of result.stdout.split('\n')) {
      if (!rawLine) continue;
      let name = rawLine;
      if (name.startsWith('./')) name = name.slice(2);
      if (!isSafeChunkFileName(name)) continue;
      chunks.set(name, { size: 0, mtimeMs: now });
    }
    return chunks;
  }

  private ensureStagingDir(): Promise<string> {
    if (!this.stagingDirPromise) {
      const promise = (async () => {
        await fs.mkdir(this.stagingRoot, { recursive: true });
        const dir = await fs.mkdtemp(
          path.join(this.stagingRoot, 'lazybackup-chunks-ssh-')
        );
        await fs.chmod(dir, 0o700);
        this.stagingDir = dir;
        return dir;
      })();
      this.stagingDirPromise = promise;
      void promise.catch(() => {
        if (this.stagingDirPromise === promise) this.stagingDirPromise = null;
      });
    }
    return this.stagingDirPromise;
  }

  private ensureActiveBatch(): Promise<StagingBatch> {
    if (this.activeBatch) return Promise.resolve(this.activeBatch);
    if (!this.activeBatchPromise) {
      const promise = (async () => {
        const root = await this.ensureStagingDir();
        const dir = await fs.mkdtemp(path.join(root, 'batch-'));
        await fs.chmod(dir, 0o700);
        const batch: StagingBatch = {
          dir,
          names: new Set(),
          reservedCount: 0,
          reservedBytes: 0,
          inFlight: new Set(),
          closed: false,
        };
        this.activeBatch = batch;
        return batch;
      })();
      this.activeBatchPromise = promise;
      // Concurrent putChunk calls share one active batch (a chunk must never
      // land in a directory that is not part of the batch being uploaded).
      void promise.then(
        () => {
          if (this.activeBatchPromise === promise) this.activeBatchPromise = null;
        },
        () => {
          if (this.activeBatchPromise === promise) this.activeBatchPromise = null;
        }
      );
    }
    return this.activeBatchPromise;
  }

  private takeActiveBatch(): StagingBatch | null {
    const batch = this.activeBatch;
    if (!batch) return null;
    this.activeBatch = null;
    batch.closed = true;
    return batch;
  }

  private throwIfFlushError(): void {
    if (this.flushError) throw this.flushError.error;
  }

  /**
   * Serialize all uploads so only one flush runs at a time. Once a flush has
   * failed, the stored error is re-thrown by every later task (and putChunk),
   * so land aborts the run instead of silently dropping chunks.
   */
  private runSerializedFlush(fn: () => Promise<void>): Promise<void> {
    const run = this.flushChain.then(fn);
    this.flushChain = run.then(
      () => undefined,
      (error) => {
        if (!this.flushError) this.flushError = { error };
      }
    );
    return run;
  }

  private flushBatchAutomatically(
    batch: StagingBatch,
    signal?: AbortSignal
  ): Promise<void> {
    return this.runSerializedFlush(async () => {
      signal?.throwIfAborted();
      this.throwIfFlushError();
      // If an earlier serialized flush already took this batch, it has been
      // uploaded before this task runs; nothing left to do.
      if (this.activeBatch !== batch) return;
      const detached = this.takeActiveBatch();
      if (detached) await this.uploadBatch(detached, signal);
    });
  }

  private async uploadBatch(batch: StagingBatch, signal?: AbortSignal): Promise<void> {
    let tarDir: string | null = null;
    let tarPath: string | null = null;
    try {
      // Writes registered before detaching may still be finishing.
      while (batch.inFlight.size > 0) {
        await Promise.all([...batch.inFlight]);
      }
      signal?.throwIfAborted();
      if (batch.names.size === 0) return;
      const stagingRootDir = await this.ensureStagingDir();
      tarDir = await fs.mkdtemp(path.join(stagingRootDir, 'flush-'));
      await fs.chmod(tarDir, 0o700);
      const tarPathResolved = path.join(tarDir, 'batch.tar');
      // Create the tar file 0600 inside the 0700 dir before tar writes it, so
      // the staging archive holding decrypted chunks is never world-readable.
      await fs.writeFile(tarPathResolved, Buffer.alloc(0), {
        flag: 'wx',
        mode: 0o600,
      });
      await fs.chmod(tarPathResolved, 0o600);
      tarPath = tarPathResolved;
      // No file names on argv: tar the batch-only staging directory. The tar
      // lives outside it so it does not archive itself.
      await execFileAsync('tar', ['cf', tarPathResolved, '-C', batch.dir, '.']);
      signal?.throwIfAborted();
      const incomingName = `${INCOMING_PREFIX}${randomBytes(8).toString('hex')}`;
      const storeWord = remotePathShellWord(this.storeDirRemote);
      // Constant-size remote script: extract into a private incoming dir, then
      // validate and move chunks into their shards with a shell loop. Names are
      // never embedded in the command, so thousands of chunks cannot hit
      // MAX_ARG_STRLEN. Invalid entries are ignored; `set -e` + trap ensure a
      // failed extraction/move never leaves chunks at their final names or a
      // stale incoming dir behind.
      const lines = [
        'set -e',
        'umask 077',
        `store=${storeWord}`,
        `inc="$store/${incomingName}"`,
        'trap \'rm -rf "$inc"\' 0',
        'mkdir -p "$inc"',
        'tar xf - -C "$inc"',
        'cd "$inc"',
        'list="$inc/.incoming-list"',
        'find . -type f > "$list"',
        'while IFS= read -r f; do',
        '  case "$f" in ./[0-9a-f][0-9a-f]/*) ;; *) continue ;; esac',
        '  f=${f#./}',
        '  shard=${f%%/*}',
        '  rest=${f#*/}',
        '  case "$rest" in *.gz.age) id=${rest%.gz.age} ;; *.gz) id=${rest%.gz} ;; *) continue ;; esac',
        '  [ "${#id}" -eq 64 ] || continue',
        '  case "$id" in *[!0-9a-f]*) continue ;; esac',
        '  case "$id" in "$shard"*) ;; *) continue ;; esac',
        '  mkdir -p "$store/$shard" || exit 1',
        '  mv -f "$inc/$f" "$store/$f" || exit 1',
        'done < "$list"',
        'rm -rf "$inc"',
      ];
      const result = await this.session.execCommand(
        `${REMOTE_STANDARD_PATH}\n${lines.join('\n')}`,
        { stdinPath: tarPathResolved, signal }
      );
      if (result.code !== 0) {
        throw new Error(
          `Failed to upload chunk batch to ${this.label}: ${describeResult(result)}`
        );
      }
    } finally {
      if (tarDir) await fs.rm(tarDir, { recursive: true, force: true }).catch(() => {});
      else if (tarPath) await fs.rm(tarPath, { force: true }).catch(() => {});
      await fs.rm(batch.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async putChunk(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.throwIfFlushError();
    assertSafeChunkFileName(name);

    let batch: StagingBatch;
    for (;;) {
      batch = await this.ensureActiveBatch();
      if (batch.closed) continue;
      const overLimit =
        batch.reservedCount + 1 > this.autoFlushChunks ||
        batch.reservedBytes + bytes.byteLength > this.autoFlushBytes;
      // A single oversized chunk is still accepted into an empty batch; it
      // triggers its own flush right after the write.
      if (!overLimit || batch.reservedCount === 0) break;
      // Backpressure: wait for the full batch to upload before staging more.
      await this.flushBatchAutomatically(batch, signal);
      signal?.throwIfAborted();
    }

    const target = path.join(batch.dir, ...name.split('/'));
    batch.reservedCount += 1;
    batch.reservedBytes += bytes.byteLength;
    let resolveInFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      resolveInFlight = resolve;
    });
    batch.inFlight.add(inFlight);
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      signal?.throwIfAborted();
      await fs.writeFile(target, bytes, { mode: 0o600 });
      batch.names.add(name);
    } catch (error) {
      batch.reservedCount -= 1;
      batch.reservedBytes -= bytes.byteLength;
      await fs.unlink(target).catch(() => {});
      throw error;
    } finally {
      batch.inFlight.delete(inFlight);
      resolveInFlight();
    }

    if (
      batch.reservedCount >= this.autoFlushChunks ||
      batch.reservedBytes >= this.autoFlushBytes
    ) {
      await this.flushBatchAutomatically(batch, signal);
    }
    this.throwIfFlushError();
  }

  async flush(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.runSerializedFlush(async () => {
      signal?.throwIfAborted();
      this.throwIfFlushError();
      if (this.activeBatchPromise) {
        await this.activeBatchPromise.catch(() => {});
      }
      const batch = this.takeActiveBatch();
      if (batch) await this.uploadBatch(batch, signal);
    });
    this.throwIfFlushError();
  }

  async readChunk(name: string, signal?: AbortSignal): Promise<Uint8Array> {
    const chunks = await this.readChunks([name], signal);
    const bytes = chunks.get(name);
    if (!bytes) throw new ChunkMissingError(name, this.label);
    return bytes;
  }

  async readChunks(
    names: readonly string[],
    signal?: AbortSignal
  ): Promise<Map<string, Uint8Array>> {
    signal?.throwIfAborted();
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      assertSafeChunkFileName(name);
      if (!seen.has(name)) {
        seen.add(name);
        unique.push(name);
      }
    }
    const result = new Map<string, Uint8Array>();
    for (let start = 0; start < unique.length; start += READ_BATCH_SIZE) {
      signal?.throwIfAborted();
      const batch = unique.slice(start, start + READ_BATCH_SIZE);
      const batchResult = await this.readBatch(batch, signal);
      for (const [name, bytes] of batchResult) result.set(name, bytes);
    }
    return result;
  }

  private async readBatch(
    names: readonly string[],
    signal?: AbortSignal
  ): Promise<Map<string, Uint8Array>> {
    const storeWord = remotePathShellWord(this.storeDirRemote);
    const quoted = names.map((name) => shellSingleQuote(name)).join(' ');
    const remoteCommand =
      `cd ${storeWord} && ` +
      `for f in ${quoted}; do if [ ! -f "$f" ]; then printf 'MISSING %s\\n' "$f" >&2; exit 44; fi; done && ` +
      `tar cf - ${quoted}`;

    const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'lazybackup-chunks-read-'));
    const tarPath = path.join(tempDir, 'batch.tar');
    const maxBytes = names.length * MAX_STORED_CHUNK_BYTES + READ_TAR_OVERHEAD_BYTES;
    try {
      try {
        await this.streamFile({
          remoteCommand,
          outputPath: tarPath,
          signal,
          maxBytes,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const missing = /MISSING ([0-9a-f]{2}\/[0-9a-f]{64}\.gz(?:\.age)?)/.exec(message);
        if (missing) throw new ChunkMissingError(missing[1]!, this.label);
        throw error;
      }
      const entries = await extractTarFile(tarPath, new Set(names));
      const result = new Map<string, Uint8Array>();
      if (entries.size < names.length) {
        const absent = names.find((name) => !entries.has(name));
        if (absent) throw new ChunkMissingError(absent, this.label);
      }
      for (const name of names) {
        const bytes = entries.get(name);
        if (!bytes) throw new ChunkMissingError(name, this.label);
        result.set(name, bytes);
      }
      return result;
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async deleteChunks(names: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const name of names) assertSafeChunkFileName(name);
    if (names.length === 0) return;
    const storeWord = remotePathShellWord(this.storeDirRemote);
    for (let start = 0; start < names.length; start += DELETE_BATCH_SIZE) {
      signal?.throwIfAborted();
      const batch = names.slice(start, start + DELETE_BATCH_SIZE);
      const quoted = batch.map((name) => shellSingleQuote(name)).join(' ');
      const result = await this.exec(
        `if [ -d ${storeWord} ]; then cd ${storeWord} && rm -f ${quoted}; fi`,
        { signal }
      );
      if (result.code !== 0) {
        throw new Error(
          `Failed to delete chunks from ${this.label}: ${describeResult(result)}`
        );
      }
    }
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
    const command = [
      'set -e',
      'umask 077',
      `tmp=${remotePathShellWord(tmpRemote)}`,
      `final=${remotePathShellWord(finalRemote)}`,
      `trap 'rm -f "$tmp"' 0`,
      `mkdir -p ${remotePathShellWord(dirRemote)}`,
      'cat > "$tmp"',
      'mv -f "$tmp" "$final"',
    ].join('\n');
    const result = await this.exec(command, { stdin: Buffer.from(bytes), signal });
    if (result.code !== 0) {
      throw new Error(
        `Failed to write chunk manifest ${relPath} to ${this.label}: ${describeResult(result)}`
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
      const message = error instanceof Error ? error.message : String(error);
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
      `if [ -d ${baseWord} ]; then cd ${baseWord} && find . -maxdepth 2 -type f -name '*.chunks.json'; fi`,
      { signal }
    );
    if (result.code !== 0) {
      throw new Error(
        `Failed to list chunk manifests in ${this.label}: ${describeResult(result)}`
      );
    }
    const manifests = new Set<string>();
    for (const rawLine of result.stdout.split('\n')) {
      if (!rawLine) continue;
      let rel = rawLine;
      if (rel.startsWith('./')) rel = rel.slice(2);
      const segments = rel.split('/');
      if (segments.length < 1 || segments.length > 2) continue;
      if (segments.some((s) => !s || s === '.' || s === '..')) continue;
      if (segments[0] === CHUNK_STORE_DIR) continue;
      if (segments.length === 2 && segments[0]!.startsWith('.')) continue;
      const baseName = segments[segments.length - 1]!;
      if (!isChunkManifestName(baseName)) continue;
      manifests.add(segments.length === 2 ? `${segments[0]}/${baseName}` : baseName);
    }
    return [...manifests].sort();
  }

  async sweepIncoming(olderThanMs: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const storeWord = remotePathShellWord(this.storeDirRemote);
    const statCommand =
      `if [ -d ${storeWord} ]; then cd ${storeWord} && ` +
      `find . -maxdepth 1 -type d -name '${INCOMING_PREFIX}*' -exec stat -c '%Y %n' {} +; fi`;
    const result = await this.exec(statCommand, { signal });
    const now = Date.now();
    const oldNames: string[] = [];
    if (result.code === 0) {
      for (const line of result.stdout.split('\n')) {
        if (!line) continue;
        const space = line.indexOf(' ');
        if (space <= 0) continue;
        const epoch = Number(line.slice(0, space));
        if (!Number.isFinite(epoch)) continue;
        let name = line.slice(space + 1);
        if (name.startsWith('./')) name = name.slice(2);
        if (!INCOMING_NAME_RE.test(name)) continue;
        if (now - epoch * 1000 >= olderThanMs) oldNames.push(name);
      }
    } else {
      // Portable fallback when stat -c is unavailable: find -mmin uses whole
      // minutes; round up so a fresh incoming directory is never swept early.
      const minutes = Math.ceil(olderThanMs / 60_000);
      const fallback = await this.exec(
        `if [ -d ${storeWord} ]; then cd ${storeWord} && ` +
          `find . -maxdepth 1 -type d -name '${INCOMING_PREFIX}*' -mmin +${minutes} -print; fi`,
        { signal }
      );
      if (fallback.code !== 0) {
        throw new Error(
          `Failed to sweep incoming staging dirs in ${this.label}: ${describeResult(fallback)}`
        );
      }
      for (const rawLine of fallback.stdout.split('\n')) {
        if (!rawLine) continue;
        let name = rawLine;
        if (name.startsWith('./')) name = name.slice(2);
        if (INCOMING_NAME_RE.test(name)) oldNames.push(name);
      }
    }
    for (const name of oldNames) {
      signal?.throwIfAborted();
      const target = joinRemotePath(this.storeDirRemote, name);
      const removed = await this.exec(`rm -rf ${remotePathShellWord(target)}`, {
        signal,
      });
      if (removed.code !== 0) {
        throw new Error(
          `Failed to remove stale incoming staging dir ${name} in ${this.label}: ${describeResult(removed)}`
        );
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.activeBatchPromise) {
      await this.activeBatchPromise.catch(() => {});
    }
    if (this.activeBatch) {
      const batch = this.takeActiveBatch();
      if (batch) {
        await fs.rm(batch.dir, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (this.stagingDirPromise) {
      await this.stagingDirPromise.catch(() => {});
      this.stagingDirPromise = null;
    }
    const stagingDir = this.stagingDir;
    this.stagingDir = null;
    if (stagingDir) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export function createSshChunkStore(options: SshChunkStoreOptions): SshChunkStore {
  return new SshChunkStore(options);
}
