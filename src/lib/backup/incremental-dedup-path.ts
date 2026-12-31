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
  DEDUP_CATALOG_MISMATCH_LABEL,
  DedupCatalogCorruptError,
  dedupCatalogHeader,
  dedupCatalogMismatch,
  dedupCatalogRefModeForRecordBytes,
  normalizeDedupCatalogExcludePatterns,
  openDedupCatalogReader,
  openDedupCatalogWriter,
  type DedupCatalogExpected,
  type DedupCatalogFileMeta,
  type DedupCatalogHeader,
  type DedupCatalogLocationOptions,
  type DedupCatalogReader,
  type DedupCatalogWriter,
} from '@/lib/dedup/catalog';
import type {
  MemberChunkRefSink,
  MemberItem,
  MemberProducerContext,
} from '@/lib/dedup/land';
import { RefArena } from '@/lib/dedup/ref-arena';
import { compareUtf8 } from '@/lib/dedup/utf8-order';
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

function catalogMetadata(entry: PathSourceEntry): DedupCatalogFileMeta {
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
  stored: DedupCatalogFileMeta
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

/**
 * GNU find prints the numeric id when an owner has no name, while GNU tar
 * leaves the header name empty for the same owner. A real numeric user name
 * also appears as that number in both, so compare those two forms only.
 */
function ownerNameMatches(listed: string, actual: string, id: number): boolean {
  const numeric = String(id);
  return (listed === numeric ? '' : listed) === (actual === numeric ? '' : actual);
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
    !ownerNameMatches(listed.uname, actual.uname, listed.uid) ||
    !ownerNameMatches(listed.gname, actual.gname, listed.gid)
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

const ACTION_HEADER = 0;
const ACTION_REUSE = 1;
const ACTION_FETCH = 2;

/** Index of `relPath` in the sorted `paths`, or -1. */
function sortedIndexOf(paths: readonly string[], relPath: string): number {
  let low = 0;
  let high = paths.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const order = compareUtf8(paths[mid]!, relPath);
    if (order === 0) return mid;
    if (order < 0) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
}

/** Everything the commit needs, kept compact (entries are the listing's own objects). */
type CatalogCommitState = {
  header: DedupCatalogHeader;
  ordered: readonly PathSourceEntry[];
  refStart: Uint32Array;
  refCount: Uint32Array;
  arena: RefArena;
  excluded: ReadonlySet<string>;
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
  let commitState: CatalogCommitState | null = null;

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
    const recordBytes = ctx.packedRefBytes;
    const refMode = dedupCatalogRefModeForRecordBytes(recordBytes);
    const header = dedupCatalogHeader(expected, refMode);

    // Open the stored catalog (header only); file lines are streamed below.
    let reader: DedupCatalogReader | null = null;
    let catalogWarning: string | null = null;
    const opened = await openDedupCatalogReader(options.configId, options.catalog ?? {});
    try {
      if (opened.status === 'ok') {
        const mismatch =
          dedupCatalogMismatch(opened.reader.header, expected) ??
          (opened.reader.header.refMode !== refMode ? 'key' : null);
        if (mismatch) {
          catalogWarning = `catalog reset (${DEDUP_CATALOG_MISMATCH_LABEL[mismatch]}); fetching all files`;
          await opened.reader.close();
        } else {
          reader = opened.reader;
        }
      } else if (opened.status === 'legacy') {
        catalogWarning = `catalog reset (${opened.reason}); fetching all files`;
      } else if (opened.status === 'corrupt') {
        catalogWarning = `catalog unreadable (${opened.reason}); fetching all files`;
      } else if (opened.status === 'missing') {
        catalogWarning = 'catalog not found; fetching all files';
      } else {
        catalogWarning = 'catalog disabled (no instance data directory); fetching all files';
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
      skippedSpecial = listing.skippedSpecial;
      hardlinkedFiles = 0;
      const ordered: PathSourceEntry[] = [listing.root];
      listedCount = listing.root.type === 'd' ? listing.entries.length : 1;
      if (listing.root.type === 'f' && listing.root.nlink > 1) hardlinkedFiles += 1;
      const sortedEntries = [...listing.entries].sort((a, b) =>
        compareUtf8(a.relPath, b.relPath)
      );
      for (const entry of sortedEntries) {
        if (entry.type === 'f' && entry.nlink > 1) hardlinkedFiles += 1;
        ordered.push(entry);
      }

      // Plan with a merge-join of the sorted listing and the sorted catalog
      // stream. Reused refs go straight into the arena; nothing is keyed by path.
      const count = ordered.length;
      const actions = new Uint8Array(count);
      const refStart = new Uint32Array(count);
      const refCount = new Uint32Array(count);
      const arena = new RefArena(recordBytes);
      const plan = async (catalog: DedupCatalogReader | null): Promise<void> => {
        reusedFiles = 0;
        arena.truncate(0);
        refStart.fill(0);
        refCount.fill(0);
        let head = catalog ? await catalog.nextFile() : null;
        for (let index = 0; index < count; index += 1) {
          if ((index & 1023) === 0) ctx.signal.throwIfAborted();
          const entry = ordered[index]!;
          if (entry.type !== 'f') {
            actions[index] = ACTION_HEADER;
            continue;
          }
          while (head && compareUtf8(head.relPath, entry.relPath) < 0) {
            head = await catalog!.nextFile();
          }
          if (head && head.relPath === entry.relPath && fileMetadataMatches(entry, head)) {
            const start = arena.length;
            let allPresent = true;
            await catalog!.readRefs((records) => {
              if (!allPresent) return;
              for (let offset = 0; offset < records.byteLength; offset += recordBytes) {
                if (!ctx.hasChunkId(records, offset + 4)) {
                  allPresent = false;
                  return;
                }
              }
              arena.pushRecords(records);
            });
            head = await catalog!.nextFile();
            if (allPresent && arena.length > start) {
              actions[index] = ACTION_REUSE;
              refStart[index] = start;
              refCount[index] = arena.length - start;
              reusedFiles += 1;
              continue;
            }
            arena.truncate(start);
          }
          actions[index] = ACTION_FETCH;
        }
        // Read to the trailer: a truncated or tampered catalog reuses nothing.
        while (head) head = await catalog!.nextFile();
      };
      if (reader) {
        try {
          await plan(reader);
        } catch (error) {
          if (!(error instanceof DedupCatalogCorruptError)) throw error;
          catalogWarning = `catalog unreadable (${error.message}); fetching all files`;
          await plan(null);
        } finally {
          await reader.close();
          reader = null;
        }
      } else {
        await plan(null);
      }
      if (catalogWarning) addWarning(catalogWarning);
      if (vanishedDuringListing > 0) {
        addWarning(`${vanishedDuringListing} entries vanished during listing; skipped`);
      }
      ctx.signal.throwIfAborted();

      const fetchRelPaths: string[] = [];
      for (let index = 0; index < count; index += 1) {
        if (actions[index] === ACTION_FETCH) fetchRelPaths.push(ordered[index]!.relPath);
      }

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
      const pushChunkRef: MemberChunkRefSink = (rawSize, id, idOffset, plain, plainOffset) => {
        arena.push(rawSize, id, idOffset, plain, plainOffset);
      };
      let nextFetchIndex = 0;
      try {
        for (let index = 0; index < count; index += 1) {
          ctx.signal.throwIfAborted();
          const entry = ordered[index]!;
          const action = actions[index];
          if (action === ACTION_HEADER) {
            yield {
              kind: 'bytes',
              data: tarMemberBytes(entry, options.rootName),
            };
            continue;
          }
          if (action === ACTION_REUSE) {
            for (const records of arena.segments(refStart[index]!, refCount[index]!)) {
              yield { kind: 'reusePacked', records };
            }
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
            const itemIndex =
              item.relPath === expectedPath
                ? nextFetchIndex
                : sortedIndexOf(fetchRelPaths, item.relPath);
            if (itemIndex < 0) {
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
          fetchedFiles += 1;
          fetchedBytes += actualSize;
          const start = arena.length;
          yield {
            kind: 'bytes',
            data: tarMemberBytes(tarEntry, options.rootName, fetched.data, {
              onStreamMismatch: () => {
                streamMismatch = true;
              },
            }),
            onChunkRef: pushChunkRef,
          };
          // Land consumed the member's bytes (reporting each chunk) before resuming us.
          if (arena.length > start) {
            refStart[index] = start;
            refCount[index] = arena.length - start;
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
        const excluded = new Set([...adapterChanged, ...producerChanged.keys()]);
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

        commitState = { header, ordered, refStart, refCount, arena, excluded };
      } finally {
        if (fetchIterator) {
          try {
            await fetchIterator.return?.();
          } catch {
            // Fetch cleanup errors are not run errors.
          }
        }
      }
    } finally {
      if (reader) await reader.close();
    }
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
      const state = commitState;
      if (!state) return null;
      commitState = null;
      let writer: DedupCatalogWriter | null = null;
      try {
        writer = await openDedupCatalogWriter(
          options.configId,
          state.header,
          options.catalog ?? {}
        );
        if (!writer) return null;
        const { ordered, refStart, refCount, arena, excluded } = state;
        for (let index = 0; index < ordered.length; index += 1) {
          const refs = refCount[index]!;
          if (refs === 0) continue;
          const entry = ordered[index]!;
          if (excluded.has(entry.relPath)) continue;
          await writer.addFile(
            entry.relPath,
            catalogMetadata(entry),
            refs,
            arena.segments(refStart[index]!, refs)
          );
        }
        await writer.commit();
        return null;
      } catch (error) {
        if (writer) await writer.abort().catch(() => {});
        const message = error instanceof Error ? error.message : String(error);
        return `Incremental catalog write failed: ${message}`;
      }
    },
  };
}
