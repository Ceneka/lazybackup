/**
 * Directory copies to and from a server that has no rsync: one tar stream over
 * SSH, no temporary archive on either side.
 *
 * Same visible rules as the rsync path: rsync exclude semantics, symlinks kept
 * as symlinks (never followed), `--safe-links` (absolute links and links that
 * leave the tree are skipped and reported), no extra folder level, and
 * rsync-style statistics so run history and restore tests read them alike.
 * What tar cannot do is said in the log: nothing is deleted at the destination
 * and nothing is hard-linked from the previous version.
 *
 * This replaces `scp -r`, which put the tree one level too deep when the
 * destination existed, followed symlinks and ignored excludes.
 */
import { randomBytes } from 'crypto';
import { constants as fsConstants } from 'fs';
import fs from 'fs/promises';
import { Readable, pipeline } from 'stream';
import { bandwidthLimitBytesPerSecond } from '@/lib/backup/bandwidth';
import {
  byteStringToUtf8,
  createExcludeMatcher,
  parseExcludeRules,
} from '@/lib/backup/exclude-patterns';
import {
  buildHardlinkTarCommand,
  evaluateSourceTarExit,
  normalizeSourceMemberName,
  wrapTarCommand,
} from '@/lib/backup/full-tar-dedup-path';
import { skippedSymlinkTotalLine } from '@/lib/backup/log-format';
import { isRsyncUnsafeSymlink } from '@/lib/backup/path-stream-restore';
import { tarMembers, type ParsedTarMember } from '@/lib/dedup/tar-reader';
import {
  TAR_BLOCK_SIZE,
  TAR_END_OF_ARCHIVE_BYTES,
  buildRawTarHeaderBlocks,
} from '@/lib/dedup/tar-writer';
import { createThrottleTransform } from '@/lib/net/throttle';
import { SSH_TRANSFER_LOG_LINE } from '@/lib/ssh/push-file';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';
import {
  MAX_SKIPPED_SYMLINK_LINES,
  vanishedFilesProblem,
  vanishedFilesWarning,
} from '@/lib/ssh/rsync-output';
import type { SshSession } from '@/lib/ssh/session';
import {
  streamFileToRemoteCommand,
  streamRemoteCommandOutput,
  type SshCommandTarget,
} from '@/lib/ssh/stream-command';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';

const MAX_NAMES = 20;
const READ_BYTES = 256 * 1024;
const MAX_LINK_LIST_BYTES = 256 * 1024 * 1024;

/** Whether the server has a `tar` command. */
export async function checkRemoteHasTar(ssh: SshSession): Promise<boolean> {
  const result = await ssh.execCommand(`${REMOTE_STANDARD_PATH}; command -v tar`);
  return result.code === 0 && Boolean(result.stdout?.trim());
}

class TransferStats {
  /** The root folder counts as a directory, as in rsync. */
  dirs = 1;
  files = 0;
  links = 0;
  special = 0;
  bytes = 0;
  sentBytes = 0;
  private readonly unsafe: string[] = [];
  private unsafeCount = 0;
  private readonly vanishedNames: string[] = [];
  private vanishedCount = 0;
  private readonly changed: string[] = [];
  private changedCount = 0;

  link(name: string, target: Buffer): boolean {
    this.links += 1;
    this.bytes += target.length;
    const text = target.toString('utf8');
    if (!isRsyncUnsafeSymlink(text, name)) return true;
    this.unsafeCount += 1;
    if (this.unsafe.length < MAX_SKIPPED_SYMLINK_LINES) {
      this.unsafe.push(`ignoring unsafe symlink "${name}" -> "${text}"`);
    }
    return false;
  }

  vanish(name: string): void {
    this.vanishedCount += 1;
    if (this.vanishedNames.length < MAX_NAMES) this.vanishedNames.push(name);
  }

  change(name: string): void {
    this.changedCount += 1;
    if (this.changed.length < MAX_NAMES) this.changed.push(name);
  }

  get total(): number {
    return this.dirs + this.files + this.links + this.special + this.vanishedCount;
  }

