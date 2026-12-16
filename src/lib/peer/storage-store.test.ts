import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import * as realDb from '@/lib/db';
import { PeerUploadLimitError } from './upload-limit';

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
const { effectiveStoreLimitBytes } = await import('./store-policy');

afterAll(() => {
  mock.module('@/lib/db', () => realDb);
});

const FOLDER = 'AbC_123-xyz9QRST';
const V1 = '20260102T030405Z-a1b2';
const V2 = '20260103T030405Z-c3d4';

function stream(data: Buffer): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from(data)) as ReadableStream<Uint8Array>;
}

function sha(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

async function putObject(peerId: string, key: string, data: Buffer, options: Partial<{ createOnly: boolean; expectedSha256: string; quotaBytes: number }> = {}) {
  return storage.ingestPeerObjectUpload({
    peerId,
    objectKey: key,
    quotaBytes: options.quotaBytes ?? 1_000_000,
    declaredBytes: data.byteLength,
    body: stream(data),
    createOnly: options.createOnly,
    expectedSha256: options.expectedSha256,
  });
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(
    () => true,
    () => false
  );
}

describe('peer store: create-only and checksum headers', () => {
  let tmp: string;
  let prev: string | undefined;

  beforeEach(async () => {
    prev = process.env.BACKUP_STORAGE_PATH;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-store-cc-'));
    process.env.BACKUP_STORAGE_PATH = tmp;
  });

  afterEach(async () => {
    if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prev;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('create-only refuses an existing key with 409 and keeps the original bytes', async () => {
    const peer = 'peer_cc';
    const key = `v1/f/${FOLDER}/${V1}/manifest.age`;
    await putObject(peer, key, Buffer.from('first'));

    const err = await putObject(peer, key, Buffer.from('second!'), { createOnly: true }).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(PeerUploadLimitError);
    expect((err as PeerUploadLimitError).status).toBe(409);
    expect((err as Error).message).toBe('Object already exists');

    const kept = await fs.readFile(storage.peerObjectPath(peer, key), 'utf8');
    expect(kept).toBe('first');
  });

  test('create-only stores a brand-new key', async () => {
    const peer = 'peer_cc_new';
    const key = `v1/f/${FOLDER}/${V1}/part-0000.age`;
    const result = await putObject(peer, key, Buffer.from('chunk'), { createOnly: true });
    expect(result.size).toBe(5);
    expect(await exists(storage.peerObjectPath(peer, key))).toBe(true);
  });

  test('a matching X-Lazybro-Sha256 stores the object and returns the digest', async () => {
    const peer = 'peer_sha_ok';
    const data = Buffer.from('payload-bytes');
    const key = `v1/f/${FOLDER}/${V1}/part-0001.age`;
    const result = await putObject(peer, key, data, { expectedSha256: sha(data) });
    expect(result.sha256).toBe(sha(data));
    expect(await exists(storage.peerObjectPath(peer, key))).toBe(true);
  });

  test('a checksum mismatch is 422, and no file is left behind', async () => {
    const peer = 'peer_sha_bad';
    const key = `v1/f/${FOLDER}/${V1}/part-0002.age`;
    const err = await putObject(peer, key, Buffer.from('tampered'), {
      expectedSha256: sha(Buffer.from('original')),
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(PeerUploadLimitError);
    expect((err as PeerUploadLimitError).status).toBe(422);
    expect((err as Error).message).toBe('Checksum mismatch');
    expect(await exists(storage.peerObjectPath(peer, key))).toBe(false);
    expect(await exists(path.join(tmp, 'peers', peer, 'v1'))).toBe(false);
  });

  test('a checksum mismatch never replaces an existing object', async () => {
    const peer = 'peer_sha_keep';
    const key = `v1/f/${FOLDER}/${V1}/part-0003.age`;
    await putObject(peer, key, Buffer.from('good'));
    await putObject(peer, key, Buffer.from('evil'), { expectedSha256: sha(Buffer.from('good')) }).catch(
      () => undefined
    );
    expect(await fs.readFile(storage.peerObjectPath(peer, key), 'utf8')).toBe('good');
  });
});

describe('peer store: effective limit', () => {
  let tmp: string;
  let prev: string | undefined;

  beforeEach(async () => {
    prev = process.env.BACKUP_STORAGE_PATH;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-store-limit-'));
    process.env.BACKUP_STORAGE_PATH = tmp;
  });

  afterEach(async () => {
    if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prev;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('owner cap below the quota is enforced as the quota', async () => {
    const peer = 'peer_cap';
    const limit = effectiveStoreLimitBytes(100, 10);
    expect(limit).toBe(10);
    await expect(
      putObject(peer, `v1/k/${FOLDER}.age`, Buffer.alloc(12, 1), { quotaBytes: limit })
    ).rejects.toThrow(/quota exceeded/i);
    await putObject(peer, `v1/k/${FOLDER}.age`, Buffer.alloc(10, 1), { quotaBytes: limit });
  });
});

describe('peer store: paged listing', () => {
  let tmp: string;
  let prev: string | undefined;

  beforeEach(async () => {
    prev = process.env.BACKUP_STORAGE_PATH;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-store-page-'));
    process.env.BACKUP_STORAGE_PATH = tmp;
  });

  afterEach(async () => {
    if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prev;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('pages walk every key once, in key order, and stop with a null cursor', async () => {
    const peer = 'peer_page';
    const keys = [
      `v1/f/${FOLDER}/${V1}/part-0000.age`,
      `v1/f/${FOLDER}/${V1}/part-0001.age`,
      `v1/f/${FOLDER}/${V1}/manifest.age`,
      `v1/f/${FOLDER}/${V2}/manifest.age`,
      `v1/k/${FOLDER}.age`,
    ];
    for (const key of keys) await putObject(peer, key, Buffer.from(key.slice(-8)));

    const seen: string[] = [];
    let after: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await storage.listPeerObjectsPage(peer, { limit: 2, after });
      pages += 1;
      seen.push(...page.objects.map((o) => o.key));
      expect(page.objects.every((o) => o.size > 0)).toBe(true);
      if (!page.nextCursor) break;
      // Cursor is opaque, but the page layer decodes it the same way the route does.
      after = Buffer.from(page.nextCursor, 'base64url').toString('utf8');
    }
    expect(pages).toBe(3);
    expect(seen).toEqual([...keys].sort());
  });

  test('prefix filters the listing and only walks its folder', async () => {
    const peer = 'peer_prefix';
    await putObject(peer, `v1/f/${FOLDER}/${V1}/manifest.age`, Buffer.from('a'));
    await putObject(peer, `v1/f/${FOLDER}/${V2}/manifest.age`, Buffer.from('b'));
    await putObject(peer, `v1/k/${FOLDER}.age`, Buffer.from('c'));

    const page = await storage.listPeerObjectsPage(peer, {
      prefix: `v1/f/${FOLDER}/${V2}/`,
      limit: 10,
    });
    expect(page.objects.map((o) => o.key)).toEqual([`v1/f/${FOLDER}/${V2}/manifest.age`]);
    expect(page.nextCursor).toBeNull();
  });

  test('an unsafe prefix is refused', async () => {
    await expect(
      storage.listPeerObjectsPage('peer_unsafe', { prefix: 'v1/../etc', limit: 10 })
    ).rejects.toThrow('Invalid object key');
  });
});

describe('peer store: batch delete and folder pruning', () => {
  let tmp: string;
  let prev: string | undefined;

  beforeEach(async () => {
    prev = process.env.BACKUP_STORAGE_PATH;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-store-del-'));
    process.env.BACKUP_STORAGE_PATH = tmp;
  });

  afterEach(async () => {
    if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prev;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('deleting every object of a version removes its empty folders but not the peer root', async () => {
    const peer = 'peer_del';
    const a = `v1/f/${FOLDER}/${V1}/part-0000.age`;
    const b = `v1/f/${FOLDER}/${V1}/manifest.age`;
    const keep = `v1/f/${FOLDER}/${V2}/manifest.age`;
    await putObject(peer, a, Buffer.from('aaaa'));
    await putObject(peer, b, Buffer.from('bbbb'));
    await putObject(peer, keep, Buffer.from('cccc'));

    const result = await storage.deletePeerObjectFiles(peer, [a, b, `v1/f/${FOLDER}/${V1}/gone.age`]);
    expect(result.deleted).toBe(2);
    expect(result.usedBytes).toBe(4);

    expect(await exists(path.join(tmp, 'peers', peer, 'v1', 'f', FOLDER, V1))).toBe(false);
    expect(await exists(storage.peerObjectPath(peer, keep))).toBe(true);
    expect(await exists(path.join(tmp, 'peers', peer))).toBe(true);
  });

  test('batch delete is idempotent', async () => {
    const peer = 'peer_idem';
    const key = `v1/k/${FOLDER}.age`;
    await putObject(peer, key, Buffer.from('k'));
    expect((await storage.deletePeerObjectFiles(peer, [key])).deleted).toBe(1);
    expect((await storage.deletePeerObjectFiles(peer, [key])).deleted).toBe(0);
  });

  test('a bad key anywhere in the batch deletes nothing', async () => {
    const peer = 'peer_bad_batch';
    const key = `v1/k/${FOLDER}.age`;
    await putObject(peer, key, Buffer.from('k'));
    await expect(storage.deletePeerObjectFiles(peer, [key, 'v1/../escape'])).rejects.toThrow(
      'Invalid object key'
    );
    expect(await exists(storage.peerObjectPath(peer, key))).toBe(true);
  });

  test('single delete also prunes the folders it empties', async () => {
    const peer = 'peer_single';
    const key = `v1/f/${FOLDER}/${V1}/manifest.age`;
    await putObject(peer, key, Buffer.from('m'));
    await storage.deletePeerObjectFile(peer, key);
    expect(await exists(path.join(tmp, 'peers', peer, 'v1'))).toBe(false);
  });
});

describe('peer store: what a LazyBro friend stores here', () => {
  let tmp: string;
  let prev: string | undefined;

  beforeEach(async () => {
    prev = process.env.BACKUP_STORAGE_PATH;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-peer-store-by-'));
    process.env.BACKUP_STORAGE_PATH = tmp;
  });

  afterEach(async () => {
    if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prev;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('counts folders and versions that have a manifest, and every byte under v1', async () => {
    const peer = 'peer_by';
    const other = 'AAAAAAAAAAAAAAAA';
    await putObject(peer, `v1/f/${FOLDER}/${V1}/manifest.age`, Buffer.alloc(10, 1));
    await putObject(peer, `v1/f/${FOLDER}/${V1}/part-0000.age`, Buffer.alloc(100, 2));
    await putObject(peer, `v1/f/${FOLDER}/${V2}/manifest.age`, Buffer.alloc(20, 3));
    await putObject(peer, `v1/f/${other}/${V1}/manifest.age`, Buffer.alloc(30, 4));
    // A version whose manifest never landed is not a restorable version.
    await putObject(peer, `v1/f/${other}/${V2}/part-0000.age`, Buffer.alloc(40, 5));
    await putObject(peer, `v1/k/${FOLDER}.age`, Buffer.alloc(5, 6));

    const summary = await storage.peerStoredBySummary(peer, Date.now() + 60_000);
    expect(summary.folders).toBe(2);
    expect(summary.versions).toBe(3);
    expect(summary.bytes).toBe(10 + 100 + 20 + 30 + 40 + 5);
    expect(summary.lastUploadAt).not.toBeNull();
    expect(Number.isNaN(Date.parse(summary.lastUploadAt!))).toBe(false);
  });

  test('an empty namespace reports zeros and no upload time', async () => {
    const summary = await storage.peerStoredBySummary('peer_empty_by');
    expect(summary).toEqual({ folders: 0, versions: 0, bytes: 0, lastUploadAt: null });
  });

  test('a write invalidates the cached summary', async () => {
    const peer = 'peer_by_cache';
    const now = Date.now();
    const before = await storage.peerStoredBySummary(peer, now);
    expect(before.versions).toBe(0);
    await putObject(peer, `v1/f/${FOLDER}/${V1}/manifest.age`, Buffer.from('m'));
    const after = await storage.peerStoredBySummary(peer, now + 1);
    expect(after.versions).toBe(1);
  });

  test('cached summary survives polls within the long TTL and refreshes after it', async () => {
    const peer = 'peer_by_ttl';
    await putObject(peer, `v1/f/${FOLDER}/${V1}/manifest.age`, Buffer.from('m'));
    const t = Date.now();
    const first = await storage.peerStoredBySummary(peer, t);
    expect(first.bytes).toBe(1);

    // Out-of-band write without a generation bump: polls within the TTL must
    // reuse the cached summary instead of re-walking v1/ every 15 s.
    const outOfBand = path.join(storage.peerDataDir(peer), 'v1', 'k', 'extra.age');
    await fs.mkdir(path.dirname(outOfBand), { recursive: true });
    await fs.writeFile(outOfBand, Buffer.alloc(5, 1));
    try {
      const polled = await storage.peerStoredBySummary(peer, t + 60_000);
      expect(polled.bytes).toBe(1);
      const refreshed = await storage.peerStoredBySummary(
        peer,
        t + storage.STORED_BY_TTL_MS + 1
      );
      expect(refreshed.bytes).toBe(6);
    } finally {
      await fs.rm(path.join(storage.peerDataDir(peer), 'v1', 'k'), {
        recursive: true,
        force: true,
      });
    }
  });

  test('owner purge removes only v1 and reports the new usage', async () => {
    const peer = 'peer_purge';
    await putObject(peer, `v1/f/${FOLDER}/${V1}/manifest.age`, Buffer.alloc(7, 1));
    await putObject(peer, `v1/k/${FOLDER}.age`, Buffer.alloc(3, 2));
    const result = await storage.purgePeerStoredBackups(peer);
    expect(result.usedBytes).toBe(0);
    expect(await exists(path.join(tmp, 'peers', peer, 'v1'))).toBe(false);
    const summary = await storage.peerStoredBySummary(peer, Date.now() + 60_000);
    expect(summary.versions).toBe(0);
  });
});
