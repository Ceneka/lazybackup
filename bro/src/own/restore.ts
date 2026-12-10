import { createHash } from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import zlib from 'zlib';
import * as tar from 'tar';
import { assertDiskRoom, DISK_SAFETY_MARGIN_BYTES, freeDiskBytes } from '../disk';
import { errorMessage, OwnError } from './errors';
import { getFolder, getVersion } from './catalog';
import { decryptIdentities, protectedPaths, requireConnected, type OwnRuntime } from './runtime';
import { manifestKey } from './layout';
import { openBytes, openFileStream, removeFile } from './age';
import { parseManifest, type Manifest } from './manifest';
import { isInside, normalizeAbsolutePath, resolveReal } from './paths';
import { relativeEntryPath, symlinkStaysInside } from './pack';
import type { JobContext } from './jobs';

const MANIFEST_LIMIT_BYTES = 8 * 1024 * 1024;
/** Allowed overshoot of the manifest's uncompressed size before a restore is stopped. */
const TAR_SLACK_BYTES = 64 * 1024;

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Where a restore may write. Absolute, outside LazyBro's own data, and either
 * new or an existing empty folder. Anything else is refused before any
 * download starts.
 */
export async function checkRestoreTarget(input: unknown, protectedPathList: string[]): Promise<string> {
  const resolved = normalizeAbsolutePath(input, 'a folder to restore into');
  const real = await resolveReal(resolved);
  for (const protectedPath of protectedPathList) {
    const guarded = await resolveReal(protectedPath);
    if (isInside(real, guarded) || isInside(guarded, real)) {
      throw new OwnError('invalid', "Choose a folder outside LazyBro's own data.");
    }
  }
  let stat: fsSync.Stats | null = null;
  try {
    stat = await fs.stat(resolved);
  } catch {
    stat = null;
  }
  if (stat) {
    if (!stat.isDirectory()) throw new OwnError('invalid', 'That path is a file, not a folder.');
    const entries = await fs.readdir(resolved);
    if (entries.length > 0) {
      throw new OwnError('target_not_empty', 'That folder is not empty. Choose a new or empty folder.');
    }
  }
  return resolved;
}

/**
 * Reject entries that could write outside the destination or create devices.
 * `platform` is the machine being restored onto: Windows names and paths are
 * checked only there, since a Linux file may legitimately be called `aux:x`.
 */
export function unsafeEntryReason(
  entryPath: string,
  entry: { type?: string; linkpath?: string | null },
  platform: NodeJS.Platform = process.platform
): string | null {
  const pathProblem = unsafePath(entryPath, platform);
  if (pathProblem) return `${pathProblem}: ${entryPath}`;
  const type = entry.type ?? '';
  if (type === 'Link') {
    const linkProblem = unsafePath(entry.linkpath ?? '', platform);
    if (linkProblem) return `hard link ${linkProblem}: ${entryPath}`;
  }
  if (type === 'SymbolicLink') {
    if (!symlinkStaysInside(relativeEntryPath(entryPath), entry.linkpath ?? '')) {
      return `link points outside the folder: ${entryPath}`;
    }
  }
  // tar v7 called a FIFO `FIFOFile`; tar v8 calls it `FIFO`.
  if (type === 'BlockDevice' || type === 'CharacterDevice' || type === 'FIFO' || type === 'FIFOFile') {
    return `device or pipe: ${entryPath}`;
  }
  return null;
}

/** Why a name cannot be restored safely on `platform`, or null when it can. */
export function unsafePath(value: string, platform: NodeJS.Platform = process.platform): string | null {
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) {
    return 'absolute path';
  }
  // NUL and control characters cannot be in a file name on Windows, and have no
  // place in a name shown in a terminal anywhere.
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'control character in name';
  if (value.replace(/\\/g, '/').split('/').includes('..')) return 'parent-folder path';
  if (platform !== 'win32') return null;

  if (value.includes('\\')) return 'backslash in name';
  // Drive letters and NTFS alternate data streams (`file:stream`).
  if (value.includes(':')) return 'drive or stream name';
  for (const segment of value.split('/')) {
    // Windows strips trailing dots and spaces, so `.. `, `...` and `.. .` all
    // name the parent folder.
    if (/^[. ]*\.\.[. ]*$/.test(segment)) return 'parent-folder path';
    const base = segment.split('.')[0]!.trim();
    if (WINDOWS_RESERVED_NAME.test(base)) return 'reserved device name';
  }
  return null;
}

