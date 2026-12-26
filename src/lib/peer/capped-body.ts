import { createHash } from 'crypto';
import { createWriteStream, type Dirent } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import {
  parseContentLengthHeader,
  PEER_UPLOAD_HARD_CAP_BYTES,
  PeerUploadLimitError,
} from './upload-limit';
import { commitDurably, durable } from './durable';

export type CappedBodyResult = {
  tempPath: string;
  size: number;
  sha256: string;
  cleanup: () => Promise<void>;
};

/** Prefix of every upload temp dir; sweeps only touch entries with it. */
export const PEER_UPLOAD_TEMP_PREFIX = 'lb-peer-upload-';

/**
 * Stream a request body to a temp file, aborting if it exceeds `maxBytes`.
 * `tempRoot` should be on the same filesystem as the final destination (peer
 * uploads pass the peers staging dir) so the rename is atomic and the disk
 * check covers the temp bytes. Defaults to the OS temp dir.
 * Caller must `cleanup()` (unlinks the temp dir).
 */
export async function writeCappedBodyToTempFile(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  tempRoot: string = os.tmpdir()
): Promise<CappedBodyResult> {
  if (!body) {
    throw new PeerUploadLimitError('Missing request body', 400);
  }
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new PeerUploadLimitError('Invalid upload size limit', 400);
  }

  const dir = await fs.mkdtemp(path.join(tempRoot, PEER_UPLOAD_TEMP_PREFIX));
  const tempPath = path.join(dir, 'body');
  const hash = createHash('sha256');
  let size = 0;

  const cleanup = async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  };

  const nodeReadable = Readable.fromWeb(body as never);

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const out = createWriteStream(tempPath);

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        nodeReadable.destroy();
        out.destroy();
        reject(err);
      };

      nodeReadable.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (size + chunk.byteLength > maxBytes) {
          fail(
            new PeerUploadLimitError(
              `Upload exceeds maximum of ${maxBytes} bytes`,
              413
            )
          );
          return;
        }
        size += chunk.byteLength;
        hash.update(chunk);
        const ok = out.write(chunk);
        if (!ok) {
          nodeReadable.pause();
          out.once('drain', () => nodeReadable.resume());
        }
      });
      nodeReadable.on('error', fail);
      nodeReadable.on('end', () => {
        if (settled) return;
        out.end();
      });
      out.on('error', fail);
      out.on('finish', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
    });
  } catch (error) {
    await cleanup();
    throw error;
  }

  return {
    tempPath,
    size,
    sha256: hash.digest('hex'),
    cleanup,
  };
}

/**
 * Remove `PEER_UPLOAD_TEMP_PREFIX` dirs under `root` whose newest file is older
 * than `maxAgeMs`. A large upload keeps writing `body`, so its mtime stays
 * fresh and an active upload is never mistaken for an orphan.
 */
export async function sweepStaleUploadTemps(
  root: string,
  maxAgeMs: number,
  nowMs: number = Date.now()
): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(PEER_UPLOAD_TEMP_PREFIX)) continue;
    const full = path.join(root, entry.name);
    try {
      let newest = (await fs.stat(full)).mtimeMs;
      for (const child of await fs.readdir(full).catch(() => [])) {
        const stat = await fs.stat(path.join(full, child)).catch(() => null);
        if (stat && stat.mtimeMs > newest) newest = stat.mtimeMs;
      }
      if (nowMs - newest < maxAgeMs) continue;
      await fs.rm(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Another process may have cleaned it up already.
    }
  }
  return removed;
}

/**
 * Startup hygiene: a crash between mkdtemp and the finally-cleanup leaves upload
 * temps behind. Sweeps the OS temp dir (legacy location) plus any `extraRoots`
 * (the peers staging dir now holds new uploads).
 */
export async function sweepOrphanPeerUploadTemps(
  maxAgeMs = 3600 * 1000,
  nowMs = Date.now(),
  extraRoots: string[] = []
): Promise<number> {
  let removed = 0;
  for (const root of [os.tmpdir(), ...extraRoots]) {
    removed += await sweepStaleUploadTemps(root, maxAgeMs, nowMs);
  }
  return removed;
}

export async function moveCappedTempToDest(
  tempPath: string,
  destPath: string
): Promise<void> {
  // Same-filesystem moves are atomic and avoid holding two copies of a large
  // peer upload (temp + destination) at once. Fall back for /tmp on another FS.
  // Flushed to disk first: the sender deletes its copy once we acknowledge.
  try {
    await commitDurably(tempPath, destPath);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV' && code !== 'EEXIST' && code !== 'EPERM' && code !== 'ENOTEMPTY') {
      throw error;
    }
  }
  await fs.copyFile(tempPath, destPath);
  await durable.syncFile(destPath);
  await durable.syncDir(path.dirname(destPath));
}

/** Stream an outbound peer response to disk with declared and actual byte ceilings. */
export async function writeCappedResponseToFile(options: {
  response: Response;
  destPath: string;
  maxBytes?: number;
  expectedBytes?: number;
  /** Temp dir parent; pass a dir on the destination's filesystem. Defaults to the OS temp dir. */
  tempRoot?: string;
}): Promise<{ size: number; sha256: string }> {
  // Next.js strips Content-Length from streamed route responses (and proxies
  // may re-chunk), so a known expected size stands in; the byte count is still
  // checked against it below.
  const declared =
    parseContentLengthHeader(options.response.headers.get('content-length')) ??
    options.expectedBytes ??
    null;
  const maxBytes = options.maxBytes ?? PEER_UPLOAD_HARD_CAP_BYTES;
  if (declared != null && declared > maxBytes) {
    throw new PeerUploadLimitError(`Peer response exceeds maximum of ${maxBytes} bytes`, 413);
  }
  if (options.expectedBytes != null && declared != null && declared !== options.expectedBytes) {
    throw new PeerUploadLimitError(
      `Peer response size mismatch: expected ${options.expectedBytes}, declared ${declared}`,
      502
    );
  }
  // Unknown length (no header, no expected size): the stream is still capped.
  const ingested = await writeCappedBodyToTempFile(
    options.response.body,
    declared ?? maxBytes,
    options.tempRoot
  );
  try {
    if (declared != null && ingested.size !== declared) {
      throw new PeerUploadLimitError(
        `Content-Length mismatch: declared ${declared} bytes, received ${ingested.size}`,
        502
      );
    }
    await moveCappedTempToDest(ingested.tempPath, options.destPath);
    return { size: ingested.size, sha256: ingested.sha256 };
  } finally {
    await ingested.cleanup();
  }
}

/** Test helper: stream a buffer through the same cap path. */
export async function writeCappedBufferToTempFile(
  data: Buffer,
  maxBytes: number
): Promise<CappedBodyResult> {
  const stream = Readable.toWeb(Readable.from(data)) as ReadableStream<Uint8Array>;
  return writeCappedBodyToTempFile(stream, maxBytes);
}
