/**
 * Incremental source producer for deduplicated path backups.
 *
 * Lists the source, reuses catalogued files whose metadata still matches and
 * whose chunks are all present at the destination, and fetches only the rest
 * through the source adapter. Each member is streamed through the deterministic
 * tar writer into the `tar-member-fastcdc-v1` lander; the catalog is committed
 * only after the manifest was written.
 */
import path from 'path';
import {
  DEDUP_CATALOG_ALGORITHM,
  DEDUP_CATALOG_MISMATCH_LABEL,
  DEDUP_CATALOG_VERSION,
  dedupCatalogMismatch,
  emptyDedupCatalog,
  readDedupCatalog,
  writeDedupCatalog,
  type DedupCatalog,
  type DedupCatalogChunkRef,
  type DedupCatalogFileEntry,
  type DedupCatalogLocationOptions,
} from '@/lib/dedup/catalog';
import type {
  MemberChunkRef,
  MemberItem,
  MemberProducerContext,
} from '@/lib/dedup/land';
import {
  TAR_END_OF_ARCHIVE_BYTES,
  tarMemberBytes,
  type TarEntry,
} from '@/lib/dedup/tar-writer';
import type {
  PathSourceAdapter,
  PathSourceEntry,
  PathSourceFetchedFile,
} from './incremental-path-source';
import { normalizeS3Prefix } from './destination';
import { expandLocalPath } from './local-paths';
import type { DedupLandingMembersFactory } from './dedup-landing';

export type IncrementalCatalogHandle = {
  factory: DedupLandingMembersFactory;
  /** Write the updated catalog after the manifest landed. Returns a warning or null. */
  commitCatalog: () => Promise<string | null>;
};

export type CreateIncrementalPathProducerOptions = {
  configId: string;
  rootName: string;
  destinationKey: string;
  adapter: PathSourceAdapter;
  excludePatterns: readonly string[];
  bandwidthLimitKbps?: number | null;
  catalog?: DedupCatalogLocationOptions;
};

export type IncrementalDestinationConfig = {
  destinationKind?: string | null;
  destinationPath: string;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  destinationServer?: { id: string } | null;
  destinationS3Profile?: { id: string } | null;
  destinationPeer?: { id: string } | null;
};

/**
 * Stable catalog key for a destination: kind + endpoint id + normalized path.
 * Changing any of them resets the catalog (full fetch on the next run).
 */