  assertVanished(allowVanished: boolean): void {
    if (this.vanishedCount === 0) return;
    const problem = allowVanished
      ? vanishedFilesProblem(this.vanishedCount, this.total)
      : `${this.vanishedCount} file(s) vanished while they were being read (${this.vanishedNames.join(', ')})`;
    if (problem) throw new Error(`tar transfer failed: ${problem}`);
  }

  report(notes: string[]): string {
    const lines = [
      SSH_TRANSFER_LOG_LINE,
      ...notes,
      ...this.unsafe,
      this.unsafeCount > this.unsafe.length ? skippedSymlinkTotalLine(this.unsafeCount) : '',
      this.special > 0 ? `Skipped ${this.special} socket(s), pipe(s) or device(s)` : '',
      '',
      `Number of files: ${this.total} (reg: ${this.files + this.vanishedCount}, dir: ${this.dirs}, link: ${this.links})`,
      `Number of regular files transferred: ${this.files}`,
      `Total file size: ${this.bytes} bytes`,
      `Total transferred file size: ${this.sentBytes} bytes`,
    ];
    if (this.vanishedCount > 0) {
      lines.push(vanishedFilesWarning({ count: this.vanishedCount, names: this.vanishedNames }));
    }
    if (this.changedCount > 0) {
      lines.push(
        `WARNING: ${this.changedCount} file(s) changed while the backup was reading them:`,
        ...this.changed.map((name) => `- ${name}`)
      );
    }
    return lines.filter((line, index) => line !== '' || index > 0).join('\n');
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function joinBytes(dir: Buffer, name: Buffer): Buffer {
  return dir.length === 0 ? name : Buffer.concat([dir, Buffer.from('/'), name]);
}

// ---------------------------------------------------------------------------
// Push: local folder → server
// ---------------------------------------------------------------------------

type LocalStat = { mode: number; uid: number; gid: number; mtimeMs: number; size: number };

function headerBlocks(
  rel: Buffer,
  typeflag: '0' | '2' | '5',
  stat: LocalStat,
  extra: { mode?: number; size?: number; link?: Buffer } = {}
): Buffer {
  const name = Buffer.concat([
    Buffer.from('./'),
    rel,
    typeflag === '5' ? Buffer.from('/') : Buffer.alloc(0),
  ]);
  return Buffer.concat(
    buildRawTarHeaderBlocks({
      nameBytes: name,
      typeflag,
      linkBytes: extra.link ?? null,
      size: extra.size ?? 0,
      mode: (extra.mode ?? stat.mode) & 0o7777,
      uid: stat.uid,
      gid: stat.gid,
      mtime: Math.floor(stat.mtimeMs / 1000),
      uname: '',
      gname: '',
    })
  );
}

/** Tar stream of a local folder's contents (members `./…`, no root entry). */
async function* localTreeTar(options: {
  root: string;
  excludePatterns: readonly string[];
  stats: TransferStats;
  /** Modes of entries already at the destination, by relative path bytes (latin1). */
  existingModes?: ReadonlyMap<string, number>;
  signal?: AbortSignal;
}): AsyncGenerator<Buffer> {
  const { stats, signal } = options;
  const excluded = createExcludeMatcher(options.excludePatterns);
  const rootBytes = Buffer.from(options.root.replace(/\/+$/, '') || '/');
  const full = (rel: Buffer) => (rel.length === 0 ? rootBytes : joinBytes(rootBytes, rel));
  const modeOf = (rel: Buffer, stat: LocalStat) =>
    options.existingModes?.get(rel.toString('latin1')) ?? stat.mode;

  async function* walk(dir: Buffer): AsyncGenerator<Buffer> {
    signal?.throwIfAborted();
    let names: Buffer[];
    try {
      names = await fs.readdir(full(dir), { encoding: 'buffer' });
    } catch (error) {
      if (dir.length > 0 && errorCode(error) === 'ENOENT') {
        stats.vanish(dir.toString('utf8'));
        return;
      }
      throw error;
    }
    names.sort(Buffer.compare);
    for (const name of names) {
      signal?.throwIfAborted();
      const rel = joinBytes(dir, name);
      const display = rel.toString('utf8');
      try {
        const stat = await fs.lstat(full(rel));
        if (excluded(display, stat.isDirectory())) continue;
        if (stat.isDirectory()) {
          stats.dirs += 1;
          // Writable while its contents are extracted, then the real mode and
          // date: BusyBox tar applies both as soon as it reads the member.
          yield headerBlocks(rel, '5', stat, { mode: modeOf(rel, stat) | 0o700 });
          yield* walk(rel);
          yield headerBlocks(rel, '5', stat, { mode: modeOf(rel, stat) });
        } else if (stat.isSymbolicLink()) {
          const link = await fs.readlink(full(rel), { encoding: 'buffer' });
          if (stats.link(display, link)) yield headerBlocks(rel, '2', stat, { link });
        } else if (stat.isFile()) {
          yield* file(rel, display);
        } else {
          stats.special += 1;
        }
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
        stats.vanish(display);
      }
    }
  }

  async function* file(rel: Buffer, display: string): AsyncGenerator<Buffer> {
    // O_NOFOLLOW/O_NONBLOCK: the entry may have been swapped since lstat.
    const handle = await fs.open(
      full(rel),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error(`${display} is no longer a regular file`);
      yield headerBlocks(rel, '0', stat, { size: stat.size, mode: modeOf(rel, stat) });
      let left = stat.size;
      while (left > 0) {
        signal?.throwIfAborted();
        const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, left));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        left -= bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
      const after = await handle.stat();
      if (left > 0 || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
        stats.change(display);
      }
      while (left > 0) {
        // Shrank while it was read: the header already promised its size.
        const zeros = Buffer.alloc(Math.min(READ_BYTES, left));
        left -= zeros.length;
        yield zeros;
      }
      const padding = (TAR_BLOCK_SIZE - (stat.size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
      if (padding > 0) yield Buffer.alloc(padding);
      stats.files += 1;
      stats.bytes += stat.size;
      stats.sentBytes += stat.size;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  yield* walk(Buffer.alloc(0));
  yield Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES);
}

/**
 * Remove symlinks at the destination that the copy replaces with a folder.
 * rsync does this itself; BusyBox tar would extract *through* the link and
 * write outside the destination.
 */
async function removeReplacedSymlinks(options: {
  ssh: SshSession;
  target: SshCommandTarget;
  localSource: string;
  remoteDestination: string;
  excludePatterns: readonly string[];
  signal?: AbortSignal;
}): Promise<void> {
  const word = remotePathShellWord(options.remoteDestination);
  const listing = await streamRemoteCommandOutput({
    ...options.target,
    remoteCommand: `${REMOTE_STANDARD_PATH}; cd ${word} && { find . -type l -print0 2>/dev/null || find . -type l | tr '\\n' '\\000'; }`,
    signal: options.signal,
    maxBytes: MAX_LINK_LIST_BYTES,
    label: 'Destination listing',
  });
  const chunks: Buffer[] = [];
  for await (const chunk of listing.stdout) chunks.push(chunk);
  const done = await listing.completion;
  options.signal?.throwIfAborted();
  if (done.code !== 0) {
    throw new Error(
      `Cannot list symlinks in ${options.remoteDestination}: ${done.stderr || `exit ${done.code ?? 'unknown'}`}`
    );
  }
  const excluded = createExcludeMatcher(options.excludePatterns);
  const bytes = Buffer.concat(chunks);
  const root = Buffer.from(options.localSource.replace(/\/+$/, '') || '/');
  const stale: Buffer[] = [];
  let start = 0;
  for (let i = bytes.indexOf(0); i !== -1; i = bytes.indexOf(0, start)) {
    const rel = normalizeSourceMemberName(Buffer.from(bytes.subarray(start, i)));
    start = i + 1;
    if (rel.length === 0) continue;
    const stat = await fs.lstat(joinBytes(root, rel)).catch(() => null);
    if (stat?.isDirectory() && !excluded(rel.toString('utf8'), true)) stale.push(rel);
  }
  // NUL-separated on stdin would need `xargs -0`; quoted argv works everywhere.
  for (let i = 0; i < stale.length; i += 100) {
    const words = stale.slice(i, i + 100).map((rel) => {
      const text = rel.toString('utf8');
      if (!Buffer.from(text, 'utf8').equals(rel)) {
        throw new Error(
          `The symlink ${JSON.stringify(text)} at the destination would be replaced by a folder, but its name is not valid UTF-8; remove it by hand or install rsync on the server`
        );
      }
      return shellSingleQuote(`./${text}`);
    });
    const removed = await options.ssh.execCommand(
      `${REMOTE_STANDARD_PATH}; cd ${word} && rm -f -- ${words.join(' ')}`,
      { signal: options.signal }
    );
    if (removed.code !== 0) {
      throw new Error(
        `Cannot replace a symlink with a folder in ${options.remoteDestination}: ${removed.stderr || removed.stdout || `exit ${removed.code}`}`
      );
    }
  }
}

/** Modes of the files and folders already at the destination. */
async function listExistingModes(options: {
  target: SshCommandTarget;
  remoteDestination: string;
  signal?: AbortSignal;
}): Promise<Map<string, number>> {
  const listing = await streamRemoteCommandOutput({
    ...options.target,
    remoteCommand: `${REMOTE_STANDARD_PATH}; cd ${remotePathShellWord(options.remoteDestination)} && find . \\( -type f -o -type d \\) -exec stat -c '%a %n' {} +`,
    signal: options.signal,
    maxBytes: MAX_LINK_LIST_BYTES,
    label: 'Destination listing',
  });
  const chunks: Buffer[] = [];
  for await (const chunk of listing.stdout) chunks.push(chunk);
  const done = await listing.completion;
  options.signal?.throwIfAborted();
  if (done.code !== 0) {
    throw new Error(
      `Cannot read the permissions of existing files in ${options.remoteDestination}: ${done.stderr || `exit ${done.code ?? 'unknown'}`}`
    );
  }
  const modes = new Map<string, number>();
  for (const line of Buffer.concat(chunks).toString('latin1').split('\n')) {
    const match = /^([0-7]{1,4}) \.\/(.+)$/.exec(line);
    if (match) modes.set(match[2]!, parseInt(match[1]!, 8));
  }
  return modes;
}

export type TreeTransferResult = { stdout: string; stderr: string };

/** Copy the contents of `localSource` into the existing folder `remoteDestination`. */
export async function pushTreeOverSsh(options: {
  ssh: SshSession;
  target: SshCommandTarget;
  localSource: string;
  remoteDestination: string;
  excludePatterns: readonly string[];
  deleteExtraneous?: boolean;
  bandwidthLimitKbps?: number | null;
  allowVanished?: boolean;
  /** Entries already at the destination keep their mode (the source has none to give). */
  keepExistingModes?: boolean;
  signal?: AbortSignal;
}): Promise<TreeTransferResult> {
  const stats = new TransferStats();
  await removeReplacedSymlinks(options);
  const existingModes = options.keepExistingModes ? await listExistingModes(options) : undefined;
  let input: Readable = Readable.from(
    localTreeTar({
      root: options.localSource,
      excludePatterns: options.excludePatterns,
      stats,
      existingModes,
      signal: options.signal,
    }),
    { objectMode: false, highWaterMark: 1024 * 1024 }
  );
  if (options.bandwidthLimitKbps != null) {
    const throttle = createThrottleTransform(
      bandwidthLimitBytesPerSecond(options.bandwidthLimitKbps)
    );
    pipeline(input, throttle, () => {
      // Errors reach the consumer through the destroyed transform.
    });
    input = throttle;
  }
  const result = await streamFileToRemoteCommand({
    ...options.target,
    // umask 000: tar applies the source modes, as `rsync -a` does.
    remoteCommand: `${REMOTE_STANDARD_PATH}; cd ${remotePathShellWord(options.remoteDestination)} && umask 000 && tar -xf -`,
    inputStream: input,
    inputLabel: options.localSource,
    signal: options.signal,
  });
  options.signal?.throwIfAborted();
  stats.assertVanished(options.allowVanished === true);
  return {
    stdout: stats.report(
      options.deleteExtraneous
        ? [
            'WARNING: "Delete files removed at the source" needs rsync on the destination server; nothing was deleted there.',
          ]
        : []
    ),
    stderr: result.stderr,
  };
}

// ---------------------------------------------------------------------------
// Pull: server folder → local
// ---------------------------------------------------------------------------

/**
 * Exclude patterns tar understands exactly like rsync does: literal names, `*suffix`. They keep
 * excluded folders off the wire (and unreadable ones from failing the run);
 * every pattern is applied again here.
 */
export function literalTarExcludes(patterns: readonly string[]): string[] {
  const rules = parseExcludeRules(patterns);
  // A `+ pattern` can keep what a later pattern excludes; tar has no such rule.
  if (rules.some((rule) => rule.include)) return [];
  const result: string[] = [];
  for (const rule of rules) {
    if (rule.directoryOnly) continue;
    const pattern = byteStringToUtf8(rule.pattern);
    if (/[*?[\]\\\r\n]/.test(pattern.replace(/^\*(?=[^/]+$)/, ''))) continue;
    if (rule.anchored) result.push(`./${pattern}`);
    else if (!pattern.includes('/')) result.push(pattern);
  }
  return result;
}

function buildPullCommand(remotePath: string, excludePatterns: readonly string[]): string {
  const excludes = literalTarExcludes(excludePatterns)
    .map((pattern) => shellSingleQuote(`--exclude=${pattern}`))
    .join(' ');
  const plain = 'LC_ALL=C tar -cf - .';
  const script = excludes
    ? `if tar --help 2>&1 | grep -q -e --exclude; then LC_ALL=C tar ${excludes} -cf - .; else ${plain}; fi`
    : plain;
  return `${REMOTE_STANDARD_PATH}; ${wrapTarCommand(remotePathShellWord(remotePath), script, false)}`;
}

/** Writes tar members below `root` without ever following a symlink there. */
class LocalTreeWriter {
  private readonly rootBytes: Buffer;
  private readonly realDirs = new Set<string>();
  private readonly dirs: Array<{ rel: Buffer; mode: number; mtime: number; uid: number; gid: number }> = [];
  private readonly asRoot = process.getuid?.() === 0;

  constructor(root: string) {
    this.rootBytes = Buffer.from(root.replace(/\/+$/, '') || '/');
  }

  full(rel: Buffer): Buffer {
    return rel.length === 0 ? this.rootBytes : joinBytes(this.rootBytes, rel);
  }

  /** Create each missing folder; anything else in the way (a symlink too) is replaced. */
  private async ensureDir(rel: Buffer): Promise<void> {
    const key = rel.toString('latin1');
    if (rel.length === 0 || this.realDirs.has(key)) return;
    const slash = rel.lastIndexOf(0x2f);
    if (slash > 0) await this.ensureDir(rel.subarray(0, slash));
    const target = this.full(rel);
    const stat = await fs.lstat(target).catch(() => null);
    if (stat && !stat.isDirectory()) await fs.unlink(target);
    if (!stat?.isDirectory()) await fs.mkdir(target, { mode: 0o700 });
    else if ((stat.mode & 0o700) !== 0o700) await fs.chmod(target, stat.mode | 0o700);
    this.realDirs.add(key);
  }

  private async ensureParent(rel: Buffer): Promise<void> {
    const slash = rel.lastIndexOf(0x2f);
    if (slash > 0) await this.ensureDir(rel.subarray(0, slash));
  }

  /** Write through a sibling temp name so an interrupted copy never truncates a file. */
  private async replace(rel: Buffer, write: (temp: Buffer) => Promise<void>): Promise<void> {
    await this.ensureParent(rel);
    const slash = rel.lastIndexOf(0x2f);
    const dir = slash > 0 ? this.full(rel.subarray(0, slash)) : this.rootBytes;
    const temp = joinBytes(dir, Buffer.from(`.lazybackup-${randomBytes(8).toString('hex')}.partial`));
    try {
      await write(temp);
      const target = this.full(rel);
      const existing = await fs.lstat(target).catch(() => null);
      if (existing?.isDirectory()) await fs.rm(target.toString(), { recursive: true, force: true });
      await fs.rename(temp, target);
      this.realDirs.delete(rel.toString('latin1'));
    } catch (error) {
      await fs.unlink(temp).catch(() => {});
      throw error;
    }
  }

  private async owner(target: Buffer, uid: number, gid: number): Promise<void> {
    if (this.asRoot) await fs.lchown(target, uid, gid).catch(() => {});
  }

  async directory(rel: Buffer, header: ParsedTarMember['header']): Promise<void> {
    await this.ensureDir(rel);
    this.dirs.push({ rel, mode: header.mode, mtime: header.mtime, uid: header.uid, gid: header.gid });
  }

  async file(rel: Buffer, header: ParsedTarMember['header'], data: AsyncIterable<Buffer>): Promise<void> {
    await this.replace(rel, async (temp) => {
      const handle = await fs.open(temp, 'wx', 0o600);
      try {
        for await (const chunk of data) await handle.writeFile(chunk);
      } finally {
        await handle.close();
      }
      await this.owner(temp, header.uid, header.gid);
      await fs.chmod(temp, header.mode & 0o7777);
      await fs.utimes(temp, header.mtime, header.mtime);
    });
  }

  async copy(rel: Buffer, from: Buffer): Promise<number> {
    const stat = await fs.lstat(this.full(from));
    await this.replace(rel, async (temp) => {
      await fs.copyFile(this.full(from), temp, fsConstants.COPYFILE_EXCL);
      await this.owner(temp, stat.uid, stat.gid);
      await fs.chmod(temp, stat.mode & 0o7777);
      await fs.utimes(temp, stat.mtimeMs / 1000, stat.mtimeMs / 1000);
    });
    return stat.size;
  }

  async symlink(rel: Buffer, header: ParsedTarMember['header']): Promise<void> {
    await this.replace(rel, async (temp) => {
      await fs.symlink(header.linknameBytes, temp);
      await this.owner(temp, header.uid, header.gid);
    });
  }

  /** Folder modes and dates last: writing into a folder changes its date. */
  async finish(): Promise<void> {
    for (const dir of this.dirs.reverse()) {
      const target = this.full(dir.rel);
      await this.owner(target, dir.uid, dir.gid);
      await fs.chmod(target, dir.mode & 0o7777);
      await fs.utimes(target, dir.mtime, dir.mtime);
    }
  }
}

/** Copy the contents of `remotePath` into the existing local folder `localDestination`. */
export async function pullTreeOverSsh(options: {
  target: SshCommandTarget;
  remotePath: string;
  localDestination: string;
  excludePatterns: readonly string[];
  deleteExtraneous?: boolean;
  bandwidthLimitKbps?: number | null;
  allowVanished?: boolean;
  signal?: AbortSignal;
}): Promise<TreeTransferResult> {
  const { signal } = options;
  const excluded = createExcludeMatcher(options.excludePatterns);
  const stats = new TransferStats();
  const writer = new LocalTreeWriter(options.localDestination);
  const written = new Set<string>();
  /** Hard links whose first name was excluded: their data is read separately. */
  const deferred: Array<{ rel: Buffer; target: Buffer }> = [];
  const notices: string[] = [];

  const run = async (
    remoteCommand: string,
    stdin: Buffer | undefined,
    onMember: (member: ParsedTarMember) => Promise<void>
  ): Promise<void> => {
    const stream = await streamRemoteCommandOutput({
      ...options.target,
      remoteCommand,
      stdin,
      signal,
      bandwidthLimitKbps: options.bandwidthLimitKbps,
      stderrLimit: 1024 * 1024,
      label: 'Source tar stream',
    });
    let readError: unknown = null;
    try {
      for await (const member of tarMembers(stream.stdout, { ignoreZeros: true })) {
        signal?.throwIfAborted();
        await onMember(member);
      }
    } catch (error) {
      readError = error;
      stream.kill();
    }
    const done = await stream.completion;
    signal?.throwIfAborted();
    // A failed remote tar also cuts the stream: its own message explains more.
    const policy = evaluateSourceTarExit(done.code, done.signal, done.stderr);
    if (readError && (policy.ok || done.signal)) throw readError;
    if (!policy.ok) {
      throw new Error(
        `Cannot read ${options.remotePath} with tar (exit ${done.code ?? done.signal ?? 'unknown'}): ${done.stderr.trim() || 'no error output'}`
      );
    }
    for (const line of policy.warnings) {
      if (/\(vanished; skipped\)$/.test(line)) {
        stats.vanish(line.replace(/^warning: /, '').replace(/ \(vanished; skipped\)$/, ''));
      } else notices.push(line);
    }
  };

  const storeFile = async (rel: Buffer, member: ParsedTarMember): Promise<void> => {
    await writer.file(rel, member.header, member.data);
    written.add(rel.toString('latin1'));
    stats.files += 1;
    stats.bytes += member.header.size;
    stats.sentBytes += member.header.size;
  };

  await run(buildPullCommand(options.remotePath, options.excludePatterns), undefined, async (member) => {
    const { header } = member;
    const rel = normalizeSourceMemberName(header.nameBytes);
    if (rel.length === 0) return;
    const display = rel.toString('utf8');
    if (excluded(display, header.type === 'directory')) return;
    if (header.sparse) throw new Error(`Unsupported sparse tar member ${JSON.stringify(display)}`);
    switch (header.type) {
      case 'directory':
        stats.dirs += 1;
        await writer.directory(rel, header);
        break;
      case 'symlink':
        if (stats.link(display, header.linknameBytes)) await writer.symlink(rel, header);
        break;
      case 'file':
        await storeFile(rel, member);
        break;
      case 'hardlink': {
        if (header.size > 0) {
          await storeFile(rel, member);
          break;
        }
        const target = normalizeSourceMemberName(header.linknameBytes);
        if (!written.has(target.toString('latin1'))) {
          deferred.push({ rel, target });
          break;
        }
        const size = await writer.copy(rel, target);
        written.add(rel.toString('latin1'));
        stats.files += 1;
        stats.bytes += size;
        stats.sentBytes += size;
        break;
      }
      case 'special':
        stats.special += 1;
        break;
      default:
        throw new Error(
          `Unsupported tar member type ${JSON.stringify(header.typeflag)} for ${JSON.stringify(display)}`
        );
    }
  });

  if (deferred.length > 0) {
    for (const link of deferred) {
      if (link.target.includes(0x0a)) {
        throw new Error(
          `Hard link target ${JSON.stringify(link.target.toString('utf8'))} contains a newline; install rsync on the server`
        );
      }
    }
    let index = 0;
    await run(
      `${REMOTE_STANDARD_PATH}; ${buildHardlinkTarCommand({ kind: 'server', sourcePath: options.remotePath, gzip: false })}`,
      Buffer.concat(deferred.flatMap((link) => [Buffer.from('./'), link.target, Buffer.from('\n')])),
      async (member) => {
        const name = normalizeSourceMemberName(member.header.nameBytes);
        // A target that vanished meanwhile has no member: skip its links.
        while (index < deferred.length && !deferred[index]!.target.equals(name)) index += 1;
        const link = deferred[index];
        if (!link || member.header.type !== 'file') {
          throw new Error(`Hard link target ${JSON.stringify(name.toString('utf8'))} could not be read`);
        }
        index += 1;
        await storeFile(link.rel, member);
      }
    );
  }

  if (stats.files === 0 && stats.links === 0) {
    throw new Error(`No files found in ${options.remotePath} on the server`);
  }
  stats.assertVanished(options.allowVanished === true);
  await writer.finish();
  return {
    stdout: stats.report([
      ...(options.deleteExtraneous
        ? [
            'WARNING: "Delete files removed at the source" needs rsync on the source server; nothing was deleted at the destination.',
          ]
        : []),
      ...notices.slice(0, MAX_NAMES).map((line) => `Source ${line}`),
    ]),
    stderr: '',
  };
}
