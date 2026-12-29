/**
 * BusyBox tar (the alpine helper that extracts Docker volumes) keeps only the
 * low 24 bits of a uid/gid: 1000660000 is extracted as 10804256. The full id
 * is still in the archive (base-256/pax, or the decimal uname/gname BusyBox
 * writes when packing a large id), so the host records every member whose
 * effective id exceeds 0xFFFFFF while it scans the archive, then a second
 * alpine helper applies the exact owner (+ setuid/setgid mode, which chown
 * clears) after extraction.
 *
 * Records are streamed to a 0600 temp file on the host (millions of entries
 * must never sit in memory) and then streamed, grouped by owner, to the second
 * helper's stdin as line-based `C`/`M` chunks whose path lists are base64 of
 * NUL-terminated relative paths (safe for spaces, newlines and leading `-`).
 */
import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import type { ArchiveNameKind } from '@/lib/backup/archive-names';

/** Largest uid/gid BusyBox tar preserves (the next value wraps at 24 bits). */
export const BUSYBOX_OWNER_ID_LIMIT = 0xffffff;

const RECORD_WRITE_BUFFER_BYTES = 64 * 1024;
const PROTOCOL_CHUNK_BYTES = 32 * 1024;

export type VolumeOwnerRecord = {
  uid: number;
  gid: number;
  /** Permission bits (0o7777) from the tar header. */
  mode: number;
  kind: ArchiveNameKind;
  /** Normalized member path relative to the volume root (empty = root). */
  pathBytes: Buffer;
};

export function needsOwnerFix(uid: number, gid: number): boolean {
  return uid > BUSYBOX_OWNER_ID_LIMIT || gid > BUSYBOX_OWNER_ID_LIMIT;
}

/**
 * Effective uid/gid a member should have. Besides octal/base-256/pax numeric
 * fields (already in `uid`/`gid`), BusyBox tar *packs* a large id by writing
 * only its low 24 bits in the numeric field and the full decimal id in the
 * uname/gname field when no account matches. Recover that value only when it
 * agrees with the truncated numeric field.
 */
export function resolveVolumeOwnerIds(header: {
  uid: number;
  gid: number;
  uname: string;
  gname: string;
}): { uid: number; gid: number } {
  const fromName = (id: number, name: string): number => {
    if (id > BUSYBOX_OWNER_ID_LIMIT) return id;
    if (!/^\d+$/.test(name)) return id;
    const value = Number(name);
    if (!Number.isSafeInteger(value) || value <= BUSYBOX_OWNER_ID_LIMIT) return id;
    return value % (BUSYBOX_OWNER_ID_LIMIT + 1) === id ? value : id;
  };
  return {
    uid: fromName(header.uid, header.uname),
    gid: fromName(header.gid, header.gname),
  };
}

function kindCode(kind: ArchiveNameKind): string {
  switch (kind) {
    case 'file':
      return 'f';
    case 'dir':
      return 'd';
    case 'symlink':
      return 'l';
    case 'hardlink':
      return 'h';
    default:
      return 'o';
  }
}

function kindFromCode(code: string): ArchiveNameKind {
  switch (code) {
    case 'f':
      return 'file';
    case 'd':
      return 'dir';
    case 'l':
      return 'symlink';
    case 'h':
      return 'hardlink';
    default:
      return 'other';
  }
}

/** Path used by the second helper, relative to /data (`.` prefix, root `./`). */
function volumeRelativePath(pathBytes: Buffer): Buffer {
  return pathBytes.length === 0
    ? Buffer.from('./')
    : Buffer.concat([Buffer.from('./'), pathBytes]);
}

export function serializeVolumeOwnerRecord(record: VolumeOwnerRecord): string {
  return [
    String(record.uid),
    String(record.gid),
    (record.mode & 0o7777).toString(8),
    kindCode(record.kind),
    volumeRelativePath(record.pathBytes).toString('base64'),
  ].join(' ') + '\n';
}

type ParsedOwnerRecord = {
  uid: number;
  gid: number;
  mode: number;
  kind: ArchiveNameKind;
  pathBytes: Buffer;
};

