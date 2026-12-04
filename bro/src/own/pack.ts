import { createHash } from 'crypto';
import fsSync from 'fs';
import fs, { type FileHandle } from 'fs/promises';
import path from 'path';
import * as tar from 'tar';
import { MAX_PART_NUMBER } from './layout';

export type PackPart = { n: number; plainPath: string; plainBytes: number };

export type PackResult = { plainBytes: number; tarSha256: string; partCount: number };

type OpenPart = { n: number; file: string; handle: FileHandle; bytes: number };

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
 * Skipped with a note through `onSkip`: unreadable files and folders (node-tar
 * would otherwise fail the whole stream), symlinks that escape the folder, and
 * sockets, FIFOs and devices.
 */
export async function packFolder(options: {
  root: string;
  partBytes: number;
  spoolDir: string;
  spoolPrefix: string;
  onPart: (part: PackPart) => Promise<void>;
  onProgress?: (plainBytes: number) => void;
  onSkip?: (relPath: string, reason: string) => void;
}): Promise<PackResult> {
  const { root, partBytes, spoolDir, spoolPrefix, onPart } = options;
  if (!Number.isSafeInteger(partBytes) || partBytes < 1024) {
    throw new Error('Part size must be at least 1024 bytes');
  }
  await fs.mkdir(spoolDir, { recursive: true, mode: 0o700 });

  const skip = (rel: string, reason: string) => options.onSkip?.(rel || '.', reason);
  const hash = createHash('sha256');
  let total = 0;
  // A holder object: the open part is created and closed inside callbacks,
  // which plain `let` narrowing cannot follow.
  const state: { partNumber: number; current: OpenPart | null } = { partNumber: 0, current: null };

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

  let part = await openPart();
  try {
    const stream = tar.c(
      {
        gzip: true,
        cwd: root,
        portable: true,
        follow: false,
        // On the create path node-tar passes an fs.Stats (lstat, since follow is off).
        filter: (entryPath: string, entry: fsSync.Stats | tar.ReadEntry) => {
          const stat = entry as fsSync.Stats;
          const rel = relativeEntryPath(entryPath);
          if (rel === '') return true;
          const full = path.join(root, rel);
          if (stat.isDirectory()) {
            try {
              fsSync.accessSync(full, fsSync.constants.R_OK | fsSync.constants.X_OK);
              return true;
            } catch {
              skip(rel, 'folder cannot be read');
              return false;
            }
          }
          if (stat.isSymbolicLink()) {
            let target: string;
            try {
              target = fsSync.readlinkSync(full);
            } catch {
              skip(rel, 'link cannot be read');
              return false;
            }
            if (!symlinkStaysInside(rel, target)) {
              skip(rel, 'link points outside the folder');
              return false;
            }
            return true;
          }
          if (stat.isFile()) {
            try {
              fsSync.accessSync(full, fsSync.constants.R_OK);
              return true;
            } catch {
              skip(rel, 'file cannot be read');
              return false;
            }
          }
          skip(rel, 'not a regular file, folder, or link');
          return false;
        },
      },
      ['.']
    );

    for await (const raw of stream) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      hash.update(chunk);
      total += chunk.byteLength;
      options.onProgress?.(total);
      let offset = 0;
      while (offset < chunk.byteLength) {
        if (part.bytes >= partBytes) {
          await closePart();
          part = await openPart();
        }
        const room = partBytes - part.bytes;
        const piece = chunk.subarray(offset, offset + room);
        await part.handle.write(piece);
        part.bytes += piece.byteLength;
        offset += piece.byteLength;
      }
    }
    await closePart();
  } finally {
    const leftover = state.current;
    state.current = null;
    if (leftover) {
      await leftover.handle.close().catch(() => {});
      await fs.rm(leftover.file, { force: true }).catch(() => {});
    }
  }

  return {
    plainBytes: total,
    tarSha256: hash.digest('hex'),
    partCount: state.partNumber,
  };
}
