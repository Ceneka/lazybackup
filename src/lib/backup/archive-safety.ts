import path from 'path';
import { createReadStream } from 'fs';
import { createGunzip } from 'zlib';
import type { Readable } from 'stream';
import { extract, type Header } from 'tar-stream';

const MAX_ARCHIVE_MEMBERS = 500_000;
const MAX_MEMBER_METADATA_BYTES = 20 * 1024 * 1024;

export type TarMember = {
  type: string;
  name: string;
  linkTarget?: string;
};

export function safeArchivePath(raw: string, label: string): string {
  if (!raw || raw.includes('\0') || raw.includes('\\')) {
    throw new Error(`Unsafe tar ${label}: invalid path encoding`);
  }
  if (path.posix.isAbsolute(raw)) {
    throw new Error(`Unsafe tar ${label}: absolute path "${raw}"`);
  }
  const normalized = path.posix.normalize(raw.replace(/^\.\//, ''));
  if (
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.split('/').includes('..')
  ) {
    throw new Error(`Unsafe tar ${label}: path traversal "${raw}"`);
  }
  return normalized;
}

/**
 * Validate archive members, returning symlinks whose target escapes the extracted tree.
 *
 * With `allowExternalSymlinks`, those symlinks are reported instead of throwing: extraction
 * itself is safe (GNU tar refuses to write through a symlink it just created), and the
 * caller removes them from the extracted tree. This keeps encrypted/archived path restores
 * working for trees that legitimately contain absolute symlinks (the backup side packs
 * them with plain `tar`; the plain-rsync backup path drops them with `--safe-links`).
 */
export function validateTarMembers(
  members: TarMember[],
  options?: { allowExternalSymlinks?: boolean }
): TarMember[] {
  const names = new Set<string>();
  const externalSymlinks: TarMember[] = [];
  for (const member of members) {
    if (!['-', 'd', 'l', 'h'].includes(member.type)) {
      throw new Error(`Unsafe tar member "${member.name}": unsupported type`);
    }
    const name = safeArchivePath(member.name, 'member');
    if (name === '.') continue;
    names.add(name.replace(/\/+$/, ''));

    if (member.type === 'l') {
      if (member.linkTarget == null) {
        throw new Error(`Unsafe tar symlink "${member.name}": target is missing`);
      }
      const target = member.linkTarget;
      if (path.posix.isAbsolute(target)) {
        if (options?.allowExternalSymlinks) {
          externalSymlinks.push(member);
          continue;
        }
        throw new Error(`Unsafe tar symlink "${member.name}": absolute target`);
      }
      try {
        safeArchivePath(path.posix.join(path.posix.dirname(name), target), 'symlink target');
      } catch (error) {
        if (options?.allowExternalSymlinks) {
          externalSymlinks.push(member);
          continue;
        }
        throw error;
      }
    } else if (member.type === 'h') {
      if (member.linkTarget == null) {
        throw new Error(`Unsafe tar hardlink "${member.name}": target is missing`);
      }
      safeArchivePath(member.linkTarget, 'hardlink target');
    }
  }

  // A member nested under a symlink member (e.g. `d -> /etc` then `d/passwd`)
  // would be written through the link by a tar that follows symlinks (BusyBox).
  // Real archives never contain this: tar does not descend into symlinks.
  const symlinkNames = new Set(
    members
      .filter((member) => member.type === 'l')
      .map((member) => safeArchivePath(member.name, 'member').replace(/\/+$/, ''))
  );
  if (symlinkNames.size > 0) {
    for (const member of members) {
      const name = safeArchivePath(member.name, 'member').replace(/\/+$/, '');
      const parts = name.split('/');
      for (let i = 1; i < parts.length; i++) {
        if (symlinkNames.has(parts.slice(0, i).join('/'))) {
          throw new Error(`Unsafe tar member "${member.name}": path goes through a symlink`);
        }
      }
    }
  }

  for (const member of members) {
    if (member.type !== 'h' || member.linkTarget == null) continue;
    const target = safeArchivePath(member.linkTarget, 'hardlink target').replace(/\/+$/, '');
    if (!names.has(target)) {
      throw new Error(
        `Unsafe tar hardlink "${member.name}": target "${member.linkTarget}" is not in archive`
      );
    }
  }

  return externalSymlinks;
}

function tarMemberType(type: Header['type']): string {
  if (type === 'file' || type === 'contiguous-file') return '-';
  if (type === 'directory') return 'd';
  if (type === 'symlink') return 'l';
  if (type === 'link') return 'h';
  return type ?? 'unknown';
}

/**
 * Cap per member path/link target. Real member names are far below this
 * (Linux PATH_MAX is 4 KiB); it only stops a malicious pax header from
 * allocating an unbounded string.
 */
const MAX_STREAMED_MEMBER_PATH_BYTES = 64 * 1024;

function validateStreamedHeader(header: Header): void {
  const nameBytes = Buffer.byteLength(header.name ?? '');
  if (!header.name || nameBytes > MAX_STREAMED_MEMBER_PATH_BYTES) {
    throw new Error(
      `Unsafe tar member: name is ${header.name ? `${nameBytes} bytes` : 'missing'} (limit ${MAX_STREAMED_MEMBER_PATH_BYTES})`
    );
  }
  // Same rules as validateTarMembers: no absolute paths, no `..` segments,
  // no NUL/backslash encoding tricks.
  const name = safeArchivePath(header.name, 'member');

  if (header.type !== 'symlink' && header.type !== 'link') return;
  const kind = header.type === 'symlink' ? 'symlink' : 'hardlink';
  const target = header.linkname;
  const targetBytes = Buffer.byteLength(target ?? '');
  if (!target || targetBytes > MAX_STREAMED_MEMBER_PATH_BYTES) {
    throw new Error(
      `Unsafe tar ${kind} "${header.name}": target is ${target ? `${targetBytes} bytes` : 'missing'}`
    );
  }
  if (path.posix.isAbsolute(target)) {
    throw new Error(`Unsafe tar ${kind} "${header.name}": absolute target`);
  }
  if (header.type === 'symlink') {
    // Relative to the member's directory, so `app/link -> ../../outside`
    // escapes the root even though the target itself has no leading '/'.
    safeArchivePath(path.posix.join(path.posix.dirname(name), target), 'symlink target');
  } else {
    safeArchivePath(target, 'hardlink target');
  }
}

/**
 * Streaming archive validation for archives too large to list in memory
 * (Docker volume restores routinely exceed 500 000 members). Applies the same
 * path and link-target rules as {@link validateTarMembers} one member at a
 * time: no member list and no count limit, only a per-member path cap.
 */
export async function assertSafeTarGzArchiveStreaming(
  archive: string | Readable,
  options?: { signal?: AbortSignal }
): Promise<void> {
  const signal = options?.signal;
  if (signal?.aborted) {
    if (typeof archive !== 'string') archive.destroy();
    signal.throwIfAborted();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    // A Readable (deduplicated artifact pass) is consumed to its end, so its
    // own integrity checks complete before this resolves.
    const source = typeof archive === 'string' ? createReadStream(archive) : archive;
    const gunzip = createGunzip();
    const parser = extract();

    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      source.destroy();
      gunzip.destroy();
      parser.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    onAbort = () => {
      fail(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    source.on('error', fail);
    gunzip.on('error', fail);
    parser.on('error', fail);
    parser.on('entry', (header, stream, next) => {
      if (settled) return;
      try {
        validateStreamedHeader(header);
      } catch (error) {
        stream.on('error', () => {});
        stream.resume();
        fail(error);
        return;
      }
      stream.on('error', fail);
      stream.on('end', next);
      stream.resume();
    });
    parser.on('finish', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    });

    source.pipe(gunzip).pipe(parser);
  });
}

export async function readTarGzMembers(
  archivePath: string,
  options?: { signal?: AbortSignal }
): Promise<TarMember[]> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const members: TarMember[] = [];
    let metadataBytes = 0;
    let settled = false;
    const source = createReadStream(archivePath);
    const gunzip = createGunzip();
    const parser = extract();

    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      source.destroy();
      gunzip.destroy();
      parser.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    onAbort = () => {
      fail(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    source.on('error', fail);
    gunzip.on('error', fail);
    parser.on('error', fail);
    parser.on('entry', (header, stream, next) => {
      if (settled) return;
      const member: TarMember = {
        type: tarMemberType(header.type),
        name: header.name,
        linkTarget: header.linkname ?? undefined,
      };
      members.push(member);
      metadataBytes += Buffer.byteLength(member.name);
      if (member.linkTarget) metadataBytes += Buffer.byteLength(member.linkTarget);
      if (
        members.length > MAX_ARCHIVE_MEMBERS ||
        metadataBytes > MAX_MEMBER_METADATA_BYTES
      ) {
        const error = new Error('Unsafe tar archive: member metadata limit exceeded');
        stream.destroy(error);
        next(error);
        fail(error);
        return;
      }
      stream.on('error', fail);
      stream.on('end', next);
      stream.resume();
    });
    parser.on('finish', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(members);
    });

    source.pipe(gunzip).pipe(parser);
  });
}

export async function assertSafeTarGzArchive(
  archivePath: string,
  options?: { allowExternalSymlinks?: boolean; signal?: AbortSignal }
): Promise<TarMember[]> {
  options?.signal?.throwIfAborted();
  let members: TarMember[];
  try {
    members = await readTarGzMembers(archivePath, { signal: options?.signal });
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to safely inspect tar archive: ${message}`);
  }
  options?.signal?.throwIfAborted();
  return validateTarMembers(members, options);
}
