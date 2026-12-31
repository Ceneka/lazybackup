import fs from 'fs/promises';
import { diskSpaceInfo, type DiskStatfsFn } from '@/lib/maintenance/disk-space';
import { RecoveryError } from './errors';

/** Upload checks run every 4 MiB until the file is complete. */
const SPACE_CHECK_CHUNK_BYTES = 4 * 1024 * 1024;
/** Keep a little room for SQLite/temp files while an upload is being written. */
const SPACE_HEADROOM_BYTES = 1024 * 1024;

export function validateRecoveryUploadName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 255 || /[\\/\0\r\n]/.test(trimmed)) {
    throw new RecoveryError('File name is not valid.', 400);
  }
  if (!/\.tar\.gz(?:\.age)?$/i.test(trimmed)) {
    throw new RecoveryError('Choose a .tar.gz or .tar.gz.age archive.', 400);
  }
  return trimmed;
}

function formatFree(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MiB`;
  return `${Math.max(0, Math.round(bytes / 1024))} KiB`;
}

export type ReceiveRecoveryUploadOptions = {
  body: ReadableStream<Uint8Array>;
  localPath: string;
  /** Directory whose filesystem must hold the archive (the upload temp dir). */
  directory: string;
  contentLength?: number | null;
  signal?: AbortSignal;
  /** Test seams. */
  statfn?: DiskStatfsFn;
};

/** Require `neededBytes` of free space on `directory`'s filesystem when known. */
export async function assertRecoveryDiskSpace(
  directory: string,
  neededBytes: number,
  statfn?: DiskStatfsFn
): Promise<void> {
  const info = await diskSpaceInfo(directory, statfn);
  if (!info) return;
  if (info.freeBytes >= neededBytes) return;
  throw new RecoveryError(
    `Not enough free disk space to save this archive: ${formatFree(info.freeBytes)} free on ${info.path}, ` +
      `${formatFree(neededBytes)} needed. Free some space and try again.`,
    507
  );
}

/**
 * Stream an uploaded archive to disk (never buffered) after checking there is
 * room for it. A failed or aborted upload leaves no file behind.
 */
export async function receiveRecoveryUpload(
  options: ReceiveRecoveryUploadOptions
): Promise<{ sizeBytes: number }> {
  const declared =
    options.contentLength != null &&
    Number.isSafeInteger(options.contentLength) &&
    options.contentLength >= 0
      ? options.contentLength
      : null;
  if (declared === 0) {
    throw new RecoveryError('The uploaded file is empty.', 400);
  }
  if (declared != null) {
    await assertRecoveryDiskSpace(
      options.directory,
      declared + SPACE_HEADROOM_BYTES,
      options.statfn
    );
  } else {
    await assertRecoveryDiskSpace(options.directory, SPACE_HEADROOM_BYTES, options.statfn);
  }

  const reader = options.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  let total = 0;
  let nextSpaceCheck = SPACE_CHECK_CHUNK_BYTES;
  try {
    options.signal?.throwIfAborted();
    handle = await fs.open(options.localPath, 'wx', 0o600);
    for (;;) {
      options.signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      options.signal?.throwIfAborted();
      if (!value || value.byteLength === 0) continue;
      if (declared != null && total + value.byteLength > declared) {
        throw new RecoveryError('The upload is larger than announced. Try again.', 400);
      }
      const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      let written = 0;
      while (written < buffer.byteLength) {
        const result = await handle.write(buffer, written, buffer.byteLength - written);
        written += result.bytesWritten;
      }
      total += buffer.byteLength;
      if (declared == null && total >= nextSpaceCheck) {
        nextSpaceCheck = total + SPACE_CHECK_CHUNK_BYTES;
        await assertRecoveryDiskSpace(
          options.directory,
          SPACE_HEADROOM_BYTES,
          options.statfn
        );
      }
    }
    options.signal?.throwIfAborted();
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // Already closed.
    }
    if (handle) await handle.close().catch(() => undefined);
    await fs.rm(options.localPath, { force: true }).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOSPC') {
      throw new RecoveryError(
        'Not enough free disk space to save this archive. Free some space and try again.',
        507
      );
    }
    if (error instanceof RecoveryError) throw error;
    if (options.signal?.aborted) throw new RecoveryError('Upload cancelled.', 400);
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
  }
  await handle?.close();
  if (total === 0) {
    await fs.rm(options.localPath, { force: true }).catch(() => undefined);
    throw new RecoveryError('The uploaded file is empty.', 400);
  }
  if (declared != null && total !== declared) {
    await fs.rm(options.localPath, { force: true }).catch(() => undefined);
    throw new RecoveryError('The upload ended early. Try again.', 400);
  }
  await fs.chmod(options.localPath, 0o600).catch(() => undefined);
  return { sizeBytes: total };
}