/**
 * On case-insensitive systems two entries that differ only by case are one
 * file. The later one is renamed with a ` (2)` suffix (or the next free
 * number) instead of silently overwriting the earlier one. Returns the new
 * entry path, or null when the name is used as it is.
 */
export function caseCollisionName(
  seen: Map<string, string>,
  entryPath: string,
  isDirectory: boolean,
  platform: NodeJS.Platform
): string | null {
  if (platform !== 'win32' && platform !== 'darwin') return null;
  const exact = relativeEntryPath(entryPath);
  if (!exact) return null;
  const folded = exact.toLowerCase();
  const prior = seen.get(folded);
  if (prior === undefined || prior === exact) {
    seen.set(folded, exact);
    return null;
  }
  // Folders with different case merge on disk, which is what they mean.
  if (isDirectory) return null;
  for (let n = 2; ; n += 1) {
    const candidate = `${exact} (${n})`;
    const key = candidate.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, candidate);
      const lead = /^(?:\.\/)*/.exec(entryPath)?.[0] ?? '';
      return `${lead}${candidate}`;
    }
  }
}

/**
 * Refuse a restore when the target disk cannot hold the backup plus the usual
 * 1 GB spare. Fails early with a plain message instead of a late "damaged".
 * Unreadable disk information never blocks a restore on its own.
 */
export async function checkTargetRoom(
  dir: string,
  neededBytes: number,
  freeBytes: (dir: string) => Promise<number> = freeDiskBytes
): Promise<void> {
  let free: number;
  try {
    free = await freeBytes(dir);
  } catch {
    return;
  }
  if (free >= neededBytes + DISK_SAFETY_MARGIN_BYTES) return;
  throw new OwnError(
    'failed',
    `Not enough free space on ${driveOf(dir)} to restore this backup. It needs about ${formatGb(neededBytes)} plus 1 GB spare, and ${formatGb(free)} is free.`,
    { status: 507 }
  );
}

function driveOf(dir: string): string {
  const resolved = path.resolve(dir);
  return path.parse(resolved).root || resolved;
}

