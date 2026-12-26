import { createHash } from 'crypto';
import fsSync from 'fs';
import fs, { type FileHandle } from 'fs/promises';
import path from 'path';
import { pipeline } from 'stream/promises';
import zlib from 'zlib';
import * as tar from 'tar';
import { MAX_PART_NUMBER } from './layout';

export type PackPart = { n: number; plainPath: string; plainBytes: number };

export type PackResult = {
  /** Size of the gzip'd stream that was split into parts. */
  plainBytes: number;
  tarSha256: string;
  partCount: number;
  /** Size of the uncompressed tar stream (what extraction will write, headers included). */
  tarBytes: number;
  /** Regular files and links stored. 0 means the archive holds no data. */
  fileCount: number;
  /** Items that exist but could not be read (permissions, a failing or locked disk). */
  unreadableCount: number;
};

/** How a file is opened for reading. A seam so tests can simulate locked or vanished files. */
export type OpenFile = (file: string) => Promise<FileHandle>;

export type PackOptions = {
  root: string;
  partBytes: number;
  spoolDir: string;
  spoolPrefix: string;
  onPart: (part: PackPart) => Promise<void>;
  onProgress?: (plainBytes: number) => void;
  onSkip?: (relPath: string, reason: string) => void;
  openFile?: OpenFile;
};

type OpenPart = { n: number; file: string; handle: FileHandle; bytes: number };

type WalkContext = {
  skip: (rel: string, reason: string) => void;
  /** `skip` for something that is still there but could not be read. */
  skipUnread: (rel: string, error: unknown, what: string) => void;
  stored: () => void;
  openFile: OpenFile;
  openHandles: Set<FileHandle>;
};

const TAR_BLOCK = 512;
const READ_CHUNK_BYTES = 64 * 1024;
const FS_CONSTANTS = fsSync.constants as { O_NONBLOCK?: number; O_NOFOLLOW?: number };
// Refuse to follow a link swapped in after the walk listed the file, and never
// block on a FIFO that was swapped in. Both flags are absent on Windows.
const OPEN_FLAGS =
  fsSync.constants.O_RDONLY | (FS_CONSTANTS.O_NONBLOCK ?? 0) | (FS_CONSTANTS.O_NOFOLLOW ?? 0);

/**
 * Turn an entry path inside the archive (`./a/b`) into a POSIX path relative to
 * the root (`a/b`, `''` for the root itself).
 */
export function relativeEntryPath(entryPath: string): string {
  return entryPath.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\.$/, '').replace(/\/+$/, '');
}

/**
 * A symlink may be stored only when its target stays inside the backed-up
 * folder. Absolute targets and anything that climbs out are skipped, so every
 * stored archive restores without escaping its destination.
 */
export function symlinkStaysInside(relPath: string, target: string): boolean {
  if (!target || target.startsWith('/') || target.startsWith('\\') || /^[A-Za-z]:/.test(target)) {
    return false;
  }
  const base = path.posix.dirname(relPath || '.');
  const resolved = path.posix.normalize(path.posix.join(base, target.replace(/\\/g, '/')));
  return resolved !== '..' && !resolved.startsWith('../') && !resolved.startsWith('/');
}

/**
 * Stream `root` as gzip'd tar and cut the stream into parts of `partBytes`.
 * Each part is written to the spool, handed to `onPart` (which encrypts and
 * uploads it), then deleted. Only one plaintext part exists at a time.
 *
 * The tar is written here rather than by node-tar's `create`: node-tar reports a
 * file that vanishes or cannot be opened mid-walk as a stream error that cannot
 * be recovered from. Here each file is opened on its own, so such a file is
 * skipped with a note through `onSkip` and the run carries on.
 *
 * Skipped with a note: unreadable or vanished files and folders, symlinks that
 * escape the folder, and sockets, FIFOs and devices.
 */
