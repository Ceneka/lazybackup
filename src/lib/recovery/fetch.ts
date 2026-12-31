import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { getRecall, consumeRecallArtifact, ensureRecall, waitForRecall } from '@/lib/peer/recall';
import { RecoveryError } from './errors';
import { recoveryWorkDir } from './paths';

/** Give the friend up to a day to bring the archive online. */
const FETCH_DEADLINE_MS = 24 * 3600 * 1000;
const WAIT_SLICE_MS = 60 * 1000;
/** Progress updates at most this often; polling reads the job in memory. */
const PROGRESS_UPDATE_MS = 200;

export type RecoveryArchiveSource = 'friend' | 's3' | 'ssh' | 'upload';

export type RecoveryFetchJob = {
  id: string;
  source: RecoveryArchiveSource;
  peerId: string | null;
  objectKey: string;
  status: 'requesting' | 'waiting' | 'downloading' | 'ready' | 'failed';
  recallId: string | null;
  error: string | null;
  localPath: string | null;
  /** Final archive size once it is on disk. */
  sizeBytes: number | null;
  /** Expected download size when the source knows it. */
  totalBytes: number | null;
  bytesDownloaded: number;
  /** `.age` archives need the passphrase; plain `.tar.gz` archives do not. */
  encrypted: boolean;
  startedAt: string;
  updatedAt: string;
};

type ActiveEntry = {
  job: RecoveryFetchJob;
  abort: AbortController;
  cancelled: boolean;
  dirPath: string | null;
};

/**
 * One transfer at a time, in memory. Kept on globalThis because Next route
 * bundles (recovery vs. recovery/upload) can load separate module copies.
 * A restart forgets it (the file stays on disk until then).
 */
type PendingUpload = {
  id: string;
  dirPath: string;
  abort: AbortController;
};

type RecoveryJobStore = {
  current: ActiveEntry | null;
  pendingUpload: PendingUpload | null;
};

function jobStore(): RecoveryJobStore {
  return ((
    globalThis as typeof globalThis & { __lazybackupRecoveryJob?: RecoveryJobStore }
  ).__lazybackupRecoveryJob ??= { current: null, pendingUpload: null });
}

export function getRecoveryFetchJob(): RecoveryFetchJob | null {
  return jobStore().current?.job ?? null;
}

export function isFetchActive(job: RecoveryFetchJob | null): boolean {
  return job?.status === 'requesting' || job?.status === 'waiting' || job?.status === 'downloading';
}

function touch(entry: ActiveEntry, patch: Partial<RecoveryFetchJob>): void {
  if (jobStore().current !== entry || entry.cancelled) return;
  Object.assign(entry.job, patch, { updatedAt: new Date().toISOString() });
}

async function removeDir(dirPath: string | null): Promise<void> {
  if (!dirPath) return;
  await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
}

async function clearCurrent(): Promise<void> {
  const store = jobStore();
  const entry = store.current;
  store.current = null;
  if (!entry) return;
  if (!entry.cancelled) entry.abort.abort();
  await removeDir(entry.dirPath);
}

function ensureNoActiveTransfer(): void {
  const store = jobStore();
  const current = store.current;
  if (current && isFetchActive(current.job)) {
    throw new RecoveryError('A download is already running. Wait for it to finish.', 409);
  }
  if (store.pendingUpload) {
    throw new RecoveryError('An upload is already running. Wait for it to finish.', 409);
  }
}

function createJobEntry(
  partial: Pick<RecoveryFetchJob, 'source' | 'peerId' | 'objectKey'> &
    Partial<Pick<RecoveryFetchJob, 'status' | 'recallId' | 'localPath' | 'totalBytes'>>,
  dirPath: string | null
): ActiveEntry {
  const now = new Date().toISOString();
  const job: RecoveryFetchJob = {
    id: randomUUID(),
    source: partial.source,
    peerId: partial.peerId,
    objectKey: partial.objectKey,
    status: partial.status ?? 'requesting',
    recallId: partial.recallId ?? null,
    error: null,
    localPath: partial.localPath ?? null,
    sizeBytes: null,
    totalBytes: partial.totalBytes ?? null,
    bytesDownloaded: 0,
    encrypted: partial.objectKey.toLowerCase().endsWith('.age'),
    startedAt: now,
    updatedAt: now,
  };
  return { job, abort: new AbortController(), cancelled: false, dirPath };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Download failed';
}

