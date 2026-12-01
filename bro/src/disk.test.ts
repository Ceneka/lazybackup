import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  DISK_SAFETY_MARGIN_BYTES,
  assertDiskRoom,
  freeDiskBytes,
  statusDiskFreeBytes,
  type StatfsFn,
} from './disk';

const GIB = 1024 * 1024 * 1024;

function statfsWithFree(free: number): StatfsFn {
  return async () => ({ bavail: free, bsize: 1 });
}

describe('assertDiskRoom', () => {
  test('passes when size plus the 1 GiB margin is free', async () => {
    await expect(
      assertDiskRoom({ dir: os.tmpdir(), neededBytes: 3 * GIB, statfn: statfsWithFree(4 * GIB) })
    ).resolves.toBeUndefined();
    expect(DISK_SAFETY_MARGIN_BYTES).toBe(GIB);
  });

  test('fails with an ENOSPC-style message when the margin would be breached', async () => {
    const attempt = assertDiskRoom({
      dir: os.tmpdir(),
      neededBytes: 3 * GIB,
      statfn: statfsWithFree(4 * GIB - 1),
    });
    await expect(attempt).rejects.toThrow(/No space left on device/);
  });

  test('the failure text is recognised by the UI as a full disk', async () => {
    const error = await assertDiskRoom({
      dir: os.tmpdir(),
      neededBytes: 10,
      statfn: statfsWithFree(0),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(/enospc|no space left/i.test((error as Error).message)).toBe(true);
  });
});

describe('freeDiskBytes', () => {
  test('multiplies bavail by bsize', async () => {
    const free = await freeDiskBytes('/does/not/matter', async () => ({
      bavail: 7n,
      bsize: 4096n,
    }));
    expect(free).toBe(7 * 4096);
  });

  test('statfs the nearest existing ancestor of a not-yet-created share dir', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-disk-'));
    const seen: string[] = [];
    await freeDiskBytes(path.join(root, 'share', 'objects'), async (dir) => {
      seen.push(dir);
      return { bavail: 1, bsize: 1 };
    });
    expect(seen).toEqual([root]);
  });
});

describe('statusDiskFreeBytes', () => {
  test('returns the free bytes for the share dir', async () => {
    expect(await statusDiskFreeBytes('/share', statfsWithFree(12345))).toBe(12345);
  });

  test('returns null when the filesystem cannot be read', async () => {
    expect(
      await statusDiskFreeBytes('/share', async () => {
        throw new Error('EACCES');
      })
    ).toBeNull();
  });
});
