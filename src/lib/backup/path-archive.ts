/**
 * Plain `.tar.gz` of a local folder or file (encrypted, non-deduplicated path
 * backups), written from the same listing and tar writer as deduplicated runs.
 *
 * Handing the exclude patterns to `tar --exclude` also matched them against the
 * root member: excluding `cache` from `/srv/cache` produced an empty archive.
 * Unlike deduplicated archives, hard links stay hard links here.
 */
import { createWriteStream } from 'fs';
import { Readable, type Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import { probeLocalSource } from '@/lib/backup/empty-source-guard';
import {
  createFullTarPathProducer,
  probeFullTarLocalSource,
} from '@/lib/backup/full-tar-dedup-path';
import {
  IncrementalSourceFallbackError,
  createLocalPathSourceAdapter,
  type PathSourceAdapter,
  type PathSourceEntry,
  type PathSourceListing,
} from '@/lib/backup/incremental-path-source';
import {
  TAR_END_OF_ARCHIVE_BYTES,
  buildRawTarHeaderBlocks,
  parseTarMtimeSeconds,
  tarEntryArchiveNameBytes,
  tarMemberBytes,
} from '@/lib/dedup/tar-writer';
import { streamCommandOutput } from '@/lib/ssh/stream-command';

const MAX_WARNING_LINES = 20;

type ArchiveStats = { contents: number; warnings: string[] };

/** Members of a listed tree: files are opened one by one as they are written. */
async function* listedTarBytes(options: {
  adapter: PathSourceAdapter;
  listing: PathSourceListing;
  rootName: string;
  stats: ArchiveStats;
  signal?: AbortSignal;
}): AsyncGenerator<Buffer> {
  const { adapter, listing, rootName, stats, signal } = options;
  /** First stored name of each multiply linked inode. */
  const linkNames = new Map<string, Buffer>();
  const inodeKey = (entry: PathSourceEntry) => `${entry.dev ?? ''}:${entry.ino}`;

  for (const entry of [listing.root, ...listing.entries]) {
    signal?.throwIfAborted();
    if (entry.type !== 'f') {
      if (entry.type === 'l') stats.contents += 1;
      yield* tarMemberBytes(entry, rootName);
      continue;
    }
    const linkTarget = entry.nlink > 1 ? linkNames.get(inodeKey(entry)) : undefined;
    if (linkTarget) {
      yield* buildRawTarHeaderBlocks({
        nameBytes: tarEntryArchiveNameBytes(rootName, entry),
        typeflag: '1',
        linkBytes: linkTarget,
        size: 0,
        mode: entry.mode,
        uid: entry.uid,
        gid: entry.gid,
        mtime: parseTarMtimeSeconds(entry.mtime),
        uname: entry.uname,
        gname: entry.gname,
      });
      stats.contents += 1;
      continue;
    }
    // A file that vanished yields nothing; the adapter reports it as a warning.
    for await (const item of adapter.fetch([entry.relPath], {
      signal,
      // Nothing is reused here, so drop the incremental "fetched again" hint.
      onWarning: (message) => stats.warnings.push(message.replace(/; it will be fetched again.*$/, '')),
    })) {
      if (item.kind !== 'file') continue;
      yield* tarMemberBytes(item.entry, rootName, item.data);
      stats.contents += 1;
      if (item.entry.nlink > 1) {
        linkNames.set(inodeKey(item.entry), tarEntryArchiveNameBytes(rootName, item.entry));
      }
    }
  }
  yield Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES);
}

/** Trees the listing cannot represent (non-UTF-8 names): one filtered source tar. */
async function* fullTarBytes(options: {
  sourcePath: string;
  rootName: string;
  excludePatterns: readonly string[];
  stats: ArchiveStats;
  signal: AbortSignal;
}): AsyncGenerator<Uint8Array> {
  const producer = createFullTarPathProducer({
    rootName: options.rootName,
    excludePatterns: options.excludePatterns,
    source: {
      kind: 'local',
      sourcePath: options.sourcePath,
      rootType: await probeFullTarLocalSource(options.sourcePath),
      gzip: false,
      run: (run) =>
        streamCommandOutput({
          argv: ['sh', '-c', run.command],
          stdin: run.stdin,
          signal: run.signal,
          stderrLimit: run.stderrLimit,
          label: run.label,
        }),
    },
  }).factory({ keyFingerprint: '', encrypted: false });
  const items = await producer.produce({
    hasChunk: () => false,
    hasChunkId: () => false,
    packedRefBytes: 36,
    signal: options.signal,
  });
  for await (const item of items) {
    if (item.kind !== 'bytes') throw new Error('Unexpected reused chunk in a plain archive');
    let first = true;
    for await (const chunk of item.data) {
      // Each item is one member (or the zero end marker): its first block is a
      // tar header with the type at byte 156 ('5' = folder).
      if (first && chunk[156] !== 0 && chunk[156] !== 0x35) options.stats.contents += 1;
      first = false;
      yield chunk;
    }
  }
  options.stats.warnings.push(...[producer.extraLog?.() ?? []].flat());
}

export async function writeLocalPathArchive(options: {
  sourcePath: string;
  rootName: string;
  excludePatterns: readonly string[];
  outputPath: string;
  /** Hash/self-test pass-through on the gzip bytes. */
  inspector: Transform;
  signal?: AbortSignal;
}): Promise<{ warnings: string[] }> {
  const { sourcePath, rootName, excludePatterns } = options;
  const signal = options.signal ?? new AbortController().signal;
  const stats: ArchiveStats = { contents: 0, warnings: [] };
  const adapter = createLocalPathSourceAdapter({ rootPath: sourcePath });

  let bytes: AsyncIterable<Uint8Array>;
  try {
    const listing = await adapter.list({ excludePatterns: [...excludePatterns], signal });
    if (listing.skippedSpecial > 0) {
      stats.warnings.push(`${listing.skippedSpecial} special files (socket/fifo/device) skipped`);
    }
    if (listing.vanishedDuringListing) {
      stats.warnings.push(
        `${listing.vanishedDuringListing} entries vanished while the source was listed; skipped`
      );
    }
    bytes = listedTarBytes({ adapter, listing, rootName, stats, signal });
  } catch (error) {
    if (!(error instanceof IncrementalSourceFallbackError)) throw error;
    bytes = fullTarBytes({ sourcePath, rootName, excludePatterns, stats, signal });
  }

  await pipeline(
    Readable.from(bytes, { objectMode: false }),
    createGzip(),
    options.inspector,
    createWriteStream(options.outputPath, { mode: 0o600 }),
    { signal }
  );

  // Never hand over an empty archive while the source has files to back up.
  if (stats.contents === 0) {
    // The archive keeps every symlink as a member, unsafe targets included.
    const probe = await probeLocalSource(sourcePath, excludePatterns, signal, 'all');
    if (probe.state !== 'empty') {
      throw new Error(
        `The archive of ${sourcePath} ended up with no files although the source has some; nothing was stored`
      );
    }
  }
  const extra = stats.warnings.length - MAX_WARNING_LINES;
  return {
    warnings:
      extra > 0
        ? [...stats.warnings.slice(0, MAX_WARNING_LINES), `… and ${extra} more warnings`]
        : stats.warnings,
  };
}