/**
 * Ask the friend for an archive and download it into the recovery work dir
 * (0600). The recall is created synchronously so errors surface at once; the
 * wait for the friend runs in the background and is polled by GET /api/recovery.
 */
export async function startRecoveryFetch(options: {
  peerId: string;
  objectKey: string;
  dbPath?: string;
}): Promise<RecoveryFetchJob> {
  ensureNoActiveTransfer();
  await clearCurrent();

  const entry = createJobEntry(
    {
      source: 'friend',
      peerId: options.peerId,
      objectKey: options.objectKey,
      status: 'requesting',
    },
    null
  );
  jobStore().current = entry;
  const job = entry.job;

  try {
    const recall = await ensureRecall({ peerId: options.peerId, objectKey: options.objectKey });
    touch(entry, { recallId: recall.id, status: 'waiting' });
  } catch (error) {
    touch(entry, { status: 'failed', error: errorMessage(error) });
    throw error;
  }

  void runFriendFetch(entry, options.dbPath);
  return job;
}

async function runFriendFetch(entry: ActiveEntry, dbPath?: string): Promise<void> {
  const deadline = Date.now() + FETCH_DEADLINE_MS;
  const job = entry.job;
  try {
    const recallId = job.recallId;
    if (!recallId) throw new Error('Recall was not created');

    for (;;) {
      if (entry.cancelled || jobStore().current !== entry) return;
      const row = await getRecall(recallId);
      if (entry.cancelled || jobStore().current !== entry) return;
      if (!row) throw new Error('The request for this archive expired. Start the fetch again.');
      if (row.status === 'ready') break;
      if (row.status === 'failed' || row.status === 'expired' || row.status === 'consumed') {
        throw new Error(row.error || 'Your friend could not send this archive. Try again later.');
      }
      if (Date.now() > deadline) {
        throw new Error('Timed out waiting for your friend. Try again later.');
      }
      await waitForRecall(recallId, WAIT_SLICE_MS);
    }
    if (entry.cancelled || jobStore().current !== entry) return;

    const dir = path.join(recoveryWorkDir(dbPath), job.id);
    entry.dirPath = dir;
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const dest = path.join(dir, path.basename(job.objectKey));
    await consumeRecallArtifact(recallId, job.peerId!, dest);
    if (entry.cancelled || jobStore().current !== entry) {
      await removeDir(dir);
      return;
    }
    await fs.chmod(dest, 0o600);
    const stat = await fs.stat(dest);
    touch(entry, {
      status: 'ready',
      localPath: dest,
      sizeBytes: stat.size,
      totalBytes: stat.size,
      bytesDownloaded: stat.size,
    });
  } catch (error) {
    if (entry.cancelled || jobStore().current !== entry) return;
    touch(entry, {
      status: 'failed',
      error: errorMessage(error),
    });
  }
}

export type RecoveryDownloadOptions = {
  source: Exclude<RecoveryArchiveSource, 'friend' | 'upload'>;
  objectKey: string;
  totalBytes?: number | null;
  dbPath?: string;
  /** Fetch the archive into `destPath`; call `onProgress` with total bytes received. */
  download: (
    destPath: string,
    context: { signal: AbortSignal; onProgress: (bytes: number) => void }
  ) => Promise<void>;
};

/**
 * Start a background S3/SSH download; the file is streamed into the recovery
 * work dir (0600) and progress is reported by GET /api/recovery.
 */
export async function startRecoveryDownload(
  options: RecoveryDownloadOptions
): Promise<RecoveryFetchJob> {
  ensureNoActiveTransfer();
  await clearCurrent();

  const dir = path.join(recoveryWorkDir(options.dbPath), randomUUID());
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const safeName = path.basename(options.objectKey);
  const destPath = path.join(dir, safeName);

  const entry = createJobEntry(
    {
      source: options.source,
      peerId: null,
      objectKey: options.objectKey,
      status: 'downloading',
      totalBytes: options.totalBytes ?? null,
    },
    dir
  );
  jobStore().current = entry;
  void runStorageDownload(entry, destPath, options);
  return entry.job;
}

