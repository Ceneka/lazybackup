import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import * as realDb from '@/lib/db';
import { PeerDiskFullError } from './disk';
import { PEER_UPLOAD_TEMP_PREFIX } from './capped-body';
import { dirStats } from './namespace';
import {
  PEER_USAGE_RECALC_AFTER_MS,
  clearPeerUsageCache,
  getPeerUsage,
  getPeerUsageWalkCount,
  invalidatePeerUsage,
  waitForPeerUsageWalksForTests,
} from './usage-cache';

mock.module('@/lib/db', () => ({
  db: {
    update: () => ({
      set: () => ({
        where: async () => undefined,
      }),
    }),
  },
}));

const storage = await import('./storage');
const { ensurePeerIncomingDir, PEER_INCOMING_MAX_AGE_MS } = storage;

afterAll(() => {
  mock.module('@/lib/db', () => realDb);
});

const PEER = 'peer_limits_a';
const QUOTA = 1024 * 1024;
const FOLDER = 'AbC_123-xyz9QRST';
const VERSION = '20260102T030405Z-a1b2';

let tmp: string;
let prev: string | undefined;

beforeEach(async () => {
  prev = process.env.BACKUP_STORAGE_PATH;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-limits-'));
  process.env.BACKUP_STORAGE_PATH = tmp;
});

