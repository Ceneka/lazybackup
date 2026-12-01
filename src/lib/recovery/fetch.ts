import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { getRecall, consumeRecallArtifact, ensureRecall, waitForRecall } from '@/lib/peer/recall';
import { RecoveryError } from './errors';
import { recoveryWorkDir } from './paths';

/** Give the friend up to a day to bring the archive online. */
const FETCH_DEADLINE_MS = 24 * 3600 * 1000;
const WAIT_SLICE_MS = 60 * 1000;

export type RecoveryFetchJob = {
  id: string;
  peerId: string;
  objectKey: string;
  status: 'requesting' | 'waiting' | 'ready' | 'failed';
  recallId: string | null;
  error: string | null;
  localPath: string | null;
  sizeBytes: number | null;
  startedAt: string;
  updatedAt: string;
};

/** One fetch at a time, in memory. A restart forgets it (the file stays on disk until then). */
let currentJob: RecoveryFetchJob | null = null;

export function getRecoveryFetchJob(): RecoveryFetchJob | null {
  return currentJob;
}

export function isFetchActive(job: RecoveryFetchJob | null): boolean {
  return job?.status === 'requesting' || job?.status === 'waiting';
}

function touch(job: RecoveryFetchJob, patch: Partial<RecoveryFetchJob>): void {
  Object.assign(job, patch, { updatedAt: new Date().toISOString() });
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
  if (isFetchActive(currentJob)) {
    throw new RecoveryError('A download is already running. Wait for it to finish.', 409);
  }
  if (currentJob?.localPath) {
    await fs.rm(path.dirname(currentJob.localPath), { recursive: true, force: true }).catch(() => undefined);
  }

  const now = new Date().toISOString();
  const job: RecoveryFetchJob = {
    id: randomUUID(),
    peerId: options.peerId,
    objectKey: options.objectKey,
    status: 'requesting',
    recallId: null,
    error: null,
    localPath: null,
    sizeBytes: null,
    startedAt: now,
    updatedAt: now,
  };
  currentJob = job;

  try {
    const recall = await ensureRecall({ peerId: options.peerId, objectKey: options.objectKey });
    touch(job, { recallId: recall.id, status: 'waiting' });
  } catch (error) {
    touch(job, { status: 'failed', error: error instanceof Error ? error.message : 'Fetch failed' });
    throw error;
  }

  void runFetch(job, options.dbPath);
  return job;
}

async function runFetch(job: RecoveryFetchJob, dbPath?: string): Promise<void> {
  const deadline = Date.now() + FETCH_DEADLINE_MS;
  try {
    const recallId = job.recallId;
    if (!recallId) throw new Error('Recall was not created');

    for (;;) {
      const row = await getRecall(recallId);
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

    const dir = path.join(recoveryWorkDir(dbPath), job.id);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const dest = path.join(dir, path.basename(job.objectKey));
    await consumeRecallArtifact(recallId, job.peerId, dest);
    await fs.chmod(dest, 0o600);
    const stat = await fs.stat(dest);
    touch(job, { status: 'ready', localPath: dest, sizeBytes: stat.size });
  } catch (error) {
    touch(job, {
      status: 'failed',
      error: error instanceof Error ? error.message : 'Fetch failed',
    });
  }
}
