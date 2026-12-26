import { createHash, randomUUID } from 'crypto';
import fs from 'fs/promises';
import { createWriteStream } from 'fs';
import path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { commitDurably } from './durable';

export const BRO_OBJECT_HARD_CAP_BYTES = 32 * 1024 * 1024 * 1024;

/** Exactly the temp names `streamResponseToFile` creates: `<object>.partial-<uuid>`. */
const PARTIAL_FILE_RE = /\.partial-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Remove temp files left by a crash mid-download. An object's own name may
 * contain `.partial-` (it comes from the friend's file names), so only the
 * exact temp pattern counts, and an object the index knows is never touched.
 * Walks the objects dir without following symlinks so a stray link can never
 * delete files outside the share folder.
 */
export async function sweepPartialFiles(
  objectsDir: string,
  isStored: (key: string) => boolean = () => false
): Promise<number> {
  let removed = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, `${prefix}${entry.name}/`);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!PARTIAL_FILE_RE.test(entry.name)) continue;
      if (isStored(`${prefix}${entry.name}`)) continue;
      try {
        await fs.unlink(full);
        removed += 1;
      } catch {
        /* already gone */
      }
    }
  };
  await walk(objectsDir, '');
  return removed;
}

/** Minimum gap between two progress callbacks; the final byte count always reports. */
export const PROGRESS_INTERVAL_MS = 250;

export type DownloadProgress = (bytesDone: number, bytesTotal: number) => void;

export async function streamResponseToFile(options: {
  response: Response;
  destPath: string;
  maxBytes: number;
  expectedBytes?: number;
  /** Throttled byte counts for the UI. Never throws into the transfer. */
  onProgress?: DownloadProgress;
  progressIntervalMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}): Promise<{ size: number; sha256: string }> {
  const rawLength = options.response.headers.get('content-length')?.trim();
  let declared: number;
  if (rawLength && /^\d+$/.test(rawLength)) {
    declared = Number(rawLength);
  } else if (options.expectedBytes != null) {
    // Reverse proxies (and some HTTP stacks) re-chunk streamed bodies and drop
    // Content-Length. The host already told us the size in the work list, so
    // cap the stream at that and verify the byte count below.
    declared = options.expectedBytes;
  } else {
    throw new Error('Peer response requires Content-Length');
  }
  if (!Number.isSafeInteger(declared) || declared > options.maxBytes) {
    throw new Error(`Peer response exceeds maximum of ${options.maxBytes} bytes`);
  }
  if (options.expectedBytes != null && declared !== options.expectedBytes) {
    throw new Error(
      `Peer response size mismatch: expected ${options.expectedBytes}, declared ${declared}`
    );
  }
  if (!options.response.body) throw new Error('Peer response body is missing');

  const createdDir = await fs.mkdir(path.dirname(options.destPath), { recursive: true });
  const tempPath = `${options.destPath}.partial-${randomUUID()}`;
  const hash = createHash('sha256');
  let size = 0;
  const onProgress = options.onProgress;
  const intervalMs = options.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
  const clock = options.now ?? Date.now;
  let lastReportAt = Number.NEGATIVE_INFINITY;
  let lastReportedSize = -1;
  const report = (force: boolean) => {
    if (!onProgress || size === lastReportedSize) return;
    const now = clock();
    if (!force && now - lastReportAt < intervalMs) return;
    lastReportAt = now;
    lastReportedSize = size;
    try {
      onProgress(size, declared);
    } catch {
      /* a UI callback must never fail the download */
    }
  };
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.byteLength;
      if (size > declared || size > options.maxBytes) {
        callback(new Error(`Peer response exceeds maximum of ${options.maxBytes} bytes`));
        return;
      }
      hash.update(chunk);
      report(size >= declared);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      Readable.fromWeb(options.response.body as never),
      limiter,
      createWriteStream(tempPath, { flags: 'wx' })
    );
    if (size !== declared) {
      throw new Error(`Download size mismatch: expected ${declared} bytes, received ${size}`);
    }
    report(true);
    await commitDurably(tempPath, options.destPath, createdDir);
    return { size, sha256: hash.digest('hex') };
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}