function parseOwnerRecordLine(line: string): ParsedOwnerRecord {
  const fields = line.split(' ');
  if (fields.length !== 5) throw new Error('Corrupt temporary ownership record');
  const [uidText, gidText, modeText, kindText, pathB64] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const uid = Number(uidText);
  const gid = Number(gidText);
  if (
    !Number.isSafeInteger(uid) ||
    uid < 0 ||
    !Number.isSafeInteger(gid) ||
    gid < 0 ||
    !/^[0-7]+$/.test(modeText)
  ) {
    throw new Error('Corrupt temporary ownership record');
  }
  return {
    uid,
    gid,
    mode: parseInt(modeText, 8),
    kind: kindFromCode(kindText),
    pathBytes: Buffer.from(pathB64, 'base64'),
  };
}

/** Streams large-owner records to a 0600 temp file and later to the helper protocol. */
export class VolumeOwnerRecords {
  private handle: FileHandle | null = null;
  private tempPath: string | null = null;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private readonly owners = new Map<string, { uid: number; gid: number }>();
  private recordCount = 0;

  get count(): number {
    return this.recordCount;
  }

  /** Host temp file (null until the first large-owner member is recorded). */
  get filePath(): string | null {
    return this.tempPath;
  }

  async add(record: VolumeOwnerRecord): Promise<void> {
    if (!needsOwnerFix(record.uid, record.gid)) return;
    if (!this.handle) await this.openTempFile();
    const line = serializeVolumeOwnerRecord(record);
    this.owners.set(`${record.uid}:${record.gid}`, { uid: record.uid, gid: record.gid });
    this.recordCount += 1;
    this.pending.push(Buffer.from(line, 'utf8'));
    this.pendingBytes += Buffer.byteLength(line);
    if (this.pendingBytes >= RECORD_WRITE_BUFFER_BYTES) await this.flush();
  }

