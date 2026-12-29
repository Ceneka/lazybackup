/**
 * Checks made before a Docker volume restore writes anything: every archive
 * member is safe to extract, and nothing already in the volume blocks it.
 */
import { createReadStream } from 'fs';
import { Writable, type Readable } from 'stream';
import { ArchiveNameGuard, type ArchiveNameKind } from '@/lib/backup/archive-names';
import { safeArchivePath } from '@/lib/backup/archive-safety';
import {
  gunzipPass,
  nonClosingIterable,
  normalizeNameBytes,
} from '@/lib/backup/path-stream-restore';
import type { RestoreArtifactInput } from '@/lib/backup/restore-input';
import { shellSingleQuote } from '@/lib/ssh/rsync';
import { tarMembers } from '@/lib/dedup/tar-reader';
import {
  needsOwnerFix,
  resolveVolumeOwnerIds,
  type VolumeOwnerRecord,
} from './volume-owners';

/** Longest member path / link target accepted (PATH_MAX is 4 KiB). */
const MAX_MEMBER_PATH_BYTES = 64 * 1024;
const MAX_SHOWN = 10;

const VOLUME_MEMBER_KINDS: Record<string, ArchiveNameKind> = {
  '0': 'file',
  '7': 'file',
  '1': 'hardlink',
  '2': 'symlink',
  '5': 'dir',
  // Volumes are extracted as root, which can recreate devices and FIFOs.
  '3': 'other',
  '4': 'other',
  '6': 'other',
};

export type VolumeArchiveScanOptions = {
  /**
   * Called for every safe member whose effective uid or gid exceeds what
   * BusyBox tar can extract (0xFFFFFF). Records arrive in archive order.
   */
  onOwnerRecord?: (record: VolumeOwnerRecord) => void | Promise<void>;
};

/**
 * Read one full pass of a volume archive and check every member in small,
 * bounded memory. A symlink may point anywhere: the container that uses the
 * volume resolves it. In exchange no member may be written through an archived
 * symlink, and names and hard links must stay inside the volume.
 */
export async function scanVolumeArchive(
  input: RestoreArtifactInput | Readable,
  signal?: AbortSignal,
  options: VolumeArchiveScanOptions = {}
): Promise<ArchiveNameGuard> {
  signal?.throwIfAborted();
  const source =
    'kind' in input
      ? input.kind === 'file'
        ? createReadStream(input.path)
        : input.open(signal)
      : input;
  const { gunzipped, destroy } = gunzipPass(source, signal);
  const reader = nonClosingIterable(gunzipped);
  const names = new ArchiveNameGuard();
  let sawMarker = false;
  try {
    for await (const { header } of tarMembers(reader.iterable, {
      ignoreZeros: true,
      onEnd: (reason) => {
        sawMarker = reason === 'marker';
      },
    })) {
      signal?.throwIfAborted();
      let kind = VOLUME_MEMBER_KINDS[header.typeflag];
      if (!kind || header.sparse) {
        throw new Error(`Unsafe tar member "${header.name}": unsupported type`);
      }
      if (header.typeflag === '0' && header.name.endsWith('/')) kind = 'dir';
      if (header.paxOverrides) {
        // BusyBox tar extracts volumes and ignores these records, so it would
        // write names (or sizes) other than the ones checked here.
        throw new Error(`Unsafe tar member "${header.name}": its name or size is only in a pax header`);
      }
      if (header.nameBytes.length > MAX_MEMBER_PATH_BYTES) {
        throw new Error(`Unsafe tar member: name is ${header.nameBytes.length} bytes`);
      }
      safeArchivePath(header.name, 'member');
      const name = normalizeNameBytes(header.nameBytes);
      if (kind === 'symlink' || kind === 'hardlink') {
        const bytes = header.linknameBytes.length;
        if (bytes === 0 || bytes > MAX_MEMBER_PATH_BYTES) {
          throw new Error(
            `Unsafe tar ${kind} "${header.name}": target is ${bytes === 0 ? 'missing' : `${bytes} bytes`}`
          );
        }
      }
      const owner = resolveVolumeOwnerIds(header);
      if (name.length === 0) {
        if (kind !== 'dir') throw new Error('Unsafe tar member: the volume root is not a folder');
        if (options.onOwnerRecord && needsOwnerFix(owner.uid, owner.gid)) {
          signal?.throwIfAborted();
          await options.onOwnerRecord({
            uid: owner.uid,
            gid: owner.gid,
            mode: header.mode,
            kind,
            pathBytes: name,
          });
        }
        continue;
      }
      if (kind === 'hardlink') safeArchivePath(header.linkname, 'hardlink target');
      names.add({
        kind,
        name,
        display: header.name,
        link: kind === 'hardlink' ? normalizeNameBytes(header.linknameBytes) : undefined,
        linkDisplay: header.linkname,
      });
      if (options.onOwnerRecord && needsOwnerFix(owner.uid, owner.gid)) {
        signal?.throwIfAborted();
        await options.onOwnerRecord({
          uid: owner.uid,
          gid: owner.gid,
          mode: header.mode,
          kind,
          pathBytes: name,
        });
      }
    }
    if (!sawMarker) throw new Error('archive has no end-of-archive marker (truncated?)');
    await reader.drain();
    return names;
  } catch (error) {
    destroy();
    throw error;
  }
}

