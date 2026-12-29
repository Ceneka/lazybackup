/**
 * Streamed restore of a deduplicated path backup (`.tar.gz` materialized on
 * the fly from the chunk store), without a temporary archive or extracted
 * tree on this host.
 *
 * Pass 1 ({@link scanPathRestoreArchive}) reads one complete pass: member
 * types, absolute paths, traversal, paths through symlinks and link targets
 * (`archive-names.ts`, any number of members) plus the layout the staged flow derives after extraction (one root
 * folder, one regular file, or a flat tree). Nothing touches the target before
 * it ended cleanly (which also runs the chunk store's final size/content
 * check).
 *
 * Pass 2 opens the input again and re-emits a clean tar
 * ({@link createPathRestoreTarStream}): symlinks escaping the tree are dropped
 * (the staged flow removes them after extraction, and its rsync copy uses
 * `--safe-links`), the root folder is stripped from names and hard-link
 * targets (raw name bytes kept), and every other member keeps the metadata
 * system tar applies (mode, mtime, uid/gid, uname/gname, link targets). The
 * end-of-archive marker is written only after the input ended cleanly; any
 * input error destroys the output with that error. Consumers: system tar on
 * this host, `tar -xzf -` over SSH, or one S3 object per regular file.
 *
 * Commit rule: a target that does not exist yet is extracted into a sibling
 * temp dir and renamed only after tar exited 0 **and** the input pass ended
 * cleanly (tar alone may accept a stream cut at a member boundary); on failure
 * the temp dir is removed. An existing directory is merged in place (like the
 * staged rsync without `--delete`); a failure then leaves it partially
 * restored and the error says so.
 */
import fs from 'fs/promises';
import path from 'path';
import { pipeline, Readable } from 'stream';
import { createGunzip, createGzip } from 'zlib';
import { Upload } from '@aws-sdk/lib-storage';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { tarMembers, type ParsedTarHeader } from '@/lib/dedup/tar-reader';
import {
  buildRawTarHeaderBlocks,
  TAR_BLOCK_SIZE,
  TAR_END_OF_ARCHIVE_BYTES,
} from '@/lib/dedup/tar-writer';
import { ArchiveNameGuard } from './archive-names';
import { safeArchivePath } from './archive-safety';
import { buildFolderModesCommand, ClosedFolders, isClosedFolderMode } from './closed-folders';
import { removeTree } from './remove-tree';
import type { RestoreArtifactStreamInput } from './restore-input';
import { normalizeS3Prefix } from './destination';
import { singleFileS3Key, targetIsDirectoryError } from './single-file-restore';
import {
  streamFileToCommandInput,
  streamFileToRemoteCommand,
  type SshCommandTarget,
} from '@/lib/ssh/stream-command';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';
import type { SshCommandResult, SshExecOptions } from '@/lib/ssh/session';
import { joinS3Key, s3PartSizeFor } from '@/lib/s3';
import { isRestoreError } from './restore-errors';
import {
  captureLocalExistingDirMetadata,
  captureRemoteExistingDirMetadata,
  restoreLocalExistingDirMetadata,
  restoreRemoteExistingDirMetadata,
} from './restore-dir-metadata';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';

/** Per member name/link target cap (same as the streaming safety check). */
const MAX_MEMBER_PATH_BYTES = 64 * 1024;
/** Member name used for a single-file layout inside the temp dir. */
export const SINGLE_FILE_MEMBER_NAME = 'file';
/** Marker in sibling temp dir names (`.<base>.lazybackup-restore-XXXXXX`). */
export const RESTORE_TEMP_MARKER = '.lazybackup-restore-';
/** Prefix of the temp folder a Git mirror restore extracts into (inside the destination). */
export const GIT_MIRROR_TEMP_PREFIX = `.mirror.git${RESTORE_TEMP_MARKER}`;
/** Folder of that temp folder holding the replaced mirror until the swap ends. */
export const GIT_MIRROR_PREVIOUS_DIR = '.previous';
const MAX_WARNING_LINES = 20;

type MemberKind = 'file' | 'dir' | 'symlink' | 'hardlink';

type ClassifiedMember = {
  kind: MemberKind;
  /** UTF-8 display name (as read). */
  display: string;
  /** Normalized name bytes (no `.`/empty segments, no trailing slash); empty for `.`. */
  nameBytes: Buffer;
  /** `nameBytes` as a latin1 string (byte-exact set key). */
  key: string;
  /** Symlink whose target escapes the archive tree (absolute or `..` out). */
  external: boolean;
  /** Symlink: raw target bytes. Hard link: normalized target bytes. */
  linkBytes?: Buffer;
  /** Hard link: normalized target key. */
  linkKey?: string;
};

export type PathRestoreLayout =
  /** One top-level folder: its contents are the restored tree. */
  | { kind: 'root'; rootKey: string; rootName: string }
  /** One top-level regular file: restored to the exact target path. */
  | { kind: 'file'; fileKey: string; fileName: string; size: number }
  /** Several top-level entries (or an empty archive): restored as-is. */
  | { kind: 'flat' };

export type PathRestoreScan = {
  layout: PathRestoreLayout;
  members: number;
  regularFiles: number;
  /** Hard links to files (each becomes another file path when extracted). */
  hardlinkMembers: number;
  /** Data bytes of regular file members. */
  fileBytes: number;
  /** Regular-file bytes plus each hard-link path's target size (extracted tree total). */
  extractedFileBytes: number;
  externalSymlinks: number;
  /** Mode of the restored tree's own folder, when the archive has it. */
  rootMode: number | null;
  /** Archive names of folders their owner cannot write into. */
  closedFolders: ClosedFolders;
  /** All symlink members (external ones included). */
  symlinks: number;
  /** Keys of hard-link targets (small; S3 restores re-read those objects). */
  hardlinkTargets: Set<string>;
};

export function normalizeNameBytes(bytes: Buffer): Buffer {
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i <= bytes.length; i += 1) {
    if (i === bytes.length || bytes[i] === 0x2f) {
      const segment = bytes.subarray(start, i);
      if (segment.length > 0 && !(segment.length === 1 && segment[0] === 0x2e)) {
        if (parts.length > 0) parts.push(Buffer.from('/'));
        parts.push(segment);
      }
      start = i + 1;
    }
  }
  return Buffer.concat(parts);
}

function keyOf(bytes: Buffer): string {
  return bytes.toString('latin1');
}

function bytesOfKey(key: string): Buffer {
  return Buffer.from(key, 'latin1');
}