export async function packFolder(options: PackOptions): Promise<PackResult> {
  const { root, partBytes, spoolDir, spoolPrefix, onPart } = options;
  if (!Number.isSafeInteger(partBytes) || partBytes < 1024) {
    throw new Error('Part size must be at least 1024 bytes');
  }
  await fs.mkdir(spoolDir, { recursive: true, mode: 0o700 });

  const hash = createHash('sha256');
  const openHandles = new Set<FileHandle>();
  // A holder object: the open part is created and closed inside callbacks,
  // which plain `let` narrowing cannot follow.
  const state: { partNumber: number; current: OpenPart | null; total: number; tarBytes: number } = {
    partNumber: 0,
    current: null,
    total: 0,
    tarBytes: 0,
  };

  const openPart = async (): Promise<OpenPart> => {
    state.partNumber += 1;
    if (state.partNumber > MAX_PART_NUMBER) {
      throw new Error('Folder is too large for one backup (more than 9999 parts)');
    }
    const file = path.join(spoolDir, `${spoolPrefix}-plain-${state.partNumber}.part`);
    const part: OpenPart = { n: state.partNumber, file, handle: await fs.open(file, 'w', 0o600), bytes: 0 };
    state.current = part;
    return part;
  };

  const closePart = async () => {
    const part = state.current;
    if (!part) return;
    state.current = null;
    try {
      await part.handle.close();
      await onPart({ n: part.n, plainPath: part.file, plainBytes: part.bytes });
    } finally {
      await fs.rm(part.file, { force: true }).catch(() => {});
    }
  };

  const counts = { files: 0, unreadable: 0 };
  const walk: WalkContext = {
    skip: (rel, reason) => options.onSkip?.(rel || '.', reason),
    skipUnread: (rel, error, what) => {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') counts.unreadable += 1;
      options.onSkip?.(rel || '.', vanishedOr(error, what));
    },
    stored: () => {
      counts.files += 1;
    },
    openFile: options.openFile ?? ((file) => fs.open(file, OPEN_FLAGS)),
    openHandles,
  };

  const consume = async (source: AsyncIterable<Buffer>) => {
    for await (const raw of source) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      hash.update(chunk);
      state.total += chunk.byteLength;
      options.onProgress?.(state.total);
      let offset = 0;
      while (offset < chunk.byteLength) {
        if (!state.current || state.current.bytes >= partBytes) {
          await closePart();
          await openPart();
        }
        const part = state.current!;
        const room = partBytes - part.bytes;
        const piece = chunk.subarray(offset, offset + room);
        await part.handle.write(piece);
        part.bytes += piece.byteLength;
        offset += piece.byteLength;
      }
    }
    await closePart();
  };

  try {
    await pipeline(countTar(tarSource(root, walk), state), zlib.createGzip(), consume);
  } finally {
    // A failure can leave a file open mid-read: close every handle it might hold.
    for (const handle of openHandles) await handle.close().catch(() => {});
    openHandles.clear();
    const leftover = state.current;
    state.current = null;
    if (leftover) {
      await leftover.handle.close().catch(() => {});
      await fs.rm(leftover.file, { force: true }).catch(() => {});
    }
  }

  return {
    plainBytes: state.total,
    tarSha256: hash.digest('hex'),
    partCount: state.partNumber,
    tarBytes: state.tarBytes,
    fileCount: counts.files,
    unreadableCount: counts.unreadable,
  };
}

/** Pass the uncompressed tar bytes through, counting them on the way to gzip. */
async function* countTar(
  source: AsyncIterable<Buffer>,
  state: { tarBytes: number }
): AsyncGenerator<Buffer> {
  for await (const chunk of source) {
    state.tarBytes += chunk.byteLength;
    yield chunk;
  }
}

/** Yield the tar bytes of the whole folder, then the end-of-archive blocks. */
async function* tarSource(root: string, walk: WalkContext): AsyncGenerator<Buffer> {
  const names = await fs.readdir(root);
  yield* walkDirectory(walk, root, '', names);
  yield Buffer.alloc(TAR_BLOCK * 2);
}

