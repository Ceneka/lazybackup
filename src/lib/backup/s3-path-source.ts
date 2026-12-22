/**
 * Incremental source adapter for deduplicated path backups from an S3 prefix.
 *
 * `list()` runs ListObjectsV2 under the normalized prefix and builds the same
 * tree the classic path archived (keys mapped through `confinedS3DownloadPath`,
 * folder markers skipped, escapes refused), applies the rsync-compatible
 * exclude matcher and synthesizes directory entries for intermediate prefixes.
 * Headers are deterministic: files 0644, directories 0755, uid/gid 0, empty
 * uname/gname, mtime = LastModified seconds (a directory takes the newest
 * mtime of its included descendants). The catalog metadata maps size → size,
 * LastModified seconds → mtime and the ETag → `ino` (ctime stays empty).
 *
 * `fetch()` streams only the requested objects, in order, through GetObject
 * with `IfMatch: <listed ETag>`. A 412 (changed since listing) refetches the
 * current version and builds the header from the response, so the producer
 * warns and leaves it out of the catalog; a 404 omits the object with a capped
 * warning; any other error, or a body that does not match Content-Length,
 * fails the run. Small objects are prefetched with bounded read-ahead (a few
 * requests in flight, a hard cap on buffered bytes) while the output order is
 * kept; large objects stream when their turn comes. Nothing touches the disk.
 */
import { GetObjectCommand } from '@aws-sdk/client-s3';
import path from 'path';
import { compareUtf8 } from '@/lib/dedup/utf8-order';
import { createExcludeMatcher } from '@/lib/backup/exclude-patterns';
import {
  confinedS3DownloadPath,
  listObjectsUnderPrefixWithClient,
  type S3ObjectInfo,
  type S3SendClient,
} from '@/lib/s3';
import { normalizeS3Prefix } from './destination';
import {
  IncrementalSourceFallbackError,
  emitFetchWarnings,
  type PathSourceAdapter,
  type PathSourceEntry,
  type PathSourceFetchedFile,
  type PathSourceListing,
} from './incremental-path-source';

export const S3_SOURCE_FILE_MODE = 0o644;
export const S3_SOURCE_DIR_MODE = 0o755;
/** Above this many objects the classic (staged) transfer is used instead. */
export const MAX_S3_SOURCE_OBJECTS = 1_000_000;

export type S3ReadAheadOptions = {
  /** GetObject requests in flight at once: prefetches use all but one, kept for the object streamed at its turn. */
  maxInFlight?: number;
  /** Hard cap on prefetched body bytes held in memory. */
  maxBufferedBytes?: number;
  /** Only objects up to this size are prefetched; larger ones stream at their turn. */
  smallObjectBytes?: number;
  /** How far ahead of the consumer prefetching may run (objects). */
  maxAheadObjects?: number;
};

export const S3_READ_AHEAD_DEFAULTS: Required<S3ReadAheadOptions> = {
  maxInFlight: 4,
  maxBufferedBytes: 32 * 1024 * 1024,
  smallObjectBytes: 4 * 1024 * 1024,
  maxAheadObjects: 256,
};

export type S3PathSourceListing = PathSourceListing & {
  /** Objects returned by ListObjectsV2 (folder markers excluded). */
  objectCount: number;
  /** Sum of listed object sizes (included objects only). */
  includedBytes: number;
  /** Objects left out by the exclude patterns. */
  excludedCount: number;
  /** Informational notes (duplicate keys mapping to one path, …). */
  notes: string[];
};

export type S3PathSourceOptions = {
  client: S3SendClient;
  bucket: string;
  /** Raw `sourcePath` (normalized here with `normalizeS3Prefix`). */
  prefix: string;
  readAhead?: S3ReadAheadOptions;
  maxObjects?: number;
  /** Test hook: observe buffered-byte accounting. */
  onBufferedBytes?: (bytes: number) => void;
};

export type S3PathSourceAdapter = Omit<PathSourceAdapter, 'list'> & {
  list(options?: {
    excludePatterns?: readonly string[];
    signal?: AbortSignal;
  }): Promise<S3PathSourceListing>;
};

type ListedObject = {
  key: string;
  relPath: string;
  /** ETag as listed (quoted) for IfMatch; '' when the provider sent none. */
  rawEtag: string;
  entry: PathSourceEntry;
};

/** ETag without surrounding quotes / weak prefix, for comparisons and the catalog. */
export function normalizeS3Etag(etag: string | undefined | null): string {
  if (!etag) return '';
  let value = etag.trim();
  if (value.startsWith('W/')) value = value.slice(2);
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  return value;
}