function memberKind(header: ParsedTarHeader): MemberKind | null {
  if (header.sparse) return null;
  switch (header.typeflag) {
    case '0':
      // Old tars mark directories with a trailing slash on a regular member.
      return header.name.endsWith('/') ? 'dir' : 'file';
    case '7':
      return 'file';
    case '5':
      return 'dir';
    case '2':
      return 'symlink';
    case '1':
      return 'hardlink';
    default:
      return null;
  }
}

/**
 * Per-member rules. Throws for
 * an unsafe member; reports (with `allowExternalSymlinks`) symlinks whose
 * target leaves the archive tree.
 */
function classifyMember(
  header: ParsedTarHeader,
  options: { allowExternalSymlinks: boolean }
): ClassifiedMember {
  const kind = memberKind(header);
  if (!kind) {
    if (header.sparse) {
      throw new Error(
        `Unsafe tar member "${header.name}": sparse members are not supported by streamed restores`
      );
    }
    throw new Error(`Unsafe tar member "${header.name}": unsupported type`);
  }
  if (header.nameBytes.length > MAX_MEMBER_PATH_BYTES) {
    throw new Error(
      `Unsafe tar member: name is ${header.nameBytes.length} bytes (limit ${MAX_MEMBER_PATH_BYTES})`
    );
  }
  const normalizedName = safeArchivePath(header.name, 'member');
  const nameBytes = normalizeNameBytes(header.nameBytes);
  const member: ClassifiedMember = {
    kind,
    display: header.name,
    nameBytes,
    key: keyOf(nameBytes),
    external: false,
  };
  if (normalizedName === '.') return member;

  if (kind === 'symlink' || kind === 'hardlink') {
    const label = kind === 'symlink' ? 'symlink' : 'hardlink';
    if (header.linknameBytes.length === 0) {
      throw new Error(`Unsafe tar ${label} "${header.name}": target is missing`);
    }
    if (header.linknameBytes.length > MAX_MEMBER_PATH_BYTES) {
      throw new Error(
        `Unsafe tar ${label} "${header.name}": target is ${header.linknameBytes.length} bytes`
      );
    }
  }
  if (kind === 'symlink') {
    member.linkBytes = header.linknameBytes;
    const target = header.linkname;
    if (path.posix.isAbsolute(target)) {
      if (!options.allowExternalSymlinks) {
        throw new Error(`Unsafe tar symlink "${header.name}": absolute target`);
      }
      member.external = true;
      return member;
    }
    try {
      safeArchivePath(path.posix.join(path.posix.dirname(normalizedName), target), 'symlink target');
    } catch (error) {
      if (!options.allowExternalSymlinks) throw error;
      member.external = true;
    }
  } else if (kind === 'hardlink') {
    safeArchivePath(header.linkname, 'hardlink target');
    member.linkBytes = normalizeNameBytes(header.linknameBytes);
    member.linkKey = keyOf(member.linkBytes);
  }
  return member;
}

/**
 * rsync `--safe-links` rule (`unsafe_symlink`): absolute or empty targets, or
 * a target whose `..` components climb above the transfer root from the
 * link's directory. `src` is the link's path relative to the restored tree.
 */
export function isRsyncUnsafeSymlink(target: string, src: string): boolean {
  if (!target || target.startsWith('/')) return true;
  let depth = 0;
  const srcParts = src.split('/');
  for (let i = 0; i < srcParts.length - 1; i += 1) {
    const part = srcParts[i]!;
    if (part === '') continue;
    if (part === '..') depth = 0;
    else if (part !== '.') depth += 1;
  }
  if (srcParts[srcParts.length - 1] === '..') depth = 0;
  const targetParts = target.split('/');
  for (let i = 0; i < targetParts.length - 1; i += 1) {
    const part = targetParts[i]!;
    if (part === '') continue;
    if (part === '..') {
      depth -= 1;
      if (depth < 0) return true;
    } else if (part !== '.') {
      depth += 1;
    }
  }
  if (targetParts[targetParts.length - 1] === '..') depth -= 1;
  return depth < 0;
}

/**
 * Iterate a stream without letting the consumer close it: `tarMembers`
 * returns at the end-of-archive marker, and the rest of the pass (padding,
 * plus the chunk store's final check) must still be read to its end.
 */
export function nonClosingIterable(stream: Readable): {
  iterable: AsyncIterable<Buffer>;
  drain: () => Promise<void>;
} {
  const iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  const iterable: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]: () => ({
      next: () => iterator.next(),
      return: async () => ({ done: true as const, value: undefined }),
    }),
  };
  return {
    iterable,
    drain: async () => {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
      }
    },
  };
}

/** gunzip one pass, forwarding source errors and the abort signal. */
export function gunzipPass(source: Readable, signal?: AbortSignal): {
  gunzipped: Readable;
  destroy: (error?: Error) => void;
} {
  const gunzip = createGunzip();
  pipeline(source, gunzip, () => {
    // Errors reach the consumer through the destroyed gunzip stream.
  });
  const onAbort = () => {
    const reason = signal?.reason instanceof Error ? signal.reason : new Error('Aborted');
    source.destroy(reason);
    gunzip.destroy(reason);
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  gunzip.once('close', () => signal?.removeEventListener('abort', onAbort));
  return {
    gunzipped: gunzip,
    destroy: (error) => {
      source.destroy(error);
      gunzip.destroy(error);
    },
  };
}

async function drainData(data: AsyncIterable<Buffer>): Promise<number> {
  let bytes = 0;
  for await (const chunk of data) bytes += chunk.length;
  return bytes;
}

function wrapScanError(error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted || isRestoreError(error)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith('Unsafe tar')) return error instanceof Error ? error : new Error(message);
  return new Error(`Unable to safely inspect tar archive: ${message}`);
}

/**
 * Pass 1: full streaming safety check + layout detection over one complete
 * pass of `source` (read to its end). `allowExternalSymlinks:false` is the
 * strict rule set (Git mirrors); `ignoreZeros` also checks anything after an
 * end-of-archive marker (for consumers that extract the raw bytes).
 */