afterEach(async () => {
  if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = prev;
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('assertSafePeerObjectKey', () => {
  test('accepts the LazyBro layout and the mailbox/direct archive layout', () => {
    const keys = [
      `v1/f/${FOLDER}/${VERSION}/manifest.age`,
      `v1/f/${FOLDER}/${VERSION}/part-0000.age`,
      `v1/k/${FOLDER}.age`,
      // Mailbox/direct archive keys: user prefix + version folder + archive file.
      'nightly/web/2026-01-02_03-04-05/site.tar.gz',
      'archive.sqlite.gz',
      'backups/server/my-db/2026-01-02_03-04-05/dump.sql.gz',
    ];
    for (const key of keys) {
      expect(storage.assertSafePeerObjectKey(key)).toBe(key);
    }
  });

  test('accepts a deep user prefix that a real destination path can produce', () => {
    const deep = Array.from({ length: 20 }, (_, i) => `level-${i}`).join('/');
    expect(() => storage.assertSafePeerObjectKey(`${deep}/2026-01-02_03-04-05/a.tar.gz`)).not.toThrow();
  });

  test('rejects empty and dot segments', () => {
    for (const key of ['a//b.bin', 'a/', 'a/./b.bin', '/', '']) {
      expect(() => storage.assertSafePeerObjectKey(key)).toThrow(/Invalid object key/);
    }
  });

  test('rejects traversal', () => {
    expect(() => storage.assertSafePeerObjectKey('v1/../etc/passwd')).toThrow(/Invalid object key/);
  });

  test('caps the total key length and the number of segments', () => {
    const longSegment = 'x'.repeat(200);
    const tooLong = Array.from({ length: 6 }, () => longSegment).join('/');
    expect(() => storage.assertSafePeerObjectKey(tooLong)).toThrow(/bytes/);
    const tooDeep = Array.from({ length: storage.PEER_KEY_MAX_SEGMENTS + 1 }, () => 'd').join('/');
    expect(() => storage.assertSafePeerObjectKey(tooDeep)).toThrow(/segments/);
    const atLimit = Array.from({ length: storage.PEER_KEY_MAX_SEGMENTS }, () => 'd').join('/');
    expect(() => storage.assertSafePeerObjectKey(atLimit)).not.toThrow();
  });
});

describe('peer object budget counts directories', () => {
  test('a nested object costs one inode per directory plus the file', async () => {
    await storage.writePeerObject(PEER, 'a/b/c/file.bin', Buffer.alloc(1, 1), QUOTA);
    expect(await storage.peerObjectCount(PEER)).toBe(4);
  });

  test('new keys are refused once files and folders reach the limit', async () => {
    await storage.writePeerObject(PEER, 'a/b/c/file.bin', Buffer.alloc(1, 1), QUOTA);
    // 4 used; a new top-level file needs 1 more.
    await expect(
      storage.assertPeerQuota(PEER, QUOTA, 1, 'top.bin', undefined, 4)
    ).rejects.toThrow(/limit reached \(4 files and folders\)/);
    await storage.assertPeerQuota(PEER, QUOTA, 1, 'top.bin', undefined, 5);
  });

  test('a deep key that creates new folders is charged for every folder it creates', async () => {
    await storage.writePeerObject(PEER, 'a/b/c/file.bin', Buffer.alloc(1, 1), QUOTA);
    // Needs 1 file + 3 new folders = 4 more on top of 4 used.
    await expect(
      storage.assertPeerQuota(PEER, QUOTA, 1, 'x/y/z/w.bin', undefined, 7)
    ).rejects.toThrow(/limit reached/);
    await storage.assertPeerQuota(PEER, QUOTA, 1, 'x/y/z/w.bin', undefined, 8);
  });

  test('overwriting an existing object adds no inodes, even at the limit', async () => {
    await storage.writePeerObject(PEER, 'a/b/c/file.bin', Buffer.alloc(1, 1), QUOTA);
    await storage.assertPeerQuota(PEER, QUOTA, 1, 'a/b/c/file.bin', undefined, 4);
  });

  test('deleting an object prunes the folders it leaves empty, freeing their inodes', async () => {
    await storage.writePeerObject(PEER, 'a/b/c/file.bin', Buffer.alloc(1, 1), QUOTA);
    await storage.deletePeerObjectFile(PEER, 'a/b/c/file.bin');
    expect(await storage.peerObjectCount(PEER)).toBe(0);
  });
});

describe('store key formats written by LazyBackup stay accepted', () => {
  test('a LazyBro folder version writes and lists under its layout', async () => {
    const key = `v1/f/${FOLDER}/${VERSION}/part-0000.age`;
    await storage.writePeerObject(PEER, key, Buffer.from('ciphertext'), QUOTA);
    const page = await storage.listPeerObjectsPage(PEER, { limit: 10 });
    expect(page.objects.map((o) => o.key)).toEqual([key]);
  });

  test('a trailing-slash folder prefix lists its folder', async () => {
    await storage.writePeerObject(PEER, `v1/f/${FOLDER}/${VERSION}/manifest.age`, Buffer.from('m'), QUOTA);
    const page = await storage.listPeerObjectsPage(PEER, {
      prefix: `v1/f/${FOLDER}/`,
      limit: 10,
    });
    expect(page.objects).toHaveLength(1);
  });

  test('a prefix that tries to escape is still refused', async () => {
    await expect(
      storage.listPeerObjectsPage(PEER, { prefix: 'v1/../x/', limit: 10 })
    ).rejects.toThrow(/Invalid object key/);
  });
});

describe('peer namespaces cannot address the staging directory', () => {
  test('a peer id that is the staging dir name or has separators is refused', () => {
    expect(() => storage.peerObjectPath(storage.PEER_INCOMING_DIRNAME, 'x.bin')).toThrow(/Invalid peer id/);
    expect(() => storage.peerObjectPath('../etc', 'x.bin')).toThrow(/Invalid peer id/);
  });
});

describe('upload staging', () => {
  test('uploads stage under .incoming on the storage root and leave nothing behind', async () => {
    const body = Readable.toWeb(Readable.from(Buffer.from('hello'))) as ReadableStream<Uint8Array>;
    const result = await storage.ingestPeerObjectUpload({
      peerId: PEER,
      objectKey: 'a/hello.bin',
      quotaBytes: QUOTA,
      declaredBytes: 5,
      body,
    });
    expect(result.size).toBe(5);
    expect(await fs.readFile(storage.peerObjectPath(PEER, 'a/hello.bin'), 'utf8')).toBe('hello');
    const incoming = await fs.readdir(storage.getPeerIncomingDir());
    expect(incoming.filter((name) => name.startsWith(PEER_UPLOAD_TEMP_PREFIX))).toEqual([]);
  });

  test('startup/upload sweep removes stale staging temps and keeps fresh ones', async () => {
    const incoming = await ensurePeerIncomingDir();
    const stale = path.join(incoming, `${PEER_UPLOAD_TEMP_PREFIX}stale`);
    const fresh = path.join(incoming, `${PEER_UPLOAD_TEMP_PREFIX}fresh`);
    await fs.mkdir(stale);
    await fs.mkdir(fresh);
    await fs.writeFile(path.join(stale, 'body'), 'old');
    await fs.writeFile(path.join(fresh, 'body'), 'new');
    const old = new Date(Date.now() - PEER_INCOMING_MAX_AGE_MS - 60_000);
    await fs.utimes(path.join(stale, 'body'), old, old);
    await fs.utimes(stale, old, old);

    await ensurePeerIncomingDir();
    expect(await fs.stat(stale).then(() => true, () => false)).toBe(false);
    expect(await fs.stat(fresh).then(() => true, () => false)).toBe(true);
  });

  test('staging is never inside a peer namespace', () => {
    expect(path.dirname(storage.getPeerIncomingDir())).toBe(storage.getPeerStorageRoot());
    expect(storage.peerDataDir(PEER).startsWith(storage.getPeerIncomingDir())).toBe(false);
  });
});

describe('inode floor on the host filesystem', () => {
  test('a write that would drop free inodes under the floor is refused with 507', async () => {
    const statfn = async () => ({ bavail: 10 ** 12, bsize: 1, files: 100_000, ffree: 9_000 });
    await expect(
      storage.assertPeerQuota(PEER, QUOTA, 1, 'x.bin', statfn)
    ).rejects.toBeInstanceOf(PeerDiskFullError);
  });

  test('a filesystem that reports no inode counts is not refused on inodes', async () => {
    const statfn = async () => ({ bavail: 10 ** 12, bsize: 1 });
    await storage.assertPeerQuota(PEER, QUOTA, 1, 'x.bin', statfn);
  });
});

describe('ingest key limits', () => {
  test('an upload under a key the store cannot hold is refused before any byte is written', async () => {
    await expect(
      storage.ingestPeerObjectUpload({
        peerId: PEER,
        objectKey: 'a//b.bin',
        quotaBytes: QUOTA,
        declaredBytes: 1,
        body: Readable.toWeb(Readable.from(Buffer.from('x'))) as ReadableStream<Uint8Array>,
      })
    ).rejects.toThrow(/Invalid object key/);
    expect(await fs.stat(storage.peerDataDir(PEER)).then(() => true, () => false)).toBe(false);
  });
});

describe('incremental peer usage cache', () => {
  test('200 sequential writes and deletes walk the namespace exactly once', async () => {
    clearPeerUsageCache();
    const peer = 'peer_usage_bulk';
    const keys = Array.from({ length: 200 }, (_, i) => `d/obj-${i}.bin`);
    for (const key of keys) {
      await storage.writePeerObject(peer, key, Buffer.alloc(2, 1), QUOTA);
    }
    for (const key of keys.slice(0, 50)) {
      await storage.deletePeerObjectFile(peer, key);
    }
    const batch = await storage.deletePeerObjectFiles(peer, keys.slice(50));
    expect(batch.deleted).toBe(150);
    expect(getPeerUsageWalkCount()).toBe(1);
    const cached = await getPeerUsage(peer);
    expect(cached).toEqual(await dirStats(storage.peerDataDir(peer)));
    expect(cached).toEqual({ bytes: 0, files: 0, dirs: 0 });
  });

  test('mixed writes, overwrites, single and batch deletes keep cached totals exact', async () => {
    clearPeerUsageCache();
    const peer = 'peer_usage_mix';
    await storage.writePeerObject(peer, 'a/b/one.bin', Buffer.alloc(5, 1), QUOTA);
    await storage.writePeerObject(peer, 'a/b/two.bin', Buffer.alloc(3, 2), QUOTA);
    await storage.writePeerObject(peer, 'a/b/one.bin', Buffer.alloc(7, 3), QUOTA);
    await storage.writePeerObject(peer, 'a/c/deep/three.bin', Buffer.alloc(4, 4), QUOTA);
    await storage.deletePeerObjectFile(peer, 'a/c/deep/three.bin');
    expect(
      (await storage.deletePeerObjectFiles(peer, ['a/b/one.bin', 'z/missing.bin'])).deleted
    ).toBe(1);
    await storage.writePeerObject(peer, 'keep/sub/four.bin', Buffer.alloc(6, 5), QUOTA);
    expect(
      (await storage.deletePeerObjectFiles(peer, ['a/b/two.bin', 'y/missing.bin'])).deleted
    ).toBe(1);

    expect(getPeerUsageWalkCount()).toBe(1);
    const cached = await getPeerUsage(peer);
    const fresh = await dirStats(storage.peerDataDir(peer));
    expect(fresh).toEqual({ bytes: 6, files: 1, dirs: 2 });
    expect(cached).toEqual(fresh);
  });

  test('object limit and byte quota still reject with the same messages from cached totals', async () => {
    clearPeerUsageCache();
    const peer = 'peer_usage_limits';
    await storage.writePeerObject(peer, 'a/b/c/file.bin', Buffer.alloc(1, 1), QUOTA);
    expect(getPeerUsageWalkCount()).toBe(1);

    await expect(
      storage.assertPeerQuota(peer, QUOTA, 1, 'top.bin', undefined, 4)
    ).rejects.toThrow(
      'Peer object limit reached (4 files and folders); delete old objects first'
    );
    await expect(
      storage.assertPeerQuota(peer, 5, 5, 'new.bin', undefined, 100)
    ).rejects.toThrow('Peer quota exceeded: need 5 bytes, only 4 bytes remaining of 5');
    await storage.assertPeerQuota(peer, QUOTA, 1, 'a/b/c/file.bin', undefined, 4);
    expect(getPeerUsageWalkCount()).toBe(1);
  });

  test('purge and namespace removal invalidate the cache and the next read re-walks', async () => {
    clearPeerUsageCache();
    const peer = 'peer_usage_purge';
    await storage.writePeerObject(peer, `v1/k/${FOLDER}.age`, Buffer.alloc(5, 1), QUOTA);
    expect(getPeerUsageWalkCount()).toBe(1);
    expect((await storage.purgePeerStoredBackups(peer)).usedBytes).toBe(0);
    expect(getPeerUsageWalkCount()).toBe(2);
    expect(await getPeerUsage(peer)).toEqual({ bytes: 0, files: 0, dirs: 0 });
    expect(getPeerUsageWalkCount()).toBe(2);

    await storage.writePeerObject(peer, 'x/y.bin', Buffer.alloc(3, 1), QUOTA);
    expect(getPeerUsageWalkCount()).toBe(2);
    await fs.rm(storage.peerDataDir(peer), { recursive: true, force: true });
    invalidatePeerUsage(peer);
    const after = await getPeerUsage(peer);
    expect(getPeerUsageWalkCount()).toBe(3);
    expect(after).toEqual({ bytes: 0, files: 0, dirs: 0 });
  });

  test('recalculatePeerUsedBytes refreshes the cache after an out-of-band file change', async () => {
    clearPeerUsageCache();
    const peer = 'peer_usage_recalc';
    await storage.writePeerObject(peer, 'a/one.bin', Buffer.alloc(4, 1), QUOTA);
    expect(getPeerUsageWalkCount()).toBe(1);
    expect((await getPeerUsage(peer)).bytes).toBe(4);

    await fs.writeFile(storage.peerObjectPath(peer, 'a/raw.bin'), Buffer.alloc(6, 2));
    expect(await storage.peerStorageBytes(peer)).toBe(4);
    expect(getPeerUsageWalkCount()).toBe(1);

    expect(await storage.recalculatePeerUsedBytes(peer)).toBe(10);
    expect(getPeerUsageWalkCount()).toBe(2);
    expect(await getPeerUsage(peer)).toEqual({ bytes: 10, files: 2, dirs: 1 });
    expect(await storage.peerStorageBytes(peer)).toBe(10);
    expect(getPeerUsageWalkCount()).toBe(2);
  });

  test('an old cache entry is served and refreshed in the background with drift logged', async () => {
    clearPeerUsageCache();
    const peer = 'peer_usage_stale';
    await storage.writePeerObject(peer, 'a/one.bin', Buffer.alloc(4, 1), QUOTA);
    clearPeerUsageCache();
    const t = 1_000_000;
    const first = await getPeerUsage(peer, t);
    expect(first).toEqual({ bytes: 4, files: 1, dirs: 1 });
    expect(getPeerUsageWalkCount()).toBe(1);

    await fs.writeFile(storage.peerObjectPath(peer, 'a/raw.bin'), Buffer.alloc(6, 2));
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const staleNow = t + PEER_USAGE_RECALC_AFTER_MS + 1;
      const staleRead = await getPeerUsage(peer, staleNow);
      expect(staleRead).toEqual(first);
      expect(getPeerUsageWalkCount()).toBe(2);
      await waitForPeerUsageWalksForTests();
      expect(getPeerUsageWalkCount()).toBe(2);

      const refreshed = await getPeerUsage(peer, staleNow + 1);
      expect(refreshed).toEqual({ bytes: 10, files: 2, dirs: 1 });
      expect(refreshed).toEqual(await dirStats(storage.peerDataDir(peer)));
      expect(getPeerUsageWalkCount()).toBe(2);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('drift');
      expect(warnings[0]).toContain(peer);
      expect(warnings[0]).toContain('delta bytes=6 files=1 dirs=0');
    } finally {
      console.warn = originalWarn;
    }
  });

  test('a fresh cache entry does not walk the namespace', async () => {
    clearPeerUsageCache();
    const peer = 'peer_usage_fresh';
    await storage.writePeerObject(peer, 'a/one.bin', Buffer.alloc(4, 1), QUOTA);
    clearPeerUsageCache();
    const t = 2_000_000;
    const first = await getPeerUsage(peer, t);
    expect(getPeerUsageWalkCount()).toBe(1);

    await fs.writeFile(storage.peerObjectPath(peer, 'a/raw.bin'), Buffer.alloc(6, 2));
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const cached = await getPeerUsage(peer, t + PEER_USAGE_RECALC_AFTER_MS - 1);
      expect(cached).toEqual(first);
      await waitForPeerUsageWalksForTests();
      expect(getPeerUsageWalkCount()).toBe(1);
      expect(warnings).toEqual([]);
    } finally {
      console.warn = originalWarn;
    }
  });

  test('concurrent stale reads coalesce into one background walk', async () => {
    clearPeerUsageCache();
    const peer = 'peer_usage_stale_coalesce';
    await storage.writePeerObject(peer, 'a/one.bin', Buffer.alloc(4, 1), QUOTA);
    clearPeerUsageCache();
    const t = 3_000_000;
    await getPeerUsage(peer, t);
    expect(getPeerUsageWalkCount()).toBe(1);

    const staleNow = t + PEER_USAGE_RECALC_AFTER_MS + 1;
    const reads = await Promise.all([
      getPeerUsage(peer, staleNow),
      getPeerUsage(peer, staleNow),
      getPeerUsage(peer, staleNow),
    ]);
    expect(reads[0]).toEqual({ bytes: 4, files: 1, dirs: 1 });
    expect(getPeerUsageWalkCount()).toBe(2);
    await waitForPeerUsageWalksForTests();
    expect(getPeerUsageWalkCount()).toBe(2);
  });
});