const VOLUME_FOUND = 'LB_VOLUME_FOUND';
const VOLUME_USER = 'LB_VOLUME_USER ';

/** Prints whether the volume exists and which running containers use it. */
export function buildVolumeStateCommand(volumeName: string): string {
  const name = shellSingleQuote(volumeName);
  return (
    `docker volume inspect ${name} >/dev/null 2>&1 || exit 0; echo ${VOLUME_FOUND}; ` +
    `docker ps --filter volume=${name} --format '${VOLUME_USER}{{.Names}}'`
  );
}

export function parseVolumeState(stdout: string): { exists: boolean; usedBy: string[] } {
  const lines = stdout.split(/\r?\n/);
  return {
    exists: lines.includes(VOLUME_FOUND),
    usedBy: lines
      .filter((line) => line.startsWith(VOLUME_USER))
      .map((line) => line.slice(VOLUME_USER.length).trim())
      .filter(Boolean),
  };
}

/** NUL-separated folders of the volume, an empty record, then everything else. */
export const LIST_VOLUME_SCRIPT =
  "cd /data && find . -type d -print0 && printf '\\0' && find . ! -type d -print0";

/** Compares a `LIST_VOLUME_SCRIPT` listing with the archive as it streams in. */
export class VolumeConflictSink extends Writable {
  count = 0;
  readonly shown: string[] = [];
  private pending: Buffer = Buffer.alloc(0);
  private listingDirs = true;

  constructor(private readonly names: ArchiveNameGuard) {
    super();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void): void {
    const bytes = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
    let start = 0;
    for (;;) {
      const end = bytes.indexOf(0, start);
      if (end < 0) break;
      if (end === start) this.listingDirs = false;
      else this.check(normalizeNameBytes(bytes.subarray(start, end)));
      start = end + 1;
    }
    this.pending = Buffer.from(bytes.subarray(start));
    callback();
  }

  private check(name: Buffer): void {
    if (name.length === 0) return;
    const archived = this.names.kindOf(name);
    if (!archived || (archived === 'dir') === this.listingDirs) return;
    this.count += 1;
    if (this.shown.length < MAX_SHOWN) {
      const what = this.listingDirs
        ? 'a folder in the volume, a file or link in the backup'
        : 'a file or link in the volume, a folder in the backup';
      this.shown.push(`${JSON.stringify(name.toString('utf8'))} (${what})`);
    }
  }
}

export function volumeConflictMessage(volumeName: string, conflicts: VolumeConflictSink): string {
  const more = conflicts.count - conflicts.shown.length;
  return (
    `volume ${volumeName} already holds ${conflicts.count} path(s) the backup cannot replace: ` +
    `${conflicts.shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}. ` +
    'Nothing was changed. Remove them from the volume, or restore into a new volume.'
  );
}