export async function scanPathRestoreArchive(
  source: Readable,
  options: { allowExternalSymlinks: boolean; ignoreZeros?: boolean; signal?: AbortSignal }
): Promise<PathRestoreScan> {
  const { signal } = options;
  if (signal?.aborted) {
    source.destroy();
    signal.throwIfAborted();
  }
  const { gunzipped, destroy } = gunzipPass(source, signal);
  const reader = nonClosingIterable(gunzipped);
  const names = new ArchiveNameGuard();
  const hardlinkTargets = new Set<string>();
  const top = new Map<string, { children: boolean; kind: MemberKind | null; mode: number | null }>();
  let hardlinkMembers = 0;
  let linkedBytes = 0;
  let members = 0;
  let regularFiles = 0;
  let fileBytes = 0;
  let externalSymlinks = 0;
  let symlinks = 0;
  let flatRootMode: number | null = null;
  const closedFolders = new ClosedFolders();
  let fileSize = 0;
  let completed = false;
  let endReason: 'marker' | 'eof' | null = null;
  try {
    for await (const { header, data } of tarMembers(reader.iterable, {
      ignoreZeros: options.ignoreZeros,
      onEnd: (reason) => {
        endReason = reason;
      },
    })) {
      signal?.throwIfAborted();
      const member = classifyMember(header, {
        allowExternalSymlinks: options.allowExternalSymlinks,
      });
      const size = await drainData(data);
      members += 1;
      if (member.kind === 'file') {
        regularFiles += 1;
        fileBytes += size;
      }
      if (member.key === '') {
        if (member.kind === 'dir') flatRootMode = header.mode;
        continue;
      }
      const linked = names.add({
        kind: member.kind,
        name: member.nameBytes,
        display: member.display,
        size: member.kind === 'file' ? size : 0,
        link: member.kind === 'hardlink' ? member.linkBytes : undefined,
        linkDisplay: header.linkname,
      });
      if (member.kind === 'symlink') symlinks += 1;
      if (member.kind === 'dir' && isClosedFolderMode(header.mode)) {
        closedFolders.push(member.nameBytes, header.mode);
      }
      if (member.kind === 'hardlink') {
        hardlinkTargets.add(member.linkKey!);
        if (!linked.linksToSymlink) hardlinkMembers += 1;
        linkedBytes += linked.linkedSize;
      }
      if (member.external) {
        // The staged flow removes these right after extraction, before it
        // looks at the top-level entries.
        externalSymlinks += 1;
        continue;
      }
      const slash = member.key.indexOf('/');
      const component = slash < 0 ? member.key : member.key.slice(0, slash);
      let entry = top.get(component);
      if (!entry) {
        if (top.size > 1) continue; // already flat; stop tracking
        entry = { children: false, kind: null, mode: null };
        top.set(component, entry);
      }
      if (slash >= 0) entry.children = true;
      else {
        entry.kind = member.kind;
        if (member.kind === 'dir') entry.mode = header.mode;
        if (member.kind === 'file') fileSize = size;
      }
    }
    if (endReason !== 'marker') {
      // Pass 2 commits only after the end marker; an archive without one
      // would look like a stream cut at a member boundary. With ignoreZeros
      // the reader skips zero blocks to EOF and still reports whether one was
      // present.
      throw new Error('archive has no end-of-archive marker (truncated?)');
    }
    // The rest of the pass (record padding, the chunk store's final check).
    await reader.drain();
    completed = true;
  } catch (error) {
    destroy();
    throw wrapScanError(error, signal);
  } finally {
    if (!completed) destroy();
  }

  let layout: PathRestoreLayout = { kind: 'flat' };
  let rootMode = flatRootMode;
  if (top.size === 1) {
    const [component, entry] = [...top.entries()][0]!;
    const display = bytesOfKey(component).toString('utf8');
    if (entry.children || entry.kind === 'dir') {
      layout = { kind: 'root', rootKey: component, rootName: display };
      rootMode = entry.mode;
    } else if (entry.kind === 'file' || entry.kind === 'hardlink') {
      layout = { kind: 'file', fileKey: component, fileName: display, size: fileSize };
    }
  }
  return {
    layout,
    members,
    regularFiles,
    hardlinkMembers,
    fileBytes,
    extractedFileBytes: fileBytes + linkedBytes,
    externalSymlinks,
    rootMode,
    closedFolders,
    symlinks,
    hardlinkTargets,
  };
}

/** How pass 2 treats symlinks that stay inside the archive tree. */
export type SymlinkPolicy =
  /** Filesystem targets: drop links rsync `--safe-links` would skip (relative to the restored tree). */
  | 'rsync-safe'
  /** S3 targets: objects cannot represent symlinks (like `uploadDirectory`). */
  | 'skip';

export type RestoreMember = {
  kind: MemberKind;
  /** Path relative to the restored tree (empty for the tree root). */
  relBytes: Buffer;
  relName: string;
  header: ParsedTarHeader;
  /** Exactly `header.size` bytes for files; must be consumed or is drained. */
  data: AsyncIterable<Buffer>;
  /** Symlink: raw target. Hard link: target relative to the restored tree. */
  linkBytes?: Buffer;
};

export type PathRestorePassState = {
  /** True only once the whole input pass ended cleanly. */
  completed: boolean;
  members: number;
  files: number;
  fileBytes: number;
  warnings: string[];
  droppedSymlinks: number;
};

function newPassState(): PathRestorePassState {
  return {
    completed: false,
    members: 0,
    files: 0,
    fileBytes: 0,
    warnings: [],
    droppedSymlinks: 0,
  };
}

function warn(state: PathRestorePassState, line: string): void {
  if (state.warnings.length < MAX_WARNING_LINES) state.warnings.push(line);
  else if (state.warnings.length === MAX_WARNING_LINES) {
    state.warnings.push('… (further warnings omitted)');
  }
}

/** Map an archive key to the restored tree (null = not part of the tree). */
function mapKey(layout: PathRestoreLayout, key: string): string | null {
  if (layout.kind === 'flat') return key;
  if (layout.kind === 'root') {
    if (key === layout.rootKey) return '';
    if (key.startsWith(`${layout.rootKey}/`)) return key.slice(layout.rootKey.length + 1);
    return null;
  }
  return key === layout.fileKey ? SINGLE_FILE_MEMBER_NAME : null;
}

/**
 * Pass 2 core: members of one pass mapped onto the restored tree (root
 * stripped, external/unsafe symlinks dropped). Completes only after the
 * input ended cleanly (`state.completed`).
 */