function mtimeSecondsString(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0';
  return String(Math.floor(ms / 1000));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function s3Url(bucket: string, key: string): string {
  return `s3://${bucket}/${key}`;
}

const MAPPING_ROOT = path.resolve('/__lazybackup_s3_source__');

/**
 * Relative archive path for an object key, with exactly the rules the classic
 * download used (`confinedS3DownloadPath`): null for an empty name, throws for
 * escapes / invalid characters.
 */
export function s3KeyToRelPath(key: string, prefix: string): string | null {
  const resolved = confinedS3DownloadPath(MAPPING_ROOT, key, prefix);
  if (resolved === null) return null;
  const rel = path.relative(MAPPING_ROOT, resolved).split(path.sep).join('/');
  if (!rel || rel === '.' || rel.startsWith('../')) {
    throw new Error('Invalid path');
  }
  return rel;
}

function fileEntry(relPath: string, obj: S3ObjectInfo): PathSourceEntry {
  return {
    relPath,
    type: 'f',
    size: obj.size,
    mtime: mtimeSecondsString(obj.lastModifiedMs),
    ctime: '',
    ino: normalizeS3Etag(obj.etag),
    nlink: 1,
    mode: S3_SOURCE_FILE_MODE,
    uid: 0,
    gid: 0,
    uname: '',
    gname: '',
    linkTarget: '',
  };
}

function dirEntry(relPath: string, mtimeSeconds: number): PathSourceEntry {
  return {
    relPath,
    type: 'd',
    size: 0,
    mtime: String(mtimeSeconds),
    ctime: '',
    ino: '',
    nlink: 1,
    mode: S3_SOURCE_DIR_MODE,
    uid: 0,
    gid: 0,
    uname: '',
    gname: '',
    linkTarget: '',
  };
}

function parentOf(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash === -1 ? '' : relPath.slice(0, slash);
}

function ancestorsOf(relPath: string): string[] {
  const out = [''];
  const segments = relPath.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    out.push(segments.slice(0, i).join('/'));
  }
  return out;
}

/**
 * Build the archive tree for a listed prefix (pure; exported for tests).
 * Returns the listing and the per-path object map used by `fetch()`.
 */