async function runStorageDownload(
  entry: ActiveEntry,
  destPath: string,
  options: RecoveryDownloadOptions
): Promise<void> {
  let lastProgressAt = 0;
  const onProgress = (bytes: number) => {
    const now = Date.now();
    if (now - lastProgressAt < PROGRESS_UPDATE_MS && bytes !== entry.job.totalBytes) return;
    lastProgressAt = now;
    if (jobStore().current !== entry || entry.cancelled) return;
    entry.job.bytesDownloaded = bytes;
    entry.job.updatedAt = new Date().toISOString();
  };

  try {
    await options.download(destPath, { signal: entry.abort.signal, onProgress });
    if (entry.cancelled || jobStore().current !== entry) return;
    await fs.chmod(destPath, 0o600);
    const stat = await fs.stat(destPath);
    touch(entry, {
      status: 'ready',
      localPath: destPath,
      sizeBytes: stat.size,
      totalBytes: entry.job.totalBytes ?? stat.size,
      bytesDownloaded: stat.size,
    });
  } catch (error) {
    if (entry.cancelled || jobStore().current !== entry) return;
    await removeDir(entry.dirPath);
    touch(entry, { status: 'failed', error: errorMessage(error) });
  }
}

export type RecoveryUploadTarget = {
  id: string;
  /** Directory for this upload; removed if the upload does not complete. */
  dirPath: string;
  localPath: string;
  filename: string;
  /** Aborted when the upload is cancelled through the recovery API. */
  signal: AbortSignal;
};

/** Reserve a temp directory for a streamed upload. Nothing is exposed until completed. */
export async function prepareRecoveryUpload(options: {
  filename: string;
  dbPath?: string;
}): Promise<RecoveryUploadTarget> {
  ensureNoActiveTransfer();
  const store = jobStore();
  const id = randomUUID();
  const dirPath = path.join(recoveryWorkDir(options.dbPath), id);
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
  try {
    // Re-check after the await: another transfer may have started meanwhile.
    ensureNoActiveTransfer();
  } catch (error) {
    await removeDir(dirPath);
    throw error;
  }
  const pending: PendingUpload = { id, dirPath, abort: new AbortController() };
  store.pendingUpload = pending;
  return {
    id,
    dirPath,
    localPath: path.join(dirPath, options.filename),
    filename: options.filename,
    signal: pending.abort.signal,
  };
}

/** Make a finished upload the ready recovery archive (replacing any earlier one). */
export async function completeRecoveryUpload(options: {
  id: string;
  filename: string;
  localPath: string;
  dirPath: string;
  sizeBytes: number;
}): Promise<RecoveryFetchJob> {
  const store = jobStore();
  if (store.pendingUpload?.id !== options.id) {
    await removeDir(options.dirPath);
    throw new RecoveryError('The upload was cancelled or replaced.', 409);
  }
  store.pendingUpload = null;
  await clearCurrent();
  const entry = createJobEntry(
    {
      source: 'upload',
      peerId: null,
      objectKey: options.filename,
      status: 'ready',
      localPath: options.localPath,
      totalBytes: options.sizeBytes,
    },
    options.dirPath
  );
  entry.job.sizeBytes = options.sizeBytes;
  entry.job.bytesDownloaded = options.sizeBytes;
  jobStore().current = entry;
  return entry.job;
}

export async function abortRecoveryUpload(id: string, dirPath: string): Promise<void> {
  const store = jobStore();
  if (store.pendingUpload?.id === id) {
    store.pendingUpload.abort.abort();
    store.pendingUpload = null;
  }
  await removeDir(dirPath);
}

/** Stop an active transfer or discard a ready/failed archive; removes temp files. */
export async function cancelRecoveryJob(): Promise<boolean> {
  const store = jobStore();
  let cancelled = false;
  const pending = store.pendingUpload;
  if (pending) {
    store.pendingUpload = null;
    pending.abort.abort();
    cancelled = true;
  }
  const entry = store.current;
  if (entry) {
    store.current = null;
    entry.cancelled = true;
    entry.abort.abort();
    await removeDir(entry.dirPath);
    cancelled = true;
  }
  if (pending) await removeDir(pending.dirPath);
  return cancelled;
}

/** Throw away a ready/failed archive so another source can be chosen. */
export async function discardRecoveryJob(): Promise<boolean> {
  const current = jobStore().current;
  if (!current || isFetchActive(current.job)) return false;
  await clearCurrent();
  return true;
}