export async function* pathRestoreMembers(
  source: Readable,
  options: {
    layout: PathRestoreLayout;
    symlinks: SymlinkPolicy;
    state: PathRestorePassState;
    signal?: AbortSignal;
  }
): AsyncGenerator<RestoreMember, void, void> {
  const { layout, state, signal } = options;
  if (signal?.aborted) {
    source.destroy();
    signal.throwIfAborted();
  }
  const { gunzipped, destroy } = gunzipPass(source, signal);
  const reader = nonClosingIterable(gunzipped);
  const droppedKeys = new Set<string>();
  let finished = false;
  let endReason: 'marker' | 'eof' | null = null;
  try {
    for await (const { header, data } of tarMembers(reader.iterable, {
      onEnd: (reason) => {
        endReason = reason;
      },
    })) {
      signal?.throwIfAborted();
      const member = classifyMember(header, { allowExternalSymlinks: true });
      state.members += 1;
      if (member.key === '') {
        // `./`: the tree root itself in a flat layout; otherwise (or as a
        // non-directory, which tar could not extract) not part of the tree.
        if (layout.kind !== 'flat' || member.kind !== 'dir') continue;
      }
      const relKey = member.key === '' ? '' : mapKey(layout, member.key);
      if (relKey === null) {
        throw new Error(
          `Archive member "${member.display}" is outside the restored tree (the archive changed between passes)`
        );
      }
      const relBytes = bytesOfKey(relKey);
      const relName = relBytes.toString('utf8');
      if (member.kind === 'symlink') {
        const target = member.linkBytes!;
        let reason: string | null = null;
        if (member.external) reason = 'points outside the backup';
        else if (options.symlinks === 'skip') reason = 'S3 cannot store symlinks';
        else if (isRsyncUnsafeSymlink(keyOf(target), relKey)) reason = 'points outside the restored tree';
        if (reason) {
          droppedKeys.add(member.key);
          state.droppedSymlinks += 1;
          if (options.symlinks !== 'skip' || member.external) {
            warn(state, `Skipping symlink ${relName || '.'} -> ${target.toString('utf8')} (${reason})`);
          }
          continue;
        }
        yield { kind: 'symlink', relBytes, relName, header, data, linkBytes: target };
        continue;
      }
      if (member.kind === 'hardlink') {
        const linkKey = member.linkKey!;
        const mapped = droppedKeys.has(linkKey) ? null : mapKey(layout, linkKey);
        if (mapped === null || mapped === '') {
          droppedKeys.add(member.key);
          warn(state, `Skipping hard link ${relName} -> ${header.linkname} (target not restored)`);
          continue;
        }
        yield {
          kind: 'hardlink',
          relBytes,
          relName,
          header,
          data,
          linkBytes: bytesOfKey(mapped),
        };
        continue;
      }
      if (member.kind === 'file') {
        state.files += 1;
        state.fileBytes += header.size;
      }
      yield { kind: member.kind, relBytes, relName, header, data };
    }
    if (endReason !== 'marker') {
      throw new Error('Archive stream ended without its end-of-archive marker; nothing was committed');
    }
    await reader.drain();
    state.completed = true;
    finished = true;
  } finally {
    if (!finished) destroy();
  }
}

function paxRecordsFor(header: ParsedTarHeader): Array<[string, string]> {
  const records: Array<[string, string]> = [];
  if (header.paxMtime && header.paxMtime.includes('.')) records.push(['mtime', header.paxMtime]);
  if (header.paxAtime) records.push(['atime', header.paxAtime]);
  return records;
}

export type PathRestoreMemberBlocksInput = Pick<
  RestoreMember,
  'kind' | 'relBytes' | 'header' | 'linkBytes'
>;

/** Raw header blocks re-emitting one restore member (root stripped, metadata kept). */
export function buildPathRestoreMemberBlocks(member: PathRestoreMemberBlocksInput): Buffer[] {
  const { header } = member;
  let nameBytes = member.relBytes;
  let typeflag: '0' | '1' | '2' | '5';
  switch (member.kind) {
    case 'dir':
      typeflag = '5';
      nameBytes = nameBytes.length === 0
        ? Buffer.from('./')
        : Buffer.concat([nameBytes, Buffer.from('/')]);
      break;
    case 'file':
      typeflag = '0';
      break;
    case 'symlink':
      typeflag = '2';
      break;
    default:
      typeflag = '1';
      break;
  }
  return buildRawTarHeaderBlocks({
    nameBytes,
    typeflag,
    linkBytes: member.linkBytes ?? null,
    size: member.kind === 'file' ? header.size : 0,
    mode: header.mode,
    uid: header.uid,
    gid: header.gid,
    mtime: header.mtime,
    uname: header.uname,
    gname: header.gname,
    pax: paxRecordsFor(header),
  });
}

/**
 * Pass 2 as a clean tar byte stream for system tar. The end-of-archive
 * marker is emitted only after the input pass ended cleanly; an input error
 * destroys the returned stream with that error.
 *
 * Folders are sent writable; `closed-folders.ts` sets the real modes after
 * the extraction.
 */