export function buildS3SourceListing(input: {
  bucket: string;
  prefix: string;
  objects: readonly S3ObjectInfo[];
  excludePatterns?: readonly string[];
  maxObjects?: number;
}): { listing: S3PathSourceListing; objects: Map<string, ListedObject> } {
  const prefix = normalizeS3Prefix(input.prefix);
  if (input.objects.length === 0) {
    throw new Error(`No objects found under s3://${input.bucket}/${prefix}`);
  }
  const maxObjects = input.maxObjects ?? MAX_S3_SOURCE_OBJECTS;
  if (input.objects.length > maxObjects) {
    throw new IncrementalSourceFallbackError(
      `S3 prefix has too many objects for incremental listing (${input.objects.length} > ${maxObjects})`
    );
  }

  // Classic download semantics: keys are processed in listing order and a
  // later key mapping to the same path overwrites the earlier one.
  const byRel = new Map<string, S3ObjectInfo>();
  const duplicates: string[] = [];
  for (const obj of input.objects) {
    let relPath: string | null;
    try {
      relPath = s3KeyToRelPath(obj.key, prefix);
    } catch (error) {
      throw new Error(
        `Unsafe S3 object key ${JSON.stringify(obj.key)} under ${s3Url(input.bucket, prefix)}: ${describeError(error)}`
      );
    }
    if (relPath === null) continue;
    if (byRel.has(relPath)) duplicates.push(relPath);
    byRel.set(relPath, obj);
  }

  const dirs = new Set<string>();
  for (const relPath of byRel.keys()) {
    for (const ancestor of ancestorsOf(relPath)) {
      if (ancestor) dirs.add(ancestor);
    }
  }
  for (const relPath of byRel.keys()) {
    if (dirs.has(relPath)) {
      throw new Error(
        `S3 source has both an object and a folder at ${JSON.stringify(relPath)} (${s3Url(input.bucket, byRel.get(relPath)!.key)})`
      );
    }
  }

  const matcher = createExcludeMatcher(input.excludePatterns ?? []);
  const dirExcluded = new Map<string, boolean>();
  const isDirExcluded = (dir: string): boolean => {
    if (!dir) return false;
    const cached = dirExcluded.get(dir);
    if (cached !== undefined) return cached;
    const value = isDirExcluded(parentOf(dir)) || matcher(dir, true);
    dirExcluded.set(dir, value);
    return value;
  };

  // Directory mtime: newest included descendant, else newest descendant.
  const newestIncluded = new Map<string, number>();
  const newestAny = new Map<string, number>();
  const bump = (map: Map<string, number>, dir: string, value: number): void => {
    const current = map.get(dir);
    if (current === undefined || value > current) map.set(dir, value);
  };

  const objects = new Map<string, ListedObject>();
  const entries: PathSourceEntry[] = [];
  let excludedCount = 0;
  let includedBytes = 0;
  for (const [relPath, obj] of byRel) {
    const entry = fileEntry(relPath, obj);
    const seconds = Number(entry.mtime);
    const included = !isDirExcluded(parentOf(relPath)) && !matcher(relPath, false);
    for (const ancestor of ancestorsOf(relPath)) {
      bump(newestAny, ancestor, seconds);
      if (included) bump(newestIncluded, ancestor, seconds);
    }
    if (!included) {
      excludedCount += 1;
      continue;
    }
    includedBytes += obj.size;
    entries.push(entry);
    objects.set(relPath, { key: obj.key, relPath, rawEtag: obj.etag ?? '', entry });
  }
  const dirMtime = (dir: string): number =>
    newestIncluded.get(dir) ?? newestAny.get(dir) ?? 0;
  for (const dir of dirs) {
    if (isDirExcluded(dir)) continue;
    entries.push(dirEntry(dir, dirMtime(dir)));
  }
  entries.sort((a, b) => compareUtf8(a.relPath, b.relPath));

  const notes: string[] = [];
  if (duplicates.length > 0) {
    const unique = [...new Set(duplicates)];
    notes.push(
      `S3 source: ${unique.length} paths have more than one object key (e.g. ${JSON.stringify(unique[0])}); the last listed key is used`
    );
  }

  return {
    listing: {
      root: dirEntry('', dirMtime('')),
      entries,
      skippedSpecial: 0,
      vanishedDuringListing: 0,
      objectCount: input.objects.length,
      includedBytes,
      excludedCount,
      notes,
    },
    objects,
  };
}

type GetObjectResult =
  | { kind: 'missing' }
  | {
      kind: 'ok';
      entry: PathSourceEntry;
      contentLength: number;
      body: AsyncIterable<Uint8Array> & { destroy?: (error?: Error) => void };
    };

function httpStatusOf(error: unknown): number | undefined {
  const meta = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata;
  return meta?.httpStatusCode;
}

function isNotFound(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return httpStatusOf(error) === 404 || name === 'NoSuchKey' || name === 'NotFound';
}

function isPreconditionFailed(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return httpStatusOf(error) === 412 || name === 'PreconditionFailed';
}

function destroyBody(body: unknown): void {
  const destroy = (body as { destroy?: (error?: Error) => void } | null)?.destroy;
  if (typeof destroy === 'function') {
    try {
      destroy.call(body);
    } catch {
      // Already closed.
    }
  }
}

function toBuffer(chunk: Uint8Array | string): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk);
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/**
 * Stream a GetObject body and fail when it does not match Content-Length.
 * The body is destroyed when the consumer stops early or on abort.
 */
async function* readBodyExact(
  body: AsyncIterable<Uint8Array>,
  contentLength: number,
  label: string,
  signal: AbortSignal
): AsyncGenerator<Buffer> {
  let total = 0;
  let ended = false;
  const onAbort = () => destroyBody(body);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for await (const raw of body) {
      signal.throwIfAborted();
      const chunk = toBuffer(raw);
      total += chunk.length;
      if (total > contentLength) {
        throw new Error(
          `S3 object body is longer than its Content-Length (${contentLength} bytes): ${label}`
        );
      }
      if (chunk.length > 0) yield chunk;
    }
    ended = true;
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!ended) destroyBody(body);
  }
  signal.throwIfAborted();
  if (total < contentLength) {
    throw new Error(
      `S3 object body is shorter than its Content-Length (${total} of ${contentLength} bytes): ${label}`
    );
  }
}