async function* walkDirectory(
  walk: WalkContext,
  dir: string,
  rel: string,
  names: string[]
): AsyncGenerator<Buffer> {
  for (const name of [...names].sort()) {
    const childRel = rel ? `${rel}/${name}` : name;
    const full = path.join(dir, name);
    let stat: fsSync.Stats;
    try {
      stat = await fs.lstat(full);
    } catch (error) {
      walk.skipUnread(childRel, error, 'cannot be read');
      continue;
    }
    if (stat.isSymbolicLink()) {
      let target: string;
      try {
        target = await fs.readlink(full);
      } catch (error) {
        walk.skipUnread(childRel, error, 'link cannot be read');
        continue;
      }
      if (!symlinkStaysInside(childRel, target)) {
        walk.skip(childRel, 'link points outside the folder');
        continue;
      }
      walk.stored();
      yield* headerBlocks({ path: childRel, type: 'SymbolicLink', mode: stat.mode, size: 0, mtime: stat.mtime, linkpath: target });
    } else if (stat.isDirectory()) {
      let children: string[];
      try {
        children = await fs.readdir(full);
      } catch (error) {
        walk.skipUnread(childRel, error, 'folder cannot be read');
        continue;
      }
      yield* headerBlocks({ path: `${childRel}/`, type: 'Directory', mode: stat.mode, size: 0, mtime: stat.mtime });
      yield* walkDirectory(walk, full, childRel, children);
    } else if (stat.isFile()) {
      yield* packFile(walk, full, childRel);
    } else {
      walk.skip(childRel, 'not a regular file, folder, or link');
    }
  }
}

/**
 * Store one regular file. The header promises the size seen on the open
 * handle, so the body is always exactly that long: a file that shrinks mid-read
 * is zero-padded and noted, and one that grows is cut at its original size.
 */
async function* packFile(walk: WalkContext, full: string, rel: string): AsyncGenerator<Buffer> {
  let handle: FileHandle;
  try {
    handle = await walk.openFile(full);
  } catch (error) {
    walk.skipUnread(rel, error, 'file cannot be read');
    return;
  }
  walk.openHandles.add(handle);
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) {
      walk.skip(rel, 'changed while backing up');
      return;
    }
    const size = opened.size;
    walk.stored();
    yield* headerBlocks({ path: rel, type: 'File', mode: opened.mode, size, mtime: opened.mtime });
    let remaining = size;
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(size, 1)));
    while (remaining > 0) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining), null);
      if (bytesRead === 0) break;
      remaining -= bytesRead;
      yield Buffer.from(buffer.subarray(0, bytesRead));
    }
    if (remaining > 0) {
      walk.skip(rel, 'file shrank while backing up, so its copy may be incomplete');
      yield* zeroBytes(remaining);
    }
    const padding = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK;
    if (padding > 0) yield Buffer.alloc(padding);
  } finally {
    walk.openHandles.delete(handle);
    await handle.close().catch(() => {});
  }
}

function* zeroBytes(total: number): Generator<Buffer> {
  let left = total;
  while (left > 0) {
    const size = Math.min(READ_CHUNK_BYTES, left);
    yield Buffer.alloc(size);
    left -= size;
  }
}

/** One entry's header block, preceded by a pax record when the name does not fit ustar. */
function* headerBlocks(input: {
  path: string;
  type: 'File' | 'Directory' | 'SymbolicLink';
  mode: number;
  size: number;
  mtime: Date;
  linkpath?: string;
}): Generator<Buffer> {
  const mode = input.mode & 0o7777;
  const header = new tar.Header({
    path: input.path,
    type: input.type,
    mode,
    size: input.size,
    mtime: input.mtime,
    linkpath: input.linkpath,
  });
  if (header.encode()) {
    // tar v8 works in Uint8Array; the pack pipeline and its hash want Buffers.
    yield Buffer.from(
      new tar.Pax({
        path: input.path,
        linkpath: input.linkpath,
        size: input.size,
        mtime: input.mtime,
      }).encode()
    );
  }
  yield Buffer.from(header.block!);
}

function vanishedOr(error: unknown, fallback: string): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 'removed while backing up';
  return code ? `${fallback} (${code})` : fallback;
}
