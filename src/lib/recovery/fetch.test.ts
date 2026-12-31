import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

process.env.DATABASE_URL = 'file::memory:';
const jobs = await import('./fetch');

function waitFor<T>(read: () => T | null | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      const value = read();
      if (value) return resolve(value);
      if (Date.now() > deadline) return reject(new Error('timed out waiting for job state'));
      setTimeout(check, 5);
    };
    check();
  });
}

async function sandbox() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-recovery-jobs-'));
  return { root, dbPath: path.join(root, 'live', 'data.db') };
}

describe('recovery upload job lifecycle', () => {
  test('completes, exposes the ready archive and discards it', async () => {
    const { root, dbPath } = await sandbox();
    try {
      await jobs.cancelRecoveryJob();
      const target = await jobs.prepareRecoveryUpload({
        filename: 'lazybackup-instance-test.tar.gz',
        dbPath,
      });
      await fs.writeFile(target.localPath, 'archive-bytes');
      const job = await jobs.completeRecoveryUpload({
        id: target.id,
        filename: target.filename,
        localPath: target.localPath,
        dirPath: target.dirPath,
        sizeBytes: 13,
      });
      expect(job.source).toBe('upload');
      expect(job.status).toBe('ready');
      expect(job.encrypted).toBe(false);
      expect(job.sizeBytes).toBe(13);
      expect(jobs.getRecoveryFetchJob()?.id).toBe(job.id);

      expect(await jobs.discardRecoveryJob()).toBe(true);
      expect(jobs.getRecoveryFetchJob()).toBeNull();
      await expect(fs.access(target.dirPath)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('a streaming upload blocks downloads and is aborted by cancel', async () => {
    const { root, dbPath } = await sandbox();
    try {
      await jobs.cancelRecoveryJob();
      const target = await jobs.prepareRecoveryUpload({
        filename: 'lazybackup-instance-slow.tar.gz',
        dbPath,
      });
      expect(target.signal.aborted).toBe(false);

      const blocked = await jobs
        .startRecoveryDownload({
          source: 's3',
          objectKey: 'lazybackup-instance-a.tar.gz',
          dbPath,
          download: async () => undefined,
        })
        .catch((caught: unknown) => caught);
      expect(blocked).toBeInstanceOf(Error);
      expect((blocked as { status?: number }).status).toBe(409);
      expect(jobs.getRecoveryFetchJob()).toBeNull();

      expect(await jobs.cancelRecoveryJob()).toBe(true);
      expect(target.signal.aborted).toBe(true);
      await expect(fs.access(target.dirPath)).rejects.toThrow();
      const late = await jobs
        .completeRecoveryUpload({
          id: target.id,
          filename: target.filename,
          localPath: target.localPath,
          dirPath: target.dirPath,
          sizeBytes: 1,
        })
        .catch((caught: unknown) => caught);
      expect(late).toBeInstanceOf(Error);
      expect((late as { status?: number }).status).toBe(409);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('a failed temp-dir setup does not leave the upload slot stuck', async () => {
    const { root, dbPath } = await sandbox();
    try {
      await jobs.cancelRecoveryJob();
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      const blocker = path.join(path.dirname(dbPath), 'recovery-tmp');
      await fs.writeFile(blocker, 'not a directory');
      await expect(
        jobs.prepareRecoveryUpload({ filename: 'lazybackup-instance-a.tar.gz', dbPath })
      ).rejects.toThrow();
      await fs.rm(blocker, { force: true });

      const target = await jobs.prepareRecoveryUpload({
        filename: 'lazybackup-instance-a.tar.gz',
        dbPath,
      });
      await jobs.abortRecoveryUpload(target.id, target.dirPath);
      expect(jobs.getRecoveryFetchJob()).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('storage download job', () => {
  test('reports progress, becomes ready, and cancel aborts a running download', async () => {
    const { root, dbPath } = await sandbox();
    try {
      await jobs.cancelRecoveryJob();
      const job = await jobs.startRecoveryDownload({
        source: 's3',
        objectKey: 'prefix/lazybackup-instance-a.tar.gz.age',
        totalBytes: 10,
        dbPath,
        download: async (destPath, { onProgress }) => {
          await fs.mkdir(path.dirname(destPath), { recursive: true });
          await fs.writeFile(destPath, '0123456789');
          onProgress(10);
        },
      });
      expect(job.encrypted).toBe(true);
      const ready = await waitFor(() =>
        jobs.getRecoveryFetchJob()?.status === 'ready' ? jobs.getRecoveryFetchJob() : null
      );
      expect(ready.bytesDownloaded).toBe(10);
      expect(await fs.readFile(ready.localPath!, 'utf8')).toBe('0123456789');
      await jobs.cancelRecoveryJob();
      await expect(fs.access(path.dirname(ready.localPath!))).rejects.toThrow();

      let aborted = false;
      const running = await jobs.startRecoveryDownload({
        source: 'ssh',
        objectKey: 'lazybackup-instance-b.tar.gz',
        dbPath,
        download: async (_dest, { signal }) =>
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              resolve();
            });
          }),
      });
      expect(running.status).toBe('downloading');
      expect(await jobs.cancelRecoveryJob()).toBe(true);
      await waitFor(() => (aborted ? true : null));
      expect(jobs.getRecoveryFetchJob()).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('records a failed download and can be discarded', async () => {
    const { root, dbPath } = await sandbox();
    try {
      await jobs.cancelRecoveryJob();
      await jobs.startRecoveryDownload({
        source: 's3',
        objectKey: 'lazybackup-instance-fail.tar.gz',
        dbPath,
        download: async () => {
          throw new Error('No such key');
        },
      });
      const failed = await waitFor(() =>
        jobs.getRecoveryFetchJob()?.status === 'failed' ? jobs.getRecoveryFetchJob() : null
      );
      expect(failed.error).toBe('No such key');
      expect(await jobs.discardRecoveryJob()).toBe(true);
      expect(jobs.getRecoveryFetchJob()).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