function formatGb(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024 * 1024)) * 100) / 100} GB`;
}

/** Fetch and decrypt the manifest for one version, validated against its ids. */
export async function fetchManifest(
  rt: OwnRuntime,
  folderId: string,
  versionId: string,
  identities: string[]
): Promise<Manifest> {
  const sealed = await rt.store.getBytes(manifestKey(folderId, versionId), MANIFEST_LIMIT_BYTES);
  const plain = await openBytes(identities, sealed);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new OwnError('damaged', "This backup's index is damaged. Try an older version.");
  }
  return parseManifest(json, { folderId, versionId });
}

/**
 * Restore one version into `targetInput`. Parts stream through decrypt, gunzip
 * and tar extraction one at a time, so the whole archive is never on disk.
 * Extraction goes to a sibling partial folder that is renamed into place only
 * after the stream's size and digest both match the manifest.
 */
export async function runRestore(
  rt: OwnRuntime,
  versionId: string,
  targetInput: unknown,
  ctx: JobContext
): Promise<void> {
  const cfg = rt.getCfg();
  const row = getVersion(rt.db, versionId);
  if (!row) throw new OwnError('not_found', 'That backup version was not found.');
  if (row.status !== 'complete') {
    throw new OwnError('conflict', 'Only complete backups can be restored.');
  }
  const folder = getFolder(rt.db, row.folder_id);
  if (!folder) throw new OwnError('not_found', 'That folder was removed.');
  requireConnected(cfg);
  const identities = decryptIdentities(rt);
  const target = await checkRestoreTarget(targetInput, protectedPaths(cfg));
  ctx.setVersion(versionId);

  const manifest = await fetchManifest(rt, folder.id, versionId, identities);
  // Extraction writes the uncompressed tar, so room is checked against that size when the
  // manifest records it. Older manifests only know the compressed size.
  await checkTargetRoom(path.dirname(target), manifest.tarBytes ?? manifest.plainBytes);
  ctx.progress({ phase: 'Preparing', bytesTotal: manifest.plainBytes, bytesDone: 0 });

  await fs.mkdir(path.dirname(target), { recursive: true });
  const partial = `${target}.lazybro-partial-${ctx.job.jobId}`;
  await fs.mkdir(partial, { mode: 0o755 });
  try {
    const state = { bytes: 0, hash: createHash('sha256') };
    const links = await extractArchive(
      plaintextOfParts(rt, manifest, identities, ctx, state),
      partial,
      {
        platform: process.platform,
        warn: ctx.warn,
        maxBytes: manifest.tarBytes === undefined ? undefined : manifest.tarBytes + TAR_SLACK_BYTES,
      }
    );
    if (state.bytes !== manifest.plainBytes || state.hash.digest('hex') !== manifest.tarSha256) {
      throw new OwnError('damaged', "This backup didn't pass its checksum. Try an older version.");
    }
    await createLinks(links, partial, { warn: ctx.warn });
    try {
      const existing = await fs.stat(target);
      if (existing.isDirectory()) await fs.rmdir(target);
    } catch {
      /* target absent */
    }
    await fs.rename(partial, target);
    ctx.progress({ phase: 'Restored', bytesDone: manifest.plainBytes, bytesTotal: manifest.plainBytes });
  } catch (error) {
    await fs.rm(partial, { recursive: true, force: true }).catch(() => {});
    throw restoreError(error, path.dirname(target));
  }
}

/**
 * Decrypt each part in turn, yielding plaintext (still gzip'd tar). Every part
 * must decrypt to exactly the size the manifest gives, and the running total may
 * never pass the manifest's `plainBytes`: a part that inflates is stopped here.
 */
export async function* plaintextOfParts(
  rt: OwnRuntime,
  manifest: Manifest,
  identities: string[],
  ctx: JobContext,
  state: { bytes: number; hash: ReturnType<typeof createHash> } = { bytes: 0, hash: createHash('sha256') }
): AsyncGenerator<Uint8Array> {
  for (const part of manifest.parts) {
    const cipherPath = path.join(rt.spoolDir, `restore-${manifest.versionId}-${part.n}.age`);
    try {
      await assertDiskRoom({ dir: rt.spoolDir, neededBytes: part.plainBytes + part.cipherBytes });
      ctx.progress({ phase: `Downloading part ${part.n} of ${manifest.parts.length}` });
      await rt.store.getToFile({
        key: part.key,
        destPath: cipherPath,
        size: part.cipherBytes,
        sha256: part.sha256,
      });
      ctx.progress({ phase: `Restoring part ${part.n} of ${manifest.parts.length}` });
      const plain = await openFileStream(identities, cipherPath);
      let partBytes = 0;
      for await (const chunk of plain) {
        const buffer = Buffer.from(chunk);
        partBytes += buffer.byteLength;
        state.bytes += buffer.byteLength;
        if (state.bytes > manifest.plainBytes || partBytes > part.plainBytes) {
          throw new OwnError('damaged', 'This backup is bigger than its index says, so the restore was stopped.');
        }
        state.hash.update(buffer);
        ctx.progress({ bytesDone: state.bytes });
        yield buffer;
      }
      if (partBytes !== part.plainBytes) {
        throw new OwnError('damaged', "This backup didn't pass its checksum. Try an older version.");
      }
    } finally {
      await removeFile(cipherPath);
    }
  }
}

export type LinkEntry = { rel: string; target: string };

export type SymlinkFn = (target: string, file: string, type?: 'dir' | 'file') => Promise<void>;

/**
 * Gunzip and extract a tar stream into `dest`. Symlinks are not created during
 * extraction: they are returned and made by `createLinks` after the bytes check
 * out, so no later entry can be written through a link.
 *
 * `maxBytes` caps the uncompressed tar stream, so a part that inflates far beyond what
 * the manifest recorded cannot fill the disk.
 *
 * Every failure rejects the returned promise. Nothing here throws out of the
 * process, so a damaged or hostile archive fails only its own job.
 */
export async function extractArchive(
  compressed: AsyncIterable<Uint8Array>,
  dest: string,
  options: { platform: NodeJS.Platform; warn: (message: string) => void; maxBytes?: number }
): Promise<LinkEntry[]> {
  const violations: string[] = [];
  const links: LinkEntry[] = [];
  const seenNames = new Map<string, string>();

  // tar v8 pulls the input lazily. Gunzip feeds it through a small writer loop,
  // so the decompressed size stays capped and every part is read to the end
  // (the checks in the part source run while the bytes stream through).
  const gunzip = zlib.createGunzip();
  const decoded = gunzip[Symbol.asyncIterator]();
  let feedError: unknown = null;
  const waitDrain = () => {
    // The extraction can stop while the source is still being read; never wait
    // for an event that a destroyed stream will not emit again.
    if (gunzip.destroyed) return Promise.reject(new Error('The restore was stopped'));
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        gunzip.off('drain', onDrain);
        gunzip.off('error', onError);
        gunzip.off('close', onClose);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('The restore was stopped'));
      };
      gunzip.once('drain', onDrain);
      gunzip.once('error', onError);
      gunzip.once('close', onClose);
    });
  };
  const feed = (async () => {
    try {
      for await (const raw of compressed) {
        if (gunzip.destroyed) throw new Error('The restore was stopped');
        if (!gunzip.write(raw)) await waitDrain();
      }
      gunzip.end();
    } catch (error) {
      feedError = error;
      gunzip.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  })();

  let tarBytes = 0;
  const nextChunk = async (): Promise<Uint8Array | null> => {
    const { done, value } = await decoded.next();
    if (done) return null;
    const chunk = value as Uint8Array;
    tarBytes += chunk.byteLength;
    if (options.maxBytes !== undefined && tarBytes > options.maxBytes) {
      throw new OwnError(
        'damaged',
        'This backup is bigger than its index says, so the restore was stopped.'
      );
    }
    return chunk;
  };
  const tarInput = async function* (): AsyncGenerator<Uint8Array> {
    for (;;) {
      const chunk = await nextChunk();
      if (!chunk) return;
      yield chunk;
    }
  };

  try {
    await tar.x({
      input: tarInput(),
      cwd: dest,
      strict: true,
      preservePaths: false,
      filter: (entryPath: string, entry: tar.ReadEntry) => {
        const reason = unsafeEntryReason(entryPath, entry, options.platform);
        if (reason) {
          violations.push(reason);
          return false;
        }
        if (entry.type === 'SymbolicLink') {
          links.push({ rel: relativeEntryPath(entryPath), target: entry.linkpath ?? '' });
          return false;
        }
        // Rename before node-tar resolves the path: the file is opened at that point.
        const renamed = caseCollisionName(
          seenNames,
          entryPath,
          entry.type === 'Directory',
          options.platform
        );
        if (renamed) {
          entry.path = renamed;
          options.warn(`Restore note: ${entryPath} differs only by case from an earlier entry, so it was saved as ${renamed}`);
        }
        return true;
      },
      onwarn: (_code: string, message: string) => options.warn(`Restore note: ${message}`),
    });
    if (violations.length > 0) {
      throw new OwnError(
        'damaged',
        `This backup contains unsafe entries, so the restore was stopped (${violations[0]}).`
      );
    }
    // tar stops at the end-of-archive blocks. Read the rest so the last part's
    // bytes are checked and a truncated part cannot look complete.
    while (await nextChunk()) {
      // Discard: only the checks that run while the bytes stream matter here.
    }
    await feed;
    if (feedError) throw feedError;
  } catch (error) {
    gunzip.destroy();
    await feed.catch(() => {});
    if (error instanceof OwnError) throw error;
    if (feedError instanceof OwnError) throw feedError;
    throw restoreError(error, dest);
  }
  return links;
}

/**
 * Create the symlinks collected during extraction. A link the computer will not
 * create (Windows without Developer Mode or admin rights: EPERM, or ENOTSUP) is
 * skipped with a note; the rest of the restore goes on. Every link already passed
 * the escape checks in `unsafeEntryReason`.
 */
export async function createLinks(
  links: LinkEntry[],
  dest: string,
  options: { warn: (message: string) => void; symlink?: SymlinkFn }
): Promise<void> {
  const symlink: SymlinkFn = options.symlink ?? defaultSymlink;
  for (const link of links) {
    const file = path.join(dest, link.rel);
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await symlink(link.target, file, await linkKindFor(file, link.target));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
        options.warn(
          `Restore note: skipped link ${link.rel}, this computer does not allow creating links (${code}). On Windows, turn on Developer Mode or run as administrator.`
        );
        continue;
      }
      if (code === 'EEXIST') {
        options.warn(`Restore note: skipped link ${link.rel}, a file with that name already exists.`);
        continue;
      }
      throw error;
    }
  }
}

async function defaultSymlink(target: string, file: string, type?: 'dir' | 'file'): Promise<void> {
  await fs.symlink(target, file, type);
}

/** Windows needs to know whether a link points at a folder; other systems ignore it. */
async function linkKindFor(file: string, target: string): Promise<'dir' | 'file' | undefined> {
  if (process.platform !== 'win32') return undefined;
  const stat = await fs.stat(path.resolve(path.dirname(file), target)).catch(() => null);
  return stat?.isDirectory() ? 'dir' : 'file';
}

/** Friend-facing error for anything thrown while restoring. */
function restoreError(error: unknown, nearPath: string): OwnError {
  if (error instanceof OwnError) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOSPC') {
    return new OwnError(
      'failed',
      `Not enough free space on ${driveOf(nearPath)} while restoring. Free some space and try again.`,
      { status: 507 }
    );
  }
  return new OwnError('damaged', errorMessage(error, 'The restore failed'));
}