export function incrementalDestinationKey(config: IncrementalDestinationConfig): string {
  const kind = config.destinationKind || 'local';
  if (kind === 'local') {
    return `local:${path.resolve(expandLocalPath(config.destinationPath))}`;
  }
  if (kind === 'server') {
    const endpointId =
      config.destinationServerId ?? config.destinationServer?.id ?? '';
    const normalized = config.destinationPath.replace(/\/+$/, '') || '/';
    return `server:${endpointId}:${normalized}`;
  }
  if (kind === 's3') {
    const endpointId =
      config.destinationS3ProfileId ?? config.destinationS3Profile?.id ?? '';
    return `s3:${endpointId}:${normalizeS3Prefix(config.destinationPath)}`;
  }
  if (kind === 'peer') {
    const endpointId = config.destinationPeerId ?? config.destinationPeer?.id ?? '';
    return `peer:${endpointId}:${normalizeS3Prefix(config.destinationPath)}`;
  }
  return `${kind}:${config.destinationPath}`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function compareUtf8Bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function catalogMetadata(entry: PathSourceEntry): Omit<DedupCatalogFileEntry, 'chunks'> {
  return {
    size: entry.size,
    mtime: entry.mtime,
    ctime: entry.ctime,
    ino: entry.ino,
    mode: entry.mode,
    uid: entry.uid,
    gid: entry.gid,
    uname: entry.uname,
    gname: entry.gname,
  };
}

function fileMetadataMatches(
  entry: PathSourceEntry,
  stored: DedupCatalogFileEntry
): boolean {
  return (
    entry.size === stored.size &&
    entry.mtime === stored.mtime &&
    entry.ctime === stored.ctime &&
    entry.ino === stored.ino &&
    entry.mode === stored.mode &&
    entry.uid === stored.uid &&
    entry.gid === stored.gid &&
    entry.uname === stored.uname &&
    entry.gname === stored.gname
  );
}

function toReuseChunks(chunks: readonly DedupCatalogChunkRef[]): MemberChunkRef[] {
  return chunks.map((chunk) => ({
    id: chunk.id,
    rawSize: chunk.rawSize,
    plainSha256: chunk.plainSha256,
  }));
}

type PlannedEntry = {
  entry: PathSourceEntry;
  action: 'header' | 'reuse' | 'fetch';
};

export function createIncrementalPathProducer(
  options: CreateIncrementalPathProducerOptions
): IncrementalCatalogHandle {
  const warnings: string[] = [];
  let listedCount = 0;
  let fetchedFiles = 0;
  let fetchedBytes = 0;
  let reusedFiles = 0;
  let skippedSpecial = 0;
  let catalogForCommit: DedupCatalog | null = null;

  const addWarning = (message: string): void => {
    warnings.push(
      message.startsWith('Incremental source:') ? message : `Incremental source: ${message}`
    );
  };

  async function* produceImpl(
    ctx: MemberProducerContext,
    keyFingerprint: string
  ): AsyncIterable<MemberItem> {
    ctx.signal.throwIfAborted();
    const expected = {
      rootName: options.rootName,
      destinationKey: options.destinationKey,
      keyFingerprint,
    };
    const read = await readDedupCatalog(options.configId, options.catalog ?? {});
    let baseCatalog: DedupCatalog;
    if (read.status === 'ok') {
      const mismatch = dedupCatalogMismatch(read.catalog, expected);
      if (mismatch) {
        addWarning(
          `catalog reset (${DEDUP_CATALOG_MISMATCH_LABEL[mismatch]}); fetching all files`
        );
        baseCatalog = emptyDedupCatalog(expected);
      } else {
        baseCatalog = read.catalog;
      }
    } else if (read.status === 'corrupt') {
      addWarning(`catalog unreadable (${read.reason}); fetching all files`);
      baseCatalog = emptyDedupCatalog(expected);
    } else if (read.status === 'missing') {
      addWarning('catalog not found; fetching all files');
      baseCatalog = emptyDedupCatalog(expected);
    } else {
      addWarning('catalog disabled (no instance data directory); fetching all files');
      baseCatalog = emptyDedupCatalog(expected);
    }
    ctx.signal.throwIfAborted();

    const listing = await options.adapter.list({
      excludePatterns: options.excludePatterns,
      signal: ctx.signal,
    });
    skippedSpecial = listing.skippedSpecial;
    const ordered: PathSourceEntry[] = [];
    if (listing.root.type === 'd') {
      ordered.push(listing.root);
      listedCount = listing.entries.length;
    } else {
      ordered.push(listing.root);
      listedCount = 1;
    }
    const sortedEntries = [...listing.entries].sort((a, b) =>
      compareUtf8Bytes(a.relPath, b.relPath)
    );
    ordered.push(...sortedEntries);

    const plan: PlannedEntry[] = [];
    const nextFiles: Record<string, DedupCatalogFileEntry> = {};
    const fetchRelPaths: string[] = [];
    for (const entry of ordered) {
      if (entry.type !== 'f') {
        plan.push({ entry, action: 'header' });
        continue;
      }
      const stored = baseCatalog.files[entry.relPath];
      if (
        stored &&
        fileMetadataMatches(entry, stored) &&
        stored.chunks.length > 0 &&
        stored.chunks.every((chunk) => ctx.hasChunk(chunk.id))
      ) {
        plan.push({ entry, action: 'reuse' });
        nextFiles[entry.relPath] = stored;
        reusedFiles += 1;
        continue;
      }
      plan.push({ entry, action: 'fetch' });
      fetchRelPaths.push(entry.relPath);
    }

    const fetchIterator =
      fetchRelPaths.length > 0
        ? options.adapter
            .fetch(fetchRelPaths, {
              signal: ctx.signal,
              bandwidthLimitKbps: options.bandwidthLimitKbps ?? null,
              onWarning: (message) => addWarning(`warning: ${message}`),
            })
            [Symbol.asyncIterator]()
        : null;

    const nextFetched = async (): Promise<IteratorResult<PathSourceFetchedFile>> => {
      if (!fetchIterator) {
        return { done: true, value: undefined };
      }
      return fetchIterator.next();
    };

    try {
      for (const planned of plan) {
        ctx.signal.throwIfAborted();
        const entry = planned.entry;
        if (planned.action === 'header') {
          yield {
            kind: 'bytes',
            data: tarMemberBytes(entry, options.rootName),
          };
          continue;
        }
        if (planned.action === 'reuse') {
          const stored = nextFiles[entry.relPath]!;
          yield {
            kind: 'reuse',
            chunks: toReuseChunks(stored.chunks),
          };
          continue;
        }

        const next = await nextFetched();
        if (next.done) {
          addWarning(`warning: ${entry.relPath} is missing from the fetched stream; skipped`);
          continue;
        }
        const fetched = next.value;
        if (fetched.relPath !== entry.relPath) {
          throw new Error(
            `Source fetch returned ${fetched.relPath} while expecting ${entry.relPath}`
          );
        }
        if (fetched.kind === 'missing') {
          addWarning(`warning: ${entry.relPath} is missing (${fetched.reason}); skipped`);
          continue;
        }
        // Header metadata comes from the listing snapshot (stable across runs),
        // while the size is the actual fetched size so the tar stream is valid.
        const actualSize = fetched.entry.size;
        const sizeChanged = actualSize !== entry.size;
        const tarEntry: TarEntry = { ...entry, size: actualSize };
        let streamMismatch = false;
        let memberChunks: MemberChunkRef[] | null = null;
        fetchedFiles += 1;
        fetchedBytes += actualSize;
        yield {
          kind: 'bytes',
          data: tarMemberBytes(tarEntry, options.rootName, fetched.data, {
            onStreamMismatch: () => {
              streamMismatch = true;
            },
          }),
          onChunks: (chunks) => {
            memberChunks = chunks;
          },
        };
        // Land consumed the member's bytes and invoked onChunks before resuming us.
        if (sizeChanged) {
          addWarning(
            `warning: ${entry.relPath} changed size while being read (${entry.size} -> ${actualSize}); it will be fetched again next run`
          );
        } else if (streamMismatch) {
          addWarning(
            `warning: ${entry.relPath} changed while being read; it will be fetched again next run`
          );
        }
        const chunks = memberChunks as MemberChunkRef[] | null;
        if (!sizeChanged && !streamMismatch && chunks && chunks.length > 0) {
          nextFiles[entry.relPath] = {
            ...catalogMetadata(entry),
            chunks: chunks.map((chunk) => ({
              id: chunk.id,
              rawSize: chunk.rawSize,
              plainSha256: chunk.plainSha256,
            })),
          };
        }
      }

      ctx.signal.throwIfAborted();
      const endMarker = Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES);
      yield {
        kind: 'bytes',
        data: (async function* () {
          yield endMarker;
        })(),
      };
    } finally {
      if (fetchIterator) {
        try {
          await fetchIterator.return?.();
        } catch {
          // Fetch cleanup errors are not run errors.
        }
      }
    }

    catalogForCommit = {
      version: DEDUP_CATALOG_VERSION,
      algorithm: DEDUP_CATALOG_ALGORITHM,
      rootName: expected.rootName,
      destinationKey: expected.destinationKey,
      keyFingerprint: expected.keyFingerprint,
      files: nextFiles,
    };
  }

  const factory: DedupLandingMembersFactory = ({ keyFingerprint }) => ({
    produce: (ctx) => produceImpl(ctx, keyFingerprint),
    extraLog: () => {
      const lines = [...warnings];
      let summary = `Incremental source: ${listedCount} entries listed, ${fetchedFiles} files fetched (${formatBytes(fetchedBytes)}), ${reusedFiles} reused from catalog`;
      if (skippedSpecial > 0) {
        summary += `, ${skippedSpecial} special files skipped`;
      }
      lines.push(summary);
      return lines;
    },
  });

  return {
    factory,
    async commitCatalog(): Promise<string | null> {
      if (!catalogForCommit) return null;
      try {
        await writeDedupCatalog(options.configId, catalogForCommit, options.catalog ?? {});
        return null;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return `Incremental catalog write failed: ${message}`;
      }
    },
  };
}