  private async openTempFile(): Promise<void> {
    const dir = os.tmpdir();
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = path.join(
        dir,
        `lazybackup-volume-owners-${randomBytes(8).toString('hex')}`
      );
      try {
        const handle = await fs.open(candidate, 'wx', 0o600);
        await handle.chmod(0o600).catch(() => {});
        this.handle = handle;
        this.tempPath = candidate;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') continue;
        throw error;
      }
    }
    throw new Error('Could not create a temporary ownership record file');
  }

  private async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const handle = this.handle;
    if (!handle) throw new Error('The ownership record file is not open');
    const data = Buffer.concat(this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    let offset = 0;
    while (offset < data.length) {
      const { bytesWritten } = await handle.write(data, offset, data.length - offset);
      if (bytesWritten <= 0) {
        throw new Error('Could not write the temporary ownership record file');
      }
      offset += bytesWritten;
    }
  }

  /** Flush and close the temp file after the archive scan succeeded. */
  async finishWriting(): Promise<void> {
    if (!this.handle) return;
    await this.flush();
    const handle = this.handle;
    await handle.close();
    this.handle = null;
  }

  /** Close and remove the temp file. Safe to call more than once. */
  async dispose(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    this.pending = [];
    this.pendingBytes = 0;
    if (handle) await handle.close().catch(() => {});
    const file = this.tempPath;
    this.tempPath = null;
    if (file) await fs.rm(file, { force: true }).catch(() => {});
  }

  /**
   * Protocol consumed by {@link buildDockerVolumeOwnerFixScript}: owner groups
   * are emitted in first-seen order, each with `C` (chown -h uid:gid) chunks
   * followed by `M` (chmod mode) chunks for its setuid/setgid non-symlinks.
   */
  protocolStream(signal?: AbortSignal): Readable {
    const filePath = this.tempPath;
    if (!filePath || this.recordCount === 0) {
      throw new Error('There are no ownership records to apply');
    }
    if (this.handle) throw new Error('The ownership record file is still open');
    const owners = [...this.owners.values()];
    return Readable.from(this.generateProtocol(filePath, owners, signal));
  }

  private async *generateProtocol(
    filePath: string,
    owners: ReadonlyArray<{ uid: number; gid: number }>,
    signal?: AbortSignal
  ): AsyncGenerator<Buffer, void, void> {
    const nul = Buffer.from([0]);
    for (const owner of owners) {
      signal?.throwIfAborted();
      let chunkPaths: Buffer[] = [];
      let chunkBytes = 0;
      let chunkModes = new Map<number, Buffer[]>();
      const takeChunk = (): Buffer[] => {
        if (chunkPaths.length === 0) return [];
        const lines: Buffer[] = [];
        const paths = Buffer.concat(chunkPaths);
        lines.push(
          Buffer.from(
            `C ${owner.uid} ${owner.gid} ${paths.toString('base64')}\n`,
            'utf8'
          )
        );
        for (const [mode, modePaths] of chunkModes) {
          if (modePaths.length === 0) continue;
          const joined = Buffer.concat(modePaths);
          lines.push(
            Buffer.from(`M ${mode.toString(8)} - ${joined.toString('base64')}\n`, 'utf8')
          );
        }
        chunkPaths = [];
        chunkBytes = 0;
        chunkModes = new Map();
        return lines;
      };
      const handleLine = (line: string): Buffer[] => {
        if (line.length === 0) return [];
        const parsed = parseOwnerRecordLine(line);
        if (parsed.uid !== owner.uid || parsed.gid !== owner.gid) return [];
        const entry = Buffer.concat([parsed.pathBytes, nul]);
        const out: Buffer[] = [];
        if (chunkPaths.length > 0 && chunkBytes + entry.length > PROTOCOL_CHUNK_BYTES) {
          out.push(...takeChunk());
        }
        chunkPaths.push(entry);
        chunkBytes += entry.length;
        if (parsed.kind !== 'symlink' && (parsed.mode & 0o6000) !== 0) {
          let list = chunkModes.get(parsed.mode);
          if (!list) {
            list = [];
            chunkModes.set(parsed.mode, list);
          }
          list.push(entry);
        }
        return out;
      };

      let partial = '';
      for await (const chunk of createReadStream(filePath, { encoding: 'utf8' })) {
        signal?.throwIfAborted();
        partial += chunk;
        let newline = partial.indexOf('\n');
        while (newline >= 0) {
          const line = partial.slice(0, newline);
          partial = partial.slice(newline + 1);
          const out = handleLine(line);
          if (out.length > 0) for (const buffer of out) yield buffer;
          newline = partial.indexOf('\n');
        }
      }
      signal?.throwIfAborted();
      if (partial.length > 0) {
        const out = handleLine(partial);
        if (out.length > 0) for (const buffer of out) yield buffer;
      }
      const tail = takeChunk();
      if (tail.length > 0) for (const buffer of tail) yield buffer;
    }
  }
}

/**
 * POSIX sh script run inside the alpine helper: reads `C uid gid <base64>`
 * (NUL-separated relative paths to chown -h) and `M mode <base64>` (paths to
 * chmod, never symlinks) from stdin, with the volume mounted at /data and as
 * working directory.
 */
export function buildDockerVolumeOwnerFixScript(): string {
  return [
    'set -eu',
    'exec 3<&0',
    'while read -r op a b payload <&3; do',
    '  [ -n "${op:-}" ] || continue',
    '  case "$op" in',
    '    C)',
    `      printf '%s' "$payload" | base64 -d | xargs -0 chown -h "$a:$b" -- || {`,
    '        echo "chown $a:$b failed" >&2',
    '        exit 1',
    '      }',
    '      ;;',
    '    M)',
    `      printf '%s' "$payload" | base64 -d | xargs -0 chmod "$a" -- || {`,
    '        echo "chmod $a failed" >&2',
    '        exit 1',
    '      }',
    '      ;;',
    '    *)',
    '      echo "unexpected ownership record: $op" >&2',
    '      exit 1',
    '      ;;',
    '  esac',
    'done',
    'exec 3<&-',
  ].join('\n');
}
