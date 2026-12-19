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
  normalizeDedupCatalogExcludePatterns,
  readDedupCatalog,
  writeDedupCatalog,
  type DedupCatalog,
  type DedupCatalogChunkRef,
  type DedupCatalogExpected,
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
  parseTarMtimeSeconds,
  tarMemberBytes,
  type TarEntry,
} from '@/lib/dedup/tar-writer';
import type {
  PathSourceAdapter,
  PathSourceEntry,
  PathSourceFetchedFile,
  PathSourceFetchSummary,
  PathSourceListing,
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
  /** Listing produced before landing started. */
  listing: PathSourceListing;
  excludePatterns: readonly string[];
  /** Catalog source identity (defaults to the adapter kind / rootName). */
  sourceKind?: string;
  sourceServerId?: string | null;
  sourcePath?: string;
  bandwidthLimitKbps?: number | null;
  catalog?: DedupCatalogLocationOptions;
  /**
   * Strict mode for internal sources that must be copied exactly (the Git
   * mirror): any entry that vanished, changed since listing or while being
   * read, or could not be stored (special files) fails the run instead of
   * being skipped/padded with a warning. Path backups keep the lenient policy.
   */
  strict?: boolean;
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

/** Normalize a source path for the catalog identity (local = absolute path). */
export function normalizeIncrementalSourcePath(
  sourceKind: string,
  sourcePath: string
): string {
  if (sourceKind === 'local') {
    return path.resolve(expandLocalPath(sourcePath));
  }
  let normalized = sourcePath.replace(/\/{2,}/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, '');
  return normalized || '/';
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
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

function fetchedMetadataMatches(
  listed: PathSourceEntry,
  actual: PathSourceEntry
): boolean {
  if (
    listed.size !== actual.size ||
    listed.mode !== actual.mode ||
    listed.uid !== actual.uid ||
    listed.gid !== actual.gid ||
    listed.uname !== actual.uname ||
    listed.gname !== actual.gname
  ) {
    return false;
  }
  const tarHeaderOnly = actual.ctime === '' && actual.ino === '';
  if (tarHeaderOnly) {
    return parseTarMtimeSeconds(listed.mtime) === parseTarMtimeSeconds(actual.mtime);
  }
  return (
    listed.mtime === actual.mtime &&
    listed.ctime === actual.ctime &&
    listed.ino === actual.ino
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
  let hardlinkedFiles = 0;
  let catalogForCommit: DedupCatalog | null = null;

  const strict = options.strict === true;
  const strictFail = (message: string): never => {
    throw new Error(`Incremental source (strict): ${message}`);
  };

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
    const sourceKind = options.sourceKind ?? options.adapter.kind;
    const expected: DedupCatalogExpected = {
      rootName: options.rootName,
      destinationKey: options.destinationKey,
      keyFingerprint,
      sourceKind,
      sourceServerId: options.sourceServerId ?? null,
      sourcePath: normalizeIncrementalSourcePath(
        sourceKind,
        options.sourcePath ?? options.rootName
      ),
      excludePatterns: normalizeDedupCatalogExcludePatterns(options.excludePatterns),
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

    const listing = options.listing;
    const vanishedDuringListing = listing.vanishedDuringListing ?? 0;
    if (vanishedDuringListing > 0 && strict) {
      strictFail(`${vanishedDuringListing} entries vanished during listing`);
    }
    if (listing.skippedSpecial > 0 && strict) {
      strictFail(`${listing.skippedSpecial} special files (socket/fifo/device) cannot be stored`);
    }
    if (vanishedDuringListing > 0) {
      addWarning(`${vanishedDuringListing} entries vanished during listing; skipped`);
    }
    skippedSpecial = listing.skippedSpecial;
    hardlinkedFiles = 0;
    const ordered: PathSourceEntry[] = [];
    if (listing.root.type === 'd') {
      ordered.push(listing.root);
      listedCount = listing.entries.length;
    } else {
      ordered.push(listing.root);
      listedCount = 1;
    }
    if (listing.root.type === 'f' && listing.root.nlink > 1) hardlinkedFiles += 1;
    const sortedEntries = listing.entries
      .map((entry) => ({ entry, key: Buffer.from(entry.relPath, 'utf8') }))
      .sort((a, b) => Buffer.compare(a.key, b.key))
      .map((item) => item.entry);
    for (const entry of sortedEntries) {
      if (entry.type === 'f' && entry.nlink > 1) hardlinkedFiles += 1;
    }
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

    const fetchIndexByPath = new Map(
      fetchRelPaths.map((relPath, index) => [relPath, index])
    );
    const fetchCompletion: { summary: PathSourceFetchSummary | null } = { summary: null };
    let fetchIterator: AsyncIterator<PathSourceFetchedFile> | null = null;
    if (fetchRelPaths.length > 0) {
      fetchIterator = options.adapter
        .fetch(fetchRelPaths, {
          signal: ctx.signal,
          bandwidthLimitKbps: options.bandwidthLimitKbps ?? null,
          onWarning: (message) => addWarning(message),
          onCompletion: (summary) => {
            fetchCompletion.summary = {
              vanishedPaths: [...summary.vanishedPaths],
              changedPaths: [...summary.changedPaths],
            };
          },
        })
        [Symbol.asyncIterator]();
    }
    let peeked: IteratorResult<PathSourceFetchedFile> | null = null;
    const peekFetch = async (): Promise<IteratorResult<PathSourceFetchedFile>> => {
      if (!fetchIterator) {
        return { done: true, value: undefined };
      }
      if (peeked === null) peeked = await fetchIterator.next();
      return peeked;
    };

    const missingFromStream = new Map<string, string>();
    const producerChanged = new Map<string, string>();
    let nextFetchIndex = 0;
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

        const expectedPath = fetchRelPaths[nextFetchIndex];
        if (expectedPath !== entry.relPath) {
          throw new Error(
            `Internal error: fetch plan mismatch (${entry.relPath} vs ${String(expectedPath)})`
          );
        }
        let fetched: PathSourceFetchedFile | null = null;
        while (true) {
          const next = await peekFetch();
          if (next.done) {
            if (strict) strictFail(`${entry.relPath} is missing (not present in the fetched stream)`);
            missingFromStream.set(entry.relPath, 'not present in the fetched stream');
            nextFetchIndex += 1;
            break;
          }
          const item = next.value;
          const itemIndex = fetchIndexByPath.get(item.relPath);
          if (itemIndex === undefined) {
            throw new Error(
              `Source fetch returned unrequested path ${JSON.stringify(item.relPath)}`
            );
          }
          if (itemIndex < nextFetchIndex) {
            throw new Error(
              `Source fetch returned out-of-order path ${JSON.stringify(item.relPath)} (expected ${JSON.stringify(entry.relPath)})`
            );
          }
          if (itemIndex > nextFetchIndex) {
            if (strict) strictFail(`${entry.relPath} is missing (not present in the fetched stream)`);
            missingFromStream.set(entry.relPath, 'not present in the fetched stream');
            nextFetchIndex += 1;
            break;
          }
          peeked = null;
          nextFetchIndex += 1;
          if (item.kind === 'missing') {
            if (strict) strictFail(`${entry.relPath} is missing (${item.reason})`);
            missingFromStream.set(entry.relPath, item.reason);
          } else {
            fetched = item;
          }
          break;
        }
        if (!fetched) continue;

        const listed = entry;
        const actual = fetched.kind === 'file' ? fetched.entry : listed;
        const actualSize = actual.size;
        const metadataChanged = !fetchedMetadataMatches(listed, actual);
        if (strict && metadataChanged) {
          strictFail(`${entry.relPath} changed after it was listed`);
        }
        const tarEntry: TarEntry = {
          relPath: listed.relPath,
          type: 'f',
          size: actualSize,
          mtime: actual.mtime,
          mode: actual.mode,
          uid: actual.uid,
          gid: actual.gid,
          uname: actual.uname,
          gname: actual.gname,
          linkTarget: '',
        };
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
        const chunks = memberChunks as MemberChunkRef[] | null;
        if (chunks && chunks.length > 0) {
          nextFiles[entry.relPath] = {
            ...catalogMetadata(listed),
            chunks: chunks.map((chunk) => ({
              id: chunk.id,
              rawSize: chunk.rawSize,
              plainSha256: chunk.plainSha256,
            })),
          };
        }
        if (strict && (streamMismatch || actualSize !== listed.size)) {
          strictFail(`${entry.relPath} changed while being read`);
        }
        if (streamMismatch) {
          producerChanged.set(entry.relPath, 'content changed');
        } else if (actualSize !== listed.size) {
          producerChanged.set(entry.relPath, `size changed (${listed.size} -> ${actualSize})`);
        } else if (metadataChanged) {
          producerChanged.set(entry.relPath, 'metadata changed');
        }
      }

      // Drive the fetch iterator to done: this drains the remote tar stream,
      // awaits process completion and evaluates exit code/stderr before the
      // manifest is written. Errors here fail the run and commit no catalog.
      if (fetchIterator) {
        while (true) {
          const next = await peekFetch();
          if (next.done) break;
          const item = peeked!.value;
          peeked = null;
          if (item.kind === 'file') {
            for await (const _chunk of item.data) {
              // discard unexpected payload
            }
          }
          throw new Error(
            `Source fetch returned unexpected item for ${JSON.stringify(item.relPath)}`
          );
        }
      }

      ctx.signal.throwIfAborted();
      const adapterChanged = new Set(fetchCompletion.summary?.changedPaths ?? []);
      const vanished = new Set(fetchCompletion.summary?.vanishedPaths ?? []);
      if (strict && (adapterChanged.size > 0 || vanished.size > 0)) {
        const first = [...vanished, ...adapterChanged][0];
        strictFail(
          `${vanished.size} files vanished and ${adapterChanged.size} changed while being read (first: ${first})`
        );
      }
      const allChanged = new Set([...adapterChanged, ...producerChanged.keys()]);
      for (const relPath of allChanged) {
        delete nextFiles[relPath];
      }
      for (const [relPath, reason] of missingFromStream) {
        if (!vanished.has(relPath) && !adapterChanged.has(relPath)) {
          addWarning(`warning: ${relPath} is missing (${reason}); skipped`);
        }
      }
      for (const [relPath, reason] of producerChanged) {
        if (!adapterChanged.has(relPath)) {
          addWarning(
            `warning: ${relPath} changed while being read (${reason}); it will be fetched again next run`
          );
        }
      }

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
      sourceKind: expected.sourceKind,
      sourceServerId: expected.sourceServerId,
      sourcePath: expected.sourcePath,
      excludePatterns: [...expected.excludePatterns],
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
      if (hardlinkedFiles > 0) {
        lines.push(`Hardlinks stored as separate files: ${hardlinkedFiles}`);
      }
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
