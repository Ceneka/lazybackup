import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  DISK_SAFETY_MARGIN_BYTES,
  PeerDiskFullError,
  assertDiskHasRoom,
  freeDiskBytes,
  type StatfsFn,
} from './disk';
import { publicUploadErrorMessage } from './upload-errors';

const GIB = 1024 * 1024 * 1024;

/** statfs stub reporting `free` bytes available, as 1-byte blocks. */
function statfsWithFree(free: number): StatfsFn {
  return async () => ({ bavail: free, bsize: 1 });
}

describe('assertDiskHasRoom', () => {
  test('allows a write that leaves at least the 1 GiB margin free', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-disk-ok-'));
    await assertDiskHasRoom({
      dir,
      neededBytes: 5 * GIB,
      statfn: statfsWithFree(6 * GIB + 1),
    });
    expect(DISK_SAFETY_MARGIN_BYTES).toBe(GIB);
  });

  test('refuses with PeerDiskFullError (507) when the margin would be breached', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-disk-full-'));
    const attempt = assertDiskHasRoom({
      dir,
      neededBytes: 5 * GIB,
      statfn: statfsWithFree(6 * GIB - 1),
    });
    await expect(attempt).rejects.toBeInstanceOf(PeerDiskFullError);
    await expect(attempt).rejects.toThrow(/Host disk is full/);
  });

  test('uses bavail (unprivileged free) times bsize', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-disk-bsize-'));
    const free = await freeDiskBytes(dir, async () => ({ bavail: 10, bsize: 4096 }));
    expect(free).toBe(40960);
  });

  test('statfs the nearest existing ancestor when the target dir is missing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-disk-anc-'));
    const seen: string[] = [];
    const missing = path.join(root, 'not', 'yet', 'created');
    await freeDiskBytes(missing, async (dir) => {
      seen.push(dir);
      return { bavail: 1, bsize: 1 };
    });
    expect(seen).toEqual([root]);
  });

  test('a PeerDiskFullError maps to HTTP 507 through publicUploadErrorMessage', () => {
    const mapped = publicUploadErrorMessage(
      new PeerDiskFullError('Host disk is full: nope')
    );
    expect(mapped.status).toBe(507);
    expect(mapped.message).toBe('Host disk is full: nope');
  });
});

describe('staging quota disk check', () => {
  test('assertStagingQuota refuses when the host disk lacks room', async () => {
    const { assertStagingQuota } = await import('./staging');
    const prev = process.env.BACKUP_STORAGE_PATH;
    process.env.BACKUP_STORAGE_PATH = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-disk-stg-'));
    try {
      await expect(
        assertStagingQuota({
          peerId: 'peer-disk-test',
          quotaBytes: 100 * GIB,
          additionalBytes: 2 * GIB,
          statfn: statfsWithFree(2 * GIB),
        })
      ).rejects.toBeInstanceOf(PeerDiskFullError);

      await expect(
        assertStagingQuota({
          peerId: 'peer-disk-test',
          quotaBytes: 100 * GIB,
          additionalBytes: 2 * GIB,
          statfn: statfsWithFree(4 * GIB),
        })
      ).resolves.toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
      else process.env.BACKUP_STORAGE_PATH = prev;
    }
  });
});