export function createPathRestoreTarStream(
  source: Readable,
  options: {
    layout: PathRestoreLayout;
    symlinks?: SymlinkPolicy;
    signal?: AbortSignal;
  }
): { stream: Readable; state: PathRestorePassState } {
  const state = newPassState();
  async function* generate(): AsyncGenerator<Buffer, void, void> {
    for await (const member of pathRestoreMembers(source, {
      layout: options.layout,
      symlinks: options.symlinks ?? 'rsync-safe',
      state,
      signal: options.signal,
    })) {
      const header =
        member.kind === 'dir'
          ? { ...member.header, mode: member.header.mode | 0o700 }
          : member.header;
      for (const block of buildPathRestoreMemberBlocks({ ...member, header })) yield block;
      if (member.kind !== 'file') continue;
      let written = 0;
      for await (const chunk of member.data) {
        written += chunk.length;
        yield chunk;
      }
      if (written !== member.header.size) {
        throw new Error(`Archive member ${member.relName} is truncated`);
      }
      const pad = (TAR_BLOCK_SIZE - (written % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
      if (pad > 0) yield Buffer.alloc(pad);
    }
    if (!state.completed) throw new Error('Archive stream ended before it was complete');
    yield Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES);
  }
  return { stream: Readable.from(generate(), { objectMode: false }), state };
}

/** gzip a pass-2 tar stream for `tar -xzf -` (errors are forwarded). */
function gzipStream(input: Readable): Readable {
  const gzip = createGzip({ level: 1 });
  pipeline(input, gzip, () => {
    // Errors reach the consumer through the destroyed gzip stream.
  });
  return gzip;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function siblingTempName(target: string): string {
  const base = path.posix.basename(target.replace(/\/+$/, '')) || 'restore';
  return `.${base.slice(0, 100)}${RESTORE_TEMP_MARKER}`;
}

/**
 * Remove leftover temp folders of a killed restore for a local target:
 * sibling dirs of a streamed path restore, and `.mirror.git.lazybackup-restore-*`
 * dirs inside the destination of a Git mirror restore. Symlinks and other
 * names are kept.
 */
export async function removeLocalRestoreTemps(target: string): Promise<number> {
  const parent = path.dirname(target);
  const prefix = siblingTempName(target);
  const entries = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    // mkdtemp appends exactly six characters to the prefix.
    const suffix = entry.name.startsWith(prefix) ? entry.name.slice(prefix.length) : '';
    if (!entry.isDirectory() || !/^[A-Za-z0-9]{6}$/.test(suffix)) continue;
    await removeTree(path.join(parent, entry.name));
    removed += 1;
  }
  const targetStat = await fs.lstat(target).catch(() => null);
  if (targetStat?.isDirectory()) {
    const inside = await fs.readdir(target, { withFileTypes: true }).catch(() => []);
    for (const entry of inside) {
      const suffix = entry.name.startsWith(GIT_MIRROR_TEMP_PREFIX)
        ? entry.name.slice(GIT_MIRROR_TEMP_PREFIX.length)
        : '';
      if (!entry.isDirectory() || !/^[A-Za-z0-9]{6}$/.test(suffix)) continue;
      const temp = path.join(target, entry.name);
      // Killed between the two renames: the old mirror only exists in here.
      const previous = path.join(temp, GIT_MIRROR_PREVIOUS_DIR);
      for (const name of await fs.readdir(previous).catch(() => [])) {
        const original = path.join(target, name);
        if (await fs.lstat(original).catch(() => null)) continue;
        await fs.rename(path.join(previous, name), original);
      }
      await removeTree(temp);
      removed += 1;
    }
  }
  return removed;
}

function partialRestoreError(target: string, error: unknown): Error {
  return new Error(
    `Restore into the existing ${target} failed after extraction started; it may be partially restored: ${errorMessage(error)}`
  );
}

export type PathStreamRestoreResult = {
  /** Readable log lines (transfer + commit + capped warnings). */
  lines: string[];
  files: number;
  fileBytes: number;
};

/** Restore log lines naming the links a pass left out (capped). */
export function droppedLinkLines(state: PathRestorePassState): string[] {
  return [
    ...(state.droppedSymlinks > 0 ? [`Symlinks not restored: ${state.droppedSymlinks}`] : []),
    ...state.warnings.map((line) => `Warning: ${line}`),
  ];
}

function resultLines(state: PathRestorePassState, lines: string[]): PathStreamRestoreResult {
  return { lines: [...lines, ...droppedLinkLines(state)], files: state.files, fileBytes: state.fileBytes };
}

export type LocalTarRunner = (options: {
  argv: string[];
  inputStream: Readable;
  inputLabel: string;
  signal?: AbortSignal;
}) => Promise<{ stderr: string }>;

const defaultLocalTarRunner: LocalTarRunner = (options) =>
  streamFileToCommandInput({ ...options, label: 'tar extract' });

/** Bytes to cut from archive names to get names inside the restored tree. */
function rootPrefixLength(layout: PathRestoreLayout): number {
  return layout.kind === 'root' ? layout.rootKey.length + 1 : 0;
}

function hasClosedFolders(scan: PathRestoreScan): boolean {
  return scan.layout.kind !== 'file' && scan.closedFolders.count > 0;
}

/** Extract pass 2 into the existing folder `dir` of this host, modes included. */
export async function extractPathRestoreTree(options: {
  open: () => Readable;
  label: string;
  scan: PathRestoreScan;
  dir: string;
  /** `dir` is the user's folder: read-only folders in it are opened first. */
  merge?: boolean;
  runTar?: LocalTarRunner;
  signal?: AbortSignal;
}): Promise<{ state: PathRestorePassState; stderr: string }> {
  const { scan, dir, signal } = options;
  const { rootMode, layout } = scan;
  // Like tar for the rest of the tree: only root ignores the umask.
  const mask = process.getuid?.() === 0 ? 0 : process.umask();
  const setModes = (action: 'open' | 'close') =>
    hasClosedFolders(scan)
      ? streamFileToCommandInput({
          argv: ['sh', '-c', buildFolderModesCommand(shellSingleQuote(dir))],
          inputStream: scan.closedFolders.modeList(action, { strip: rootPrefixLength(layout), mask }),
          inputLabel: 'folder modes',
          label: 'chmod',
        })
      : null;
  // Tar does not reopen (or, BusyBox, set the mode of) the folder it extracts
  // into, so its mode is handled here.
  const setRootMode = async (mode: number) => {
    if (layout.kind !== 'file' && rootMode !== null) await fs.chmod(dir, mode).catch(() => {});
  };

  await setRootMode((rootMode ?? 0) | 0o700);
  if (options.merge) await setModes('open');
  let closed = false;
  try {
    const { stream, state } = createPathRestoreTarStream(options.open(), { layout, signal });
    const result = await (options.runTar ?? defaultLocalTarRunner)({
      argv: ['tar', '-xf', '-', '-C', dir],
      inputStream: stream,
      inputLabel: options.label,
      signal,
    });
    if (!state.completed) {
      throw new Error('Archive stream ended before it was complete; nothing was committed');
    }
    closed = true;
    const modes = await setModes('close');
    await setRootMode((rootMode ?? 0) & ~mask);
    return { state, stderr: [result.stderr, modes?.stderr].filter(Boolean).join('\n') };
  } finally {
    if (!closed && options.merge) {
      await setModes('close')?.catch(() => {});
      await setRootMode((rootMode ?? 0) & ~mask);
    }
  }
}

/** Pass 2 onto this host: `tar -xf - -C <dir>` with the commit rule above. */
export async function restorePathStreamLocal(options: {
  input: RestoreArtifactStreamInput;
  scan: PathRestoreScan;
  target: string;
  signal?: AbortSignal;
  runTar?: LocalTarRunner;
  /** Selective restore: default mode for a newly created target directory. */
  newTargetDefaultMode?: number | null;
  /** Selective restore: existing ancestor directories (relative) whose metadata must stay unchanged. */
  preserveExistingDirPaths?: readonly string[];
}): Promise<PathStreamRestoreResult> {
  const { input, scan, target, signal } = options;
  const { runTar } = options;
  const layout = scan.layout;
  const existing = await fs.stat(target).catch(() => null);
  const existingLink = existing ? null : await fs.lstat(target).catch(() => null);

  const extract = (dir: string) =>
    extractPathRestoreTree({
      open: () => input.open(signal),
      label: input.label,
      scan,
      dir,
      merge: dir === target,
      runTar,
      signal,
    });

  if (layout.kind === 'file') {
    // lstat, like restoreSingleFileLocal: a symlink at the target is replaced.
    if ((await fs.lstat(target).catch(() => null))?.isDirectory()) {
      throw targetIsDirectoryError(target);
    }
    const parent = path.dirname(target);
    await fs.mkdir(parent, { recursive: true });
    const tmp = await fs.mkdtemp(path.join(parent, siblingTempName(target)));
    try {
      const { state, stderr } = await extract(tmp);
      signal?.throwIfAborted();
      const now = await fs.lstat(target).catch(() => null);
      if (now?.isDirectory()) throw targetIsDirectoryError(target);
      await fs.rename(path.join(tmp, SINGLE_FILE_MEMBER_NAME), target);
      return resultLines(state, [
        'Single-file backup: restored to the exact target path',
        `Local restore: tar stream → ${target}`,
        'Transfer: tar stream (no temporary archive)',
        `Committed: written to a temp file next to ${target}, then renamed`,
        stderr.trim() ? `--- tar stderr ---\n${stderr.trim()}` : '',
      ].filter(Boolean));
    } finally {
      await removeTree(tmp);
    }
  }

  if (existing && !existing.isDirectory()) {
    throw new Error(`Restore target ${target} exists and is not a directory`);
  }
  if (!existing && existingLink) {
    throw new Error(`Restore target ${target} is a dangling symlink; remove it or choose another path`);
  }

  if (existing) {
    const dirSnapshot = options.preserveExistingDirPaths
      ? await captureLocalExistingDirMetadata(target, options.preserveExistingDirPaths)
      : [];
    try {
      const { state, stderr } = await extract(target);
      if (dirSnapshot.length > 0) await restoreLocalExistingDirMetadata(dirSnapshot);
      return resultLines(state, [
        `Local restore: tar stream → ${target}`,
        'Transfer: tar stream (no temporary archive)',
        `In place: merged into the existing ${target} (files not in the backup were kept)`,
        stderr.trim() ? `--- tar stderr ---\n${stderr.trim()}` : '',
      ].filter(Boolean));
    } catch (error) {
      if (dirSnapshot.length > 0) await restoreLocalExistingDirMetadata(dirSnapshot);
      if (signal?.aborted) throw error;
      throw partialRestoreError(target, error);
    }
  }

  const parent = path.dirname(target);
  await fs.mkdir(parent, { recursive: true });
  const tmp = await fs.mkdtemp(path.join(parent, siblingTempName(target)));
  let committed = false;
  try {
    const { state, stderr } = await extract(tmp);
    signal?.throwIfAborted();
    const now = await fs.lstat(target).catch(() => null);
    if (now) {
      throw new Error(`Restore target ${target} appeared during the restore; nothing was committed`);
    }
    if (options.newTargetDefaultMode != null) {
      await fs.chmod(tmp, options.newTargetDefaultMode & 0o7777);
    }
    await fs.rename(tmp, target);
    committed = true;
    return resultLines(state, [
      `Local restore: tar stream → ${target}`,
      'Transfer: tar stream (no temporary archive)',
      `Committed: extracted into ${tmp}, then renamed to ${target}`,
      stderr.trim() ? `--- tar stderr ---\n${stderr.trim()}` : '',
    ].filter(Boolean));
  } finally {
    if (!committed) await removeTree(tmp);
  }
}

/** Remote shell snippets used by {@link restorePathStreamRemote} (exported for tests). */
export function buildRemotePathRestoreCommands(
  targetPath: string,
  options: { newTargetDefaultTreeMode?: number | null } = {}
) {
  const target = remotePathShellWord(targetPath);
  const parentPath = path.posix.dirname(targetPath.replace(/\/+$/, '') || '/');
  const parent = remotePathShellWord(parentPath);
  const template = `${parent}/${shellSingleQuote(`${siblingTempName(targetPath)}XXXXXX`)}`;
  return {
    /**
     * Prints `LB_TARGET_DIR` (existing directory), else optionally
     * `LB_TARGET_OTHER` (exists, not a directory), then creates the parent
     * and a sibling temp dir and prints `LB_TMP <path>`.
     */
    prepare: (mode: 'tree' | 'file') =>
      `${REMOTE_STANDARD_PATH}; t=${target}; ` +
      `if [ -d "$t" ]; then echo LB_TARGET_DIR; exit 0; fi; ` +
      `if [ -e "$t" ] || [ -L "$t" ]; then echo LB_TARGET_OTHER;${mode === 'tree' ? ' exit 0;' : ''} fi; ` +
      `mkdir -p -- ${parent} && d=$(mktemp -d ${template}) && printf 'LB_TMP %s\\n' "$d"`,
    /** `umask 000` so a non-root SSH user keeps archived modes (rsync -a does). */
    extract: (dirWord: string, rootMode: number | null = null) => {
      const tar = `${REMOTE_STANDARD_PATH}; umask 000 && tar -xzf - -C ${dirWord}`;
      if (rootMode === null) return tar;
      // Tar does not reopen (or, BusyBox, set the mode of) the folder it
      // extracts into. A user who does not own it keeps it as it is.
      const chmod = (mode: number) => `chmod ${mode.toString(8)} ${dirWord} 2>/dev/null`;
      return (
        `${REMOTE_STANDARD_PATH}; umask 000; ${chmod(rootMode | 0o700)}; ` +
        `tar -xzf - -C ${dirWord}; rc=$?; ${chmod(rootMode)}; exit $rc`
      );
    },
    /** Applies a `ClosedFolders` list read from stdin. */
    folderModes: (dirWord: string) =>
      `${REMOTE_STANDARD_PATH}; ${buildFolderModesCommand(dirWord)}`,
    commitTree: (tmp: string) =>
      `${REMOTE_STANDARD_PATH}; t=${target}; ` +
      `if [ -e "$t" ] || [ -L "$t" ]; then echo LB_TARGET_APPEARED; exit 3; fi; ` +
      (options.newTargetDefaultTreeMode != null
        ? `chmod ${(options.newTargetDefaultTreeMode & 0o7777).toString(8)} -- ${shellSingleQuote(tmp)} && `
        : '') +
      `mv -- ${shellSingleQuote(tmp)} "$t"`,
    commitFile: (tmp: string) =>
      `${REMOTE_STANDARD_PATH}; t=${target}; ` +
      `if [ -d "$t" ]; then echo LB_TARGET_IS_DIR; exit 3; fi; ` +
      `mv -f -- ${shellSingleQuote(`${tmp}/${SINGLE_FILE_MEMBER_NAME}`)} "$t" && rm -rf -- ${shellSingleQuote(tmp)}`,
    /** Read-only folders block `rm` unless the SSH user is root. */
    cleanup: (tmp: string) =>
      `chmod -R u+rwX -- ${shellSingleQuote(tmp)} 2>/dev/null; rm -rf -- ${shellSingleQuote(tmp)}`,
  };
}

type RemoteExec = {
  execCommand(command: string, options?: SshExecOptions): Promise<SshCommandResult>;
};

function commandFailed(result: SshCommandResult): boolean {
  return Boolean(result.signal) || (result.code !== 0 && result.code !== null && result.code !== undefined);
}

/** Pass 2 onto an SSH host: gzip on the wire into `tar -xzf -`, committed by a separate command. */
export async function restorePathStreamRemote(options: {
  ssh: RemoteExec;
  target: SshCommandTarget;
  /** Display label, e.g. `host:path`. */
  targetLabel: string;
  targetPath: string;
  input: RestoreArtifactStreamInput;
  scan: PathRestoreScan;
  signal?: AbortSignal;
  streamToRemote?: typeof streamFileToRemoteCommand;
  /** Selective restore: default mode for a newly created target directory. */
  newTargetDefaultMode?: number | null;
  /** Selective restore: existing ancestor directories (relative) whose metadata must stay unchanged. */
  preserveExistingDirPaths?: readonly string[];
}): Promise<PathStreamRestoreResult> {
  const { ssh, input, scan, targetPath, signal } = options;
  const streamToRemote = options.streamToRemote ?? streamFileToRemoteCommand;
  const layout = scan.layout;
  const commands = buildRemotePathRestoreCommands(targetPath, {
    newTargetDefaultTreeMode: options.newTargetDefaultMode ?? null,
  });
  const execOptions = signal ? { signal } : undefined;

  const prepared = await ssh.execCommand(
    commands.prepare(layout.kind === 'file' ? 'file' : 'tree'),
    execOptions
  );
  if (commandFailed(prepared)) {
    throw new Error(
      `Failed to prepare the restore target ${targetPath}: ${prepared.stderr || prepared.stdout || `exit ${prepared.code}`}`
    );
  }
  const out = prepared.stdout || '';
  const targetIsDir = out.includes('LB_TARGET_DIR');
  const targetIsOther = out.includes('LB_TARGET_OTHER');
  const tmpMatch = /LB_TMP (.+)/.exec(out);
  const tmp = tmpMatch ? tmpMatch[1]!.trim() : null;
  if (layout.kind === 'file' && targetIsDir) throw targetIsDirectoryError(targetPath);
  if (layout.kind !== 'file' && targetIsOther) {
    throw new Error(`Restore target ${targetPath} exists and is not a directory`);
  }
  if (tmp && !path.posix.basename(tmp).includes(RESTORE_TEMP_MARKER)) {
    throw new Error(`Unexpected remote temp directory: ${tmp}`);
  }
  if (!targetIsDir && !tmp) {
    throw new Error(`Failed to create a temp directory next to ${targetPath}: ${prepared.stderr || out}`);
  }

  const extract = async (dirWord: string): Promise<{ state: PathRestorePassState; stderr: string }> => {
    const setModes = (action: 'open' | 'close') =>
      hasClosedFolders(scan)
        ? streamToRemote({
            ...options.target,
            remoteCommand: commands.folderModes(dirWord),
            inputStream: scan.closedFolders.modeList(action, { strip: rootPrefixLength(layout) }),
            inputLabel: 'folder modes',
          })
        : null;
    if (targetIsDir) await setModes('open');
    const { stream, state } = createPathRestoreTarStream(input.open(signal), { layout, signal });
    let result: Awaited<ReturnType<typeof streamToRemote>>;
    try {
      result = await streamToRemote({
        ...options.target,
        remoteCommand: commands.extract(dirWord, layout.kind === 'file' ? null : scan.rootMode),
        inputStream: gzipStream(stream),
        inputLabel: input.label,
        signal,
      });
    } catch (error) {
      if (targetIsDir) await setModes('close')?.catch(() => {});
      throw error;
    }
    const modes = await setModes('close');
    if (!state.completed) {
      throw new Error('Archive stream ended before it was complete; nothing was committed');
    }
    return { state, stderr: [result.stderr, modes?.stderr].filter(Boolean).join('\n') };
  };
  const stderrLine = (stderr: string) =>
    stderr.trim() ? `--- tar stderr ---\n${stderr.trim()}` : '';

  if (targetIsDir) {
    const dirSnapshot = options.preserveExistingDirPaths?.length
      ? await captureRemoteExistingDirMetadata(
          ssh,
          targetPath,
          options.preserveExistingDirPaths,
          signal
        ).catch(() => [])
      : [];
    try {
      const { state, stderr } = await extract(remotePathShellWord(targetPath));
      if (dirSnapshot.length > 0) {
        await restoreRemoteExistingDirMetadata(ssh, dirSnapshot).catch(() => {});
      }
      return resultLines(state, [
        `Remote restore: tar stream → ${options.targetLabel}`,
        'Transfer: tar stream over SSH (no temporary archive)',
        `In place: merged into the existing ${targetPath} (files not in the backup were kept)`,
        stderrLine(stderr),
      ].filter(Boolean));
    } catch (error) {
      if (dirSnapshot.length > 0) {
        await restoreRemoteExistingDirMetadata(ssh, dirSnapshot, signal).catch(() => {});
      }
      if (signal?.aborted) throw error;
      throw partialRestoreError(targetPath, error);
    }
  }

  let committed = false;
  try {
    const { state, stderr } = await extract(shellSingleQuote(tmp!));
    signal?.throwIfAborted();
    const commit = await ssh.execCommand(
      layout.kind === 'file' ? commands.commitFile(tmp!) : commands.commitTree(tmp!),
      execOptions
    );
    if (commandFailed(commit)) {
      if ((commit.stdout || '').includes('LB_TARGET_IS_DIR')) throw targetIsDirectoryError(targetPath);
      if ((commit.stdout || '').includes('LB_TARGET_APPEARED')) {
        throw new Error(`Restore target ${targetPath} appeared during the restore; nothing was committed`);
      }
      throw new Error(`Failed to commit the restore to ${targetPath}: ${commit.stderr || commit.stdout}`);
    }
    committed = true;
    return resultLines(state, [
      layout.kind === 'file' ? 'Single-file backup: restored to the exact target path' : '',
      `Remote restore: tar stream → ${options.targetLabel}`,
      'Transfer: tar stream over SSH (no temporary archive)',
      layout.kind === 'file'
        ? `Committed: written to a temp file next to ${targetPath}, then renamed`
        : `Committed: extracted into ${tmp}, then renamed to ${targetPath}`,
      stderrLine(stderr),
    ].filter(Boolean));
  } finally {
    if (!committed) {
      // Without the abort signal: cleanup must run after a cancel too.
      await ssh.execCommand(commands.cleanup(tmp!)).catch(() => {});
    }
  }
}

/** S3 writes used by {@link restorePathStreamS3} (injectable for tests). */
export type S3RestoreSink = {
  /** Small object from memory. */
  putObject(key: string, body: Buffer): Promise<void>;
  /** Large object streamed with bounded part buffers (multipart). */
  uploadStream(key: string, body: Readable, size: number): Promise<void>;
  /** Read back an object written earlier (hard links). */
  openObject(key: string): Promise<Readable>;
};

/** Objects up to this size are buffered and sent with one PutObject. */
export const S3_RESTORE_SMALL_OBJECT_BYTES = 8 * 1024 * 1024;
const S3_RESTORE_PART_BYTES = 8 * 1024 * 1024;

export function createS3RestoreSink(
  client: S3Client,
  bucket: string,
  signal?: AbortSignal
): S3RestoreSink {
  return {
    async putObject(key, body) {
      await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentLength: body.length }),
        { abortSignal: signal }
      );
    },
    async uploadStream(key, body, size) {
      const upload = new Upload({
        client,
        params: { Bucket: bucket, Key: key, Body: body },
        queueSize: 2,
        partSize: s3PartSizeFor(size, S3_RESTORE_PART_BYTES),
      });
      const abortUpload = () => {
        void upload.abort().catch(() => {});
      };
      if (signal?.aborted) abortUpload();
      signal?.addEventListener('abort', abortUpload, { once: true });
      try {
        await upload.done();
      } catch (error) {
        body.destroy();
        throw error;
      } finally {
        signal?.removeEventListener('abort', abortUpload);
      }
    },
    async openObject(key) {
      const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: signal,
      });
      const body = response.Body;
      if (!body) throw new Error(`S3 object ${key} has no body`);
      return body as Readable;
    },
  };
}

