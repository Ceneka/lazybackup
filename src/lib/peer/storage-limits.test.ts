import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import * as realDb from '@/lib/db';
import { PeerDiskFullError } from './disk';
import { PEER_UPLOAD_TEMP_PREFIX } from './capped-body';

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
