import path from 'path';
import { createReadStream } from 'fs';
import { createGunzip } from 'zlib';
import { extract, type Header } from 'tar-stream';

const MAX_ARCHIVE_MEMBERS = 500_000;
const MAX_MEMBER_METADATA_BYTES = 20 * 1024 * 1024;

export type TarMember = {
  type: string;
  name: string;
  linkTarget?: string;
  /** Declared data size in bytes (0 when the header has none). */
  size?: number;
};

/** The archive's declared contents exceed the caller's size budget. */
export class TarContentLimitError extends Error {
  constructor() {
    super('Unsafe tar archive: content larger than allowed');
    this.name = 'TarContentLimitError';
  }
}

export function safeArchivePath(raw: string, label: string): string {
  // A backslash is an ordinary character in a POSIX file name.
  if (!raw || raw.includes('\0')) {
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

function tarMemberType(type: Header['type']): string {
  if (type === 'file' || type === 'contiguous-file') return '-';
  if (type === 'directory') return 'd';
  if (type === 'symlink') return 'l';
  if (type === 'link') return 'h';
  return type ?? 'unknown';
}

/**
 * List every member in memory (capped). Only for small archives such as
 * instance backups; restores use the streaming scans instead.
 */
export async function readTarGzMembers(
  archivePath: string,
  options?: { signal?: AbortSignal; maxTotalBytes?: number }
): Promise<TarMember[]> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const members: TarMember[] = [];
    let metadataBytes = 0;
    let contentBytes = 0;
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
      const size = typeof header.size === 'number' && header.size > 0 ? header.size : 0;
      const member: TarMember = {
        type: tarMemberType(header.type),
        name: header.name,
        linkTarget: header.linkname ?? undefined,
        size,
      };
      members.push(member);
      metadataBytes += Buffer.byteLength(member.name);
      if (member.linkTarget) metadataBytes += Buffer.byteLength(member.linkTarget);
      contentBytes += size;
      if (
        (options?.maxTotalBytes != null && contentBytes > options.maxTotalBytes) ||
        members.length > MAX_ARCHIVE_MEMBERS ||
        metadataBytes > MAX_MEMBER_METADATA_BYTES
      ) {
        const error =
          options?.maxTotalBytes != null && contentBytes > options.maxTotalBytes
            ? new TarContentLimitError()
            : new Error('Unsafe tar archive: member metadata limit exceeded');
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
      source.destroy();
      gunzip.destroy();
      parser.destroy();
      resolve(members);
    });

    source.pipe(gunzip).pipe(parser);
  });
}