export function createS3PathSourceAdapter(options: S3PathSourceOptions): S3PathSourceAdapter {
  const bucket = options.bucket;
  const prefix = normalizeS3Prefix(options.prefix);
  const readAhead = { ...S3_READ_AHEAD_DEFAULTS, ...(options.readAhead ?? {}) };
  readAhead.maxInFlight = Math.max(1, Math.floor(readAhead.maxInFlight));
  let listedObjects: Map<string, ListedObject> | null = null;

  async function getObject(
    obj: ListedObject,
    signal: AbortSignal
  ): Promise<GetObjectResult> {
    const label = s3Url(bucket, obj.key);
    const send = async (ifMatch: string | undefined) =>
      options.client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: obj.key,
          ...(ifMatch ? { IfMatch: ifMatch } : {}),
        }),
        { abortSignal: signal }
      );
    let response: any;
    try {
      response = await send(obj.rawEtag || undefined);
    } catch (error) {
      signal.throwIfAborted();
      if (isNotFound(error)) return { kind: 'missing' };
      if (!isPreconditionFailed(error)) {
        throw new Error(`Cannot read ${label}: ${describeError(error)}`);
      }
      // Changed since listing: back up the current version; the header comes
      // from this response so it matches the bytes, and the producer keeps it
      // out of the catalog (it is fetched again next run).
      try {
        response = await send(undefined);
      } catch (retryError) {
        signal.throwIfAborted();
        if (isNotFound(retryError)) return { kind: 'missing' };
        throw new Error(`Cannot read ${label}: ${describeError(retryError)}`);
      }
    }
    if (!response?.Body) {
      throw new Error(`Empty body for ${label}`);
    }
    const contentLength = response.ContentLength;
    if (typeof contentLength !== 'number' || !Number.isSafeInteger(contentLength) || contentLength < 0) {
      destroyBody(response.Body);
      throw new Error(`S3 GetObject returned no usable Content-Length for ${label}`);
    }
    const responseEtag = normalizeS3Etag(response.ETag);
    const listedEtag = obj.entry.ino;
    let entry: PathSourceEntry;
    if (!listedEtag || !responseEtag || responseEtag === listedEtag) {
      // Same version as listed: keep the listed metadata so the header is the
      // one the next listing reproduces (LastModified precision differs
      // between ListObjectsV2 and GetObject on some providers).
      entry = { ...obj.entry, size: contentLength };
    } else {
      const lastModified: unknown = response.LastModified;
      const ms =
        lastModified instanceof Date
          ? lastModified.getTime()
          : Number(Date.parse(String(lastModified ?? '')));
      entry = {
        ...obj.entry,
        size: contentLength,
        mtime: Number.isFinite(ms) && ms > 0 ? mtimeSecondsString(ms) : obj.entry.mtime,
        ino: responseEtag,
      };
    }
    return { kind: 'ok', entry, contentLength, body: response.Body };
  }

  return {
    kind: 's3',
    async list(listOptions = {}): Promise<S3PathSourceListing> {
      const signal = listOptions.signal;
      signal?.throwIfAborted();
      const objects = await listObjectsUnderPrefixWithClient(
        options.client,
        bucket,
        prefix,
        { signal }
      );
      signal?.throwIfAborted();
      const built = buildS3SourceListing({
        bucket,
        prefix,
        objects,
        excludePatterns: listOptions.excludePatterns,
        maxObjects: options.maxObjects,
      });
      listedObjects = built.objects;
      return built.listing;
    },
    async *fetch(relPaths, fetchOptions = {}): AsyncIterable<PathSourceFetchedFile> {
      if (!listedObjects) {
        throw new Error('S3 source must be listed before fetching');
      }
      const outer = fetchOptions.signal;
      outer?.throwIfAborted();
      const controller = new AbortController();
      const onOuterAbort = () => controller.abort(outer?.reason);
      outer?.addEventListener('abort', onOuterAbort, { once: true });
      const signal = controller.signal;

      const objs = relPaths.map((relPath) => {
        const obj = listedObjects!.get(relPath);
        if (!obj) throw new Error(`S3 source fetch for unlisted path ${JSON.stringify(relPath)}`);
        return obj;
      });
      const total = objs.length;
      const vanished: string[] = [];

      type Prefetched =
        | { kind: 'missing' }
        | { kind: 'deferred' }
        | { kind: 'buffered'; entry: PathSourceEntry; chunks: Buffer[]; bytes: number };
      const slots: Array<Promise<Prefetched> | undefined> = new Array(total);
      const reservations = new Array<number>(total).fill(0);
      let reservedBytes = 0;
      let prefetchInFlight = 0;
      let head = 0;
      let scan = 0;
      let failed = false;

      const setReserved = (index: number, bytes: number): void => {
        reservedBytes += bytes - reservations[index]!;
        reservations[index] = bytes;
        options.onBufferedBytes?.(reservedBytes);
      };

      const prefetch = async (index: number): Promise<Prefetched> => {
        const obj = objs[index]!;
        try {
          const result = await getObject(obj, signal);
          if (result.kind === 'missing') return { kind: 'missing' };
          const fits =
            result.contentLength <= readAhead.smallObjectBytes &&
            reservedBytes - reservations[index]! + result.contentLength <=
              readAhead.maxBufferedBytes;
          if (!fits) {
            // Changed to a larger object since listing: fetch it again when
            // its turn comes instead of buffering it.
            destroyBody(result.body);
            return { kind: 'deferred' };
          }
          setReserved(index, result.contentLength);
          const chunks: Buffer[] = [];
          let bytes = 0;
          for await (const chunk of readBodyExact(
            result.body,
            result.contentLength,
            s3Url(bucket, obj.key),
            signal
          )) {
            chunks.push(chunk);
            bytes += chunk.length;
          }
          return { kind: 'buffered', entry: result.entry, chunks, bytes };
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          prefetchInFlight -= 1;
          schedule();
        }
      };

      function schedule(): void {
        if (failed || signal.aborted) return;
        if (scan < head) scan = head;
        // One request slot stays free for the object being streamed at its turn.
        const prefetchSlots = Math.max(1, readAhead.maxInFlight - 1);
        while (
          scan < total &&
          scan - head < readAhead.maxAheadObjects &&
          prefetchInFlight < prefetchSlots
        ) {
          const index = scan;
          const size = objs[index]!.entry.size;
          if (size > readAhead.smallObjectBytes) {
            // Large objects stream at their turn; keep prefetching past them.
            scan += 1;
            continue;
          }
          if (reservedBytes + size > readAhead.maxBufferedBytes) break;
          setReserved(index, size);
          prefetchInFlight += 1;
          const promise = prefetch(index);
          promise.catch(() => {});
          slots[index] = promise;
          scan += 1;
        }
      }

      const release = (index: number): void => {
        setReserved(index, 0);
        slots[index] = undefined;
      };

      let completed = false;
      try {
        for (head = 0; head < total; head += 1) {
          signal.throwIfAborted();
          schedule();
          const index = head;
          const obj = objs[index]!;
          const pending = slots[index];
          const result: Prefetched | null = pending ? await pending : null;
          if (result?.kind === 'buffered') {
            const buffered = result;
            const data: AsyncIterable<Buffer> = (async function* () {
              try {
                for (const chunk of buffered.chunks) {
                  signal.throwIfAborted();
                  yield chunk;
                }
              } finally {
                buffered.chunks.length = 0;
                release(index);
                schedule();
              }
            })();
            yield { kind: 'file', relPath: obj.relPath, entry: buffered.entry, data };
            continue;
          }
          if (result) release(index);
          if (result?.kind === 'missing') {
            vanished.push(obj.relPath);
            continue;
          }
          // Not prefetched (large or outside the window) or deferred: stream now.
          const direct = await getObject(obj, signal);
          if (direct.kind === 'missing') {
            vanished.push(obj.relPath);
            continue;
          }
          const body = direct.body;
          const contentLength = direct.contentLength;
          const label = s3Url(bucket, obj.key);
          const data: AsyncIterable<Buffer> = (async function* () {
            try {
              yield* readBodyExact(body, contentLength, label, signal);
            } finally {
              destroyBody(body);
              schedule();
            }
          })();
          yield { kind: 'file', relPath: obj.relPath, entry: direct.entry, data };
        }
        completed = true;
      } finally {
        outer?.removeEventListener('abort', onOuterAbort);
        if (!completed) {
          failed = true;
          controller.abort(new Error('S3 source fetch stopped'));
          await Promise.allSettled(slots.filter(Boolean) as Promise<Prefetched>[]);
        }
      }
      outer?.throwIfAborted();
      emitFetchWarnings({ vanishedPaths: vanished, changedPaths: [] }, fetchOptions.onWarning);
      fetchOptions.onCompletion?.({ vanishedPaths: [...vanished], changedPaths: [] });
    },
  };
}

/** Catalog source identity for an S3 source: profile id + endpoint + bucket. */
export function s3SourceCatalogServerId(input: {
  profileId: string | null | undefined;
  endpoint: string;
  bucket: string;
}): string {
  return `s3:${input.profileId ?? ''}|${input.endpoint}|${input.bucket}`;
}