async function collect(data: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of data) parts.push(chunk);
  return Buffer.concat(parts);
}

/**
 * Pass 2 onto S3: one object per regular file at `<prefix>/<relPath>`
 * (directories and symlinks are not objects, like `uploadDirectory`); hard
 * links are re-read from the object of their target. A single-file layout is
 * one object at the normalized target key. Uploads are not transactional (as
 * today): a failure leaves the objects written so far.
 */
export async function restorePathStreamS3(options: {
  input: RestoreArtifactStreamInput;
  scan: PathRestoreScan;
  bucket: string;
  targetPath: string;
  sink: S3RestoreSink;
  signal?: AbortSignal;
}): Promise<PathStreamRestoreResult & { keys: string[]; firstKey: string }> {
  const { input, scan, sink, signal } = options;
  const layout = scan.layout;
  const prefix = normalizeS3Prefix(options.targetPath);
  const singleKey = layout.kind === 'file' ? singleFileS3Key(options.targetPath) : null;
  const state = newPassState();
  const remembered = new Map<string, { key: string; size: number }>();
  const keys: string[] = [];
  let uploadedBytes = 0;
  const keyFor = (relName: string) => singleKey ?? joinS3Key(prefix, relName);

  const putData = async (key: string, size: number, data: AsyncIterable<Buffer>) => {
    if (size <= S3_RESTORE_SMALL_OBJECT_BYTES) {
      const body = await collect(data);
      await sink.putObject(key, body);
    } else {
      await sink.uploadStream(key, Readable.from(data, { objectMode: false }), size);
    }
  };

  try {
    for await (const member of pathRestoreMembers(input.open(signal), {
      layout,
      symlinks: 'skip',
      state,
      signal,
    })) {
      signal?.throwIfAborted();
      if (member.kind === 'file') {
        const key = keyFor(member.relName);
        await putData(key, member.header.size, member.data);
        keys.push(key);
        uploadedBytes += member.header.size;
        const archiveKey = layout.kind === 'root'
          ? (member.relBytes.length ? `${layout.rootKey}/${keyOf(member.relBytes)}` : layout.rootKey)
          : layout.kind === 'file'
            ? layout.fileKey
            : keyOf(member.relBytes);
        if (scan.hardlinkTargets.has(archiveKey)) {
          remembered.set(keyOf(member.relBytes), { key, size: member.header.size });
        }
      } else if (member.kind === 'hardlink') {
        const source = remembered.get(keyOf(member.linkBytes!));
        if (!source) {
          warn(state, `Skipping hard link ${member.relName} (target is not a restored file)`);
          continue;
        }
        const key = keyFor(member.relName);
        const body = await sink.openObject(source.key);
        await putData(key, source.size, body as AsyncIterable<Buffer>);
        keys.push(key);
        uploadedBytes += source.size;
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(
      `S3 restore failed after ${keys.length} object(s) were written; the target prefix may be partially restored: ${errorMessage(error)}`
    );
  }
  if (!state.completed) throw new Error('Archive stream ended before it was complete');
  const result = resultLines(state, [
    layout.kind === 'file' ? 'Single-file backup: restored to the exact target path' : '',
    'Transfer: tar stream (no temporary archive)',
    `Files: ${keys.length}`,
    `Total size: ${uploadedBytes} bytes`,
  ].filter(Boolean));
  return { ...result, keys, firstKey: singleKey ?? prefix };
}

/** Remote extract for a Git mirror archive streamed over SSH stdin into a temp dir (no remote temp file). */
export function buildGitRemoteExtractCommand(tempDir: string): string {
  return `${REMOTE_STANDARD_PATH}; umask 000 && tar -xzf - -C ${remotePathShellWord(tempDir)}`;
}
