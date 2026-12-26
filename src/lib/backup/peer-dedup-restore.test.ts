import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as dbSchema from '@/lib/db/schema';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { gunzipSync } from 'zlib';

process.env.NEXT_RUNTIME = 'nodejs';

const previousDatabaseUrl = process.env.DATABASE_URL;
const previousStorage = process.env.BACKUP_STORAGE_PATH;
const previousAllow = process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-peer-dedup-restore-'));
const storageRoot = path.join(root, 'backups');
await fs.mkdir(storageRoot, { recursive: true });
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
process.env.BACKUP_STORAGE_PATH = storageRoot;
delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;

const realPinned = { ...(await import('@/lib/net/pinned-fetch')) }; // copy: Bun patches the live namespace when mocked
const realSuccessPing = { ...(await import('@/lib/notify/success-ping')) }; // copy: Bun patches the live namespace when mocked

const remoteUploads = new Map<string, Buffer>();
let pinnedError: string | null = null;

async function readBody(body: unknown): Promise<Buffer> {
  if (body == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof body === 'object' && body !== null && Symbol.asyncIterator in body) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<unknown>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
  }
  throw new Error('Unsupported fake request body');
}

mock.module('@/lib/notify/success-ping', () => ({
  ...realSuccessPing,
  notifyBackupSuccess: async () => {},
}));

mock.module('@/lib/net/pinned-fetch', () => ({
  ...realPinned,
  pinnedFetch: async (
    rawUrl: string,
    _policy: unknown,
    init?: { method?: string; headers?: Record<string, string>; body?: unknown }
  ) => {
    if (pinnedError) throw new Error(pinnedError);
    const url = new URL(rawUrl);
    const method = init?.method || 'GET';
    if (url.pathname === '/api/peers/store' && method === 'PUT') {
      const key = url.searchParams.get('key');
      if (!key) return Response.json({ error: 'missing key' }, { status: 400 });
      const bytes = await readBody(init?.body);
      const sha = createHash('sha256').update(bytes).digest('hex');
      const expected = init?.headers?.['X-Lazybro-Sha256'];
      if (expected && expected.toLowerCase() !== sha) {
        return Response.json({ error: 'checksum mismatch' }, { status: 422 });
      }
      remoteUploads.set(key, bytes);
      return Response.json({ size: bytes.length, sha256: sha });
    }
    if (url.pathname === '/api/peers/store' && method === 'GET') {
      const key = url.searchParams.get('key') || '';
      const bytes = remoteUploads.get(key);
      if (!bytes) return Response.json({ error: 'Not found' }, { status: 404 });
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(bytes.length),
        },
      });
    }
    if (url.pathname === '/api/peers/store' && method === 'DELETE') {
      const key = url.searchParams.get('key') || '';
      remoteUploads.delete(key);
      return Response.json({ deleted: 1 });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  },
}));

// Own client + mocked `@/lib/db` (same pattern as the other real-DB tests):
// in a non-isolated `bun test` the shared singleton may already point at
// another file's database or be closed by it.
const realDbExports = { ...(await import('@/lib/db')) };
const dbClient = createClient({ url: process.env.DATABASE_URL!, timeout: 5000 });
const db = drizzle(dbClient, { schema: dbSchema });
mock.module('@/lib/db', () => ({ db }));
// Flushing to disk is covered in capped-body.test.ts; here dozens of staged objects
// would only wait for the machine's disk.
const { durable } = await import('@/lib/peer/durable');
const realDurable = { ...durable };
durable.syncFile = async () => {};
durable.syncDir = async () => {};
afterAll(() => {
  Object.assign(durable, realDurable);
});

afterAll(() => {
  mock.module('@/lib/db', () => realDbExports);
  dbClient.close();
});
const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const {
  ageKeys,
  backupConfigs,
  backupHistory,
  peerDeletes,
  peerRecalls,
  peerRunObjects,
  peers,
} = await import('@/lib/db/schema');
const { generateAgeKeyPair } = await import('@/lib/crypto/age');
const { decryptLocalFile } = await import('@/lib/crypto/files');
const { buildRestoreSnapshot } = await import('./restore-snapshot');
const {
  executeBackup,
  resolveLocalRestoreArtifact,
  restorePathBackup,
} = await import('./index');
import type { BackupConfigWithEndpoints } from './index';
const { generatePeerToken } = await import('@/lib/peer/tokens');
const {
  listStagedObjects,
  peerStagingObjectPath,
  stagedObjectDigest,
} = await import('@/lib/peer/staging');
const { POST: ackPost } = await import('@/app/api/peers/agent/ack/route');
const {
  PeerRecallPendingError,
  ingestRecallChunk,
  peerRecallDir,
  recallSpoolPath,
} = await import('@/lib/peer/recall');
const {
  PEER_RECALL_CHUNK_MAX_BYTES,
  planRecallChunks,
} = await import('@/lib/peer/recall-chunk');
const {
  catalogBaseHash,
  peerDedupBaseDir,
  peerDedupDir,
  peerDedupIndexDir,
  peerDedupManifestsDir,
} = await import('@/lib/peer/dedup-catalog');
const { removePeerDedupCatalog } = await import('@/lib/peer/dedup-catalog');

const activeKey = await generateAgeKeyPair();
await db.insert(ageKeys).values({
  id: 'age-key-peer-restore',
  label: 'Peer restore test key',
  identity: activeKey.identity,
  recipient: activeKey.recipient,
  status: 'active',
  createdAt: new Date(),
  updatedAt: new Date(),
});

afterAll(async () => {
  mock.module('@/lib/net/pinned-fetch', () => realPinned);
  mock.module('@/lib/notify/success-ping', () => realSuccessPing);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (previousStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousStorage;
  if (previousAllow === undefined) delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
  else process.env.ALLOW_ARBITRARY_LOCAL_PATHS = previousAllow;
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeIncompressible(seed: number, size: number): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

async function setupSource(
  name: string,
  size = 420 * 1024
): Promise<{ sourceDir: string; bigBytes: Buffer }> {
  const sourceDir = path.join(root, name);
  await fs.mkdir(sourceDir, { recursive: true });
  const bigBytes = makeIncompressible(31, size);
  await fs.writeFile(path.join(sourceDir, 'big.bin'), bigBytes);
  await fs.writeFile(path.join(sourceDir, 'small.txt'), 'version one\n');
  return { sourceDir, bigBytes };
}

async function insertPeer(
  id: string,
  overrides: Partial<typeof peers.$inferInsert> = {}
) {
  const token = generatePeerToken();
  const [row] = await db
    .insert(peers)
    .values({
      id,
      name: `Peer ${id}`,
      remoteBaseUrl: '',
      remotePeerId: 'remote-peer',
      outboundToken: 'outbound-token',
      inboundTokenHash: token.hash,
      inboundTokenPrefix: token.prefix,
      quotaBytes: 64 * 1024 * 1024,
      usedBytes: 0,
      transport: 'mailbox',
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    })
    .returning();
  return { peer: row!, token: token.token };
}

async function insertConfig(
  config: BackupConfigWithEndpoints & {
    id: string;
    sourcePath: string;
    destinationPath: string;
  }
) {
  await db.insert(backupConfigs).values({
    id: config.id,
    name: config.name,
    sourceKind: config.sourceKind ?? 'local',
    sourceType: config.sourceType ?? 'path',
    sourcePath: config.sourcePath,
    destinationKind: config.destinationKind ?? 'peer',
    destinationPeerId: config.destinationPeer?.id ?? null,
    destinationPath: config.destinationPath,
    schedule: config.schedule,
    enabled: config.enabled,
    enableEncryption: Boolean(config.enableEncryption),
    enableDedup: Boolean(config.enableDedup),
    deleteExtraneous: Boolean(config.deleteExtraneous),
    enableVersioning: Boolean(config.enableVersioning),
    versionsToKeep: config.versionsToKeep ?? 5,
    enableFileRetention: Boolean(config.enableFileRetention),
  });
}

function peerConfig(
  peer: typeof peers.$inferSelect,
  options: {
    id: string;
    sourcePath: string;
    destinationPath: string;
    enableVersioning?: boolean;
  }
): BackupConfigWithEndpoints & {
  id: string;
  sourcePath: string;
  destinationPath: string;
} {
  return {
    id: options.id,
    name: 'Peer dedup restore',
    sourceKind: 'local',
    destinationKind: 'peer',
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationPath: options.destinationPath,
    destinationPeerId: peer.id,
    destinationPeer: peer,
    schedule: '0 0 * * *',
    enabled: true,
    enableEncryption: true,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: options.enableVersioning ?? true,
    versionsToKeep: 10,
    enableFileRetention: false,
    bandwidthLimitKbps: null,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: null,
    sourceGitRepo: null,
  };
}

async function runBackup(
  config: BackupConfigWithEndpoints & {
    id: string;
    sourcePath: string;
    destinationPath: string;
  },
  historyId: string
) {
  const existing = await db.query.backupConfigs.findFirst({
    where: (rows, { eq }) => eq(rows.id, config.id),
  });
  if (!existing) await insertConfig(config);
  await db.insert(backupHistory).values({
    id: historyId,
    configId: config.id,
    startTime: new Date(),
    status: 'running',
    configSnapshot: JSON.stringify(buildRestoreSnapshot(config)),
  });
  await executeBackup(config, historyId);
  const row = await db.query.backupHistory.findFirst({
    where: (rows, { eq }) => eq(rows.id, historyId),
  });
  if (!row) throw new Error(`Missing history row ${historyId}`);
  return row;
}

async function ackStagedKey(peerId: string, token: string, key: string) {
  const digest = await stagedObjectDigest(peerId, key);
  if (!digest) throw new Error(`Nothing staged for ${key}`);
  const res = await ackPost(
    new NextRequest('http://127.0.0.1/api/peers/agent/ack', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ key, size: digest.size, sha256: digest.sha256 }),
    })
  );
  expect(res.status).toBe(200);
}

/** Simulate the friend pulling every staged object, ACKing it, and storing it. */
async function pullAllStaged(
  peerId: string,
  token: string,
  receiver: Map<string, Buffer>
): Promise<void> {
  const staged = await listStagedObjects(peerId);
  for (const object of staged) {
    const bytes = await fs.readFile(peerStagingObjectPath(peerId, object.key));
    receiver.set(object.key, bytes);
    await ackStagedKey(peerId, token, object.key);
  }
}

function streamOf(bytes: Buffer): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from(bytes)) as ReadableStream<Uint8Array>;
}

/** Friend uploads a recalled object through the real chunked recall helper. */
async function uploadRecallChunks(options: {
  recallId: string;
  peerId: string;
  quotaBytes: number;
  bytes: Buffer;
}): Promise<void> {
  const chunks = planRecallChunks(
    options.bytes.length,
    PEER_RECALL_CHUNK_MAX_BYTES
  );
  for (let index = 0; index < chunks.length; index += 1) {
    const plan = chunks[index]!;
    const slice = options.bytes.subarray(plan.start, plan.start + plan.length);
    const result = await ingestRecallChunk({
      recallId: options.recallId,
      peerId: options.peerId,
      quotaBytes: options.quotaBytes,
      chunkIndex: index,
      chunkCount: chunks.length,
      totalBytes: options.bytes.length,
      declaredBytes: slice.length,
      body: streamOf(slice),
    });
    if (index < chunks.length - 1) expect(result.done).toBe(false);
    else expect(result.done).toBe(true);
  }
}

async function readRestoredTree(
  historyId: string,
  targetDir: string
): Promise<void> {
  await restorePathBackup(historyId, {
    confirm: true,
    targetPath: targetDir,
    allowRetarget: true,
  });
}

async function cleanupTemp(result: { tempDir: string | null }): Promise<void> {
  if (result.tempDir) {
    await fs.rm(result.tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

beforeEach(async () => {
  remoteUploads.clear();
  pinnedError = null;
  await db.delete(peerRunObjects);
  await db.delete(peerDeletes);
  await db.delete(peerRecalls);
  await db.delete(backupHistory);
  await db.delete(backupConfigs);
  await db.delete(peers);
  await fs.rm(path.join(storageRoot, 'peers-staging'), { recursive: true, force: true });
  await fs.rm(path.join(storageRoot, 'peers-dedup'), { recursive: true, force: true });
  await fs.rm(path.join(storageRoot, 'peers-recall'), { recursive: true, force: true });
});

describe('dedup Bro Space restore', () => {
  test('restores from still-staged objects and downloads a valid .age', async () => {
    const { sourceDir, bigBytes } = await setupSource('src-staged');
    const { peer } = await insertPeer('peer_staged');
    const config = peerConfig(peer, {
      id: 'cfg-staged',
      sourcePath: sourceDir,
      destinationPath: 'folders/staged',
    });
    const history = await runBackup(config, 'hist-staged');
    expect(history.status).toBe('success');
    expect(history.mailboxPending).toBe(true);

    // Friend never pulled: everything is read from this host's staging.
    const materialized = await resolveLocalRestoreArtifact({
      artifactPath: history.artifactPath!,
      destinationKind: 'peer',
      destinationPeer: peer,
      enableDedup: true,
      expectedSha256: history.artifactSha256,
      historyId: history.id,
      decrypt: true,
    });
    let plainBytes: Buffer;
    try {
      expect(materialized.localPath.endsWith('.tar.gz')).toBe(true);
      plainBytes = await fs.readFile(materialized.localPath);
      expect(plainBytes[0]).toBe(0x1f);
      expect(plainBytes[1]).toBe(0x8b);
      expect(gunzipSync(plainBytes).length).toBeGreaterThan(0);
      const [again] = await Promise.all([
        resolveLocalRestoreArtifact({
          artifactPath: history.artifactPath!,
          destinationKind: 'peer',
          destinationPeer: peer,
          enableDedup: true,
          expectedSha256: history.artifactSha256,
          historyId: history.id,
          decrypt: true,
        }),
      ]);
      try {
        expect((await fs.readFile(again.localPath)).equals(plainBytes)).toBe(true);
      } finally {
        await cleanupTemp(again);
      }
    } finally {
      await cleanupTemp(materialized);
    }

    const restoreTarget = path.join(root, 'staged-restore');
    await readRestoredTree(history.id, restoreTarget);
    expect(
      (await fs.readFile(path.join(restoreTarget, 'big.bin'))).equals(bigBytes)
    ).toBe(true);
    expect(
      await fs.readFile(path.join(restoreTarget, 'small.txt'), 'utf8')
    ).toBe('version one\n');

    // Download (decrypt:false) returns a valid age file that decrypts to the
    // exact same materialized archive.
    const downloaded = await resolveLocalRestoreArtifact({
      artifactPath: history.artifactPath!,
      destinationKind: 'peer',
      destinationPeer: peer,
      enableDedup: true,
      expectedSha256: history.artifactSha256,
      historyId: history.id,
      decrypt: false,
    });
    try {
      expect(downloaded.localPath.endsWith('.tar.gz.age')).toBe(true);
      const decryptedPath = path.join(root, 'staged-downloaded.tar.gz');
      await decryptLocalFile(downloaded.localPath, [activeKey.identity], decryptedPath);
      expect((await fs.readFile(decryptedPath)).equals(plainBytes)).toBe(true);
    } finally {
      await cleanupTemp(downloaded);
    }
  }, 30_000);

  test('mailbox restore after pulls recalls whole packs (4 MiB chunks) and rejects a corrupted upload', async () => {
    // > 4 MiB packed archive so at least one recall upload needs multiple
    // 4 MiB chunks through the real chunked upload helper.
    const { sourceDir, bigBytes } = await setupSource(
      'src-recall',
      4500 * 1024
    );
    const { peer, token } = await insertPeer('peer_recall');
    const config = peerConfig(peer, {
      id: 'cfg-recall',
      sourcePath: sourceDir,
      destinationPath: 'folders/recall',
    });
    const history = await runBackup(config, 'hist-recall');
    expect(history.status).toBe('success');
    expect(history.mailboxPending).toBe(true);

    const staged = await listStagedObjects(peer.id);
    const packKeys = staged
      .filter((object) => object.key.includes('/.lazybackup-chunks/packs/'))
      .map((object) => object.key);
    expect(packKeys.length).toBeGreaterThan(0);
    const receiver = new Map<string, Buffer>();
    await pullAllStaged(peer.id, token, receiver);
    expect((await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, history.id),
    }))?.mailboxPending).toBe(false);

    const restoreArgs = {
      artifactPath: history.artifactPath!,
      destinationKind: 'peer',
      destinationPeer: peer,
      enableDedup: true,
      expectedSha256: history.artifactSha256,
      historyId: history.id,
      decrypt: true,
    } as const;

    let pendingError: unknown = null;
    try {
      await resolveLocalRestoreArtifact(restoreArgs);
    } catch (error) {
      pendingError = error;
    }
    expect(pendingError).toBeInstanceOf(PeerRecallPendingError);
    const message = (pendingError as PeerRecallPendingError).message;
    const match = /Waiting for .* to send (\d+) of (\d+) packs/.exec(message);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(packKeys.length);
    expect(Number(match![2])).toBe(packKeys.length);

    const recalls = await db
      .select()
      .from(peerRecalls)
      .where(eq(peerRecalls.peerId, peer.id));
    const packRecalls = recalls.filter((row) => row.objectKey.includes('/packs/'));
    expect(packRecalls).toHaveLength(packKeys.length);
    for (const recall of packRecalls) {
      expect(recall.status).toBe('pending');
      expect(recall.expectedSha256).toBeTruthy();
      expect(recall.expectedSha256).toBe(
        path.posix.basename(recall.objectKey, '.pack')
      );
      expect(recall.historyId).toBe(history.id);
    }
    expect(
      packRecalls.some((row) => row.expectedSha256!.length === 64)
    ).toBe(true);

    // Simulate the friend uploading the packs back in chunks. The largest pack
    // needs more than one 4 MiB chunk.
    let sawMultiChunk = false;
    for (const recall of packRecalls) {
      const bytes = receiver.get(recall.objectKey);
      expect(bytes).toBeDefined();
      const chunks = planRecallChunks(bytes!.length, PEER_RECALL_CHUNK_MAX_BYTES);
      if (chunks.length > 1) sawMultiChunk = true;
      await uploadRecallChunks({
        recallId: recall.id,
        peerId: peer.id,
        quotaBytes: peer.quotaBytes,
        bytes: bytes!,
      });
    }
    expect(sawMultiChunk).toBe(true);

    const restoreTarget = path.join(root, 'recall-restore');
    await readRestoredTree(history.id, restoreTarget);
    expect(
      (await fs.readFile(path.join(restoreTarget, 'big.bin'))).equals(bigBytes)
    ).toBe(true);
    expect(
      await fs.readFile(path.join(restoreTarget, 'small.txt'), 'utf8')
    ).toBe('version one\n');

    // Consumed spools are gone.
    for (const recall of packRecalls) {
      expect(
        await fs
          .stat(recallSpoolPath(peer.id, recall.id))
          .then(() => true)
          .catch(() => false)
      ).toBe(false);
    }
    const remainingSpoolFiles = await fs
      .readdir(peerRecallDir(peer.id), { recursive: true, withFileTypes: true })
      .catch(() => []);
    expect(
      remainingSpoolFiles.filter((entry) => !entry.isDirectory())
    ).toHaveLength(0);

    // Corrupt recall upload fails its SHA-256 check and marks the recall failed.
    const freshPeer = await insertPeer('peer_corrupt');
    const corruptConfig = peerConfig(freshPeer.peer, {
      id: 'cfg-corrupt',
      sourcePath: sourceDir,
      destinationPath: 'folders/corrupt',
    });
    const corruptHistory = await runBackup(corruptConfig, 'hist-corrupt');
    const corruptReceiver = new Map<string, Buffer>();
    await pullAllStaged(freshPeer.peer.id, freshPeer.token, corruptReceiver);
    let corruptPending: unknown = null;
    try {
      await resolveLocalRestoreArtifact({
        artifactPath: corruptHistory.artifactPath!,
        destinationKind: 'peer',
        destinationPeer: freshPeer.peer,
        enableDedup: true,
        expectedSha256: corruptHistory.artifactSha256,
        historyId: corruptHistory.id,
      });
    } catch (error) {
      corruptPending = error;
    }
    expect(corruptPending).toBeInstanceOf(PeerRecallPendingError);
    const corruptRecall = (
      await db
        .select()
        .from(peerRecalls)
        .where(eq(peerRecalls.peerId, freshPeer.peer.id))
    ).find((row) => row.expectedSha256)!;
    const goodBytes = corruptReceiver.get(corruptRecall.objectKey)!;
    const corrupted = Buffer.from(goodBytes);
    corrupted[corrupted.length - 1] ^= 0xff;
    let uploadError: unknown = null;
    try {
      await uploadRecallChunks({
        recallId: corruptRecall.id,
        peerId: freshPeer.peer.id,
        quotaBytes: freshPeer.peer.quotaBytes,
        bytes: corrupted,
      });
    } catch (error) {
      uploadError = error;
    }
    expect(uploadError).toBeInstanceOf(Error);
    expect((uploadError as Error).message).toMatch(/SHA-256 mismatch/i);
    const failedRow = await db.query.peerRecalls.findFirst({
      where: eq(peerRecalls.id, corruptRecall.id),
    });
    expect(failedRow?.status).toBe('failed');
    expect(failedRow?.error).toMatch(/SHA-256 mismatch/i);
    expect(
      await fs
        .stat(recallSpoolPath(freshPeer.peer.id, corruptRecall.id))
        .then(() => true)
        .catch(() => false)
    ).toBe(false);
  }, 60_000);

  test('one history row with several packs creates one recall per pack and waits for all before consuming', async () => {
    const { sourceDir, bigBytes } = await setupSource('src-multi-pack', 420 * 1024);
    const { peer, token } = await insertPeer('peer_multi_pack');
    const config = peerConfig(peer, {
      id: 'cfg-multi-pack',
      sourcePath: sourceDir,
      destinationPath: 'folders/multi-pack',
    });
    const history1 = await runBackup(config, 'hist-multi-1');
    const receiver = new Map<string, Buffer>();
    await pullAllStaged(peer.id, token, receiver);

    // Tiny change: run 2's manifest reuses run 1's pack chunks and adds one
    // new pack, so one history row now needs recalls for two distinct packs.
    await fs.writeFile(path.join(sourceDir, 'small.txt'), 'version two\n');
    const history2 = await runBackup(config, 'hist-multi-2');
    expect(history2.status).toBe('success');
    await pullAllStaged(peer.id, token, receiver);

    const restoreArgs = {
      artifactPath: history2.artifactPath!,
      destinationKind: 'peer',
      destinationPeer: peer,
      enableDedup: true,
      expectedSha256: history2.artifactSha256,
      historyId: history2.id,
      decrypt: true,
    } as const;
    let pending: unknown = null;
    try {
      await resolveLocalRestoreArtifact(restoreArgs);
    } catch (error) {
      pending = error;
    }
    expect(pending).toBeInstanceOf(PeerRecallPendingError);
    expect((pending as PeerRecallPendingError).message).toMatch(
      /Waiting for .* to send 2 of 2 packs/
    );

    const recalls = await db
      .select()
      .from(peerRecalls)
      .where(eq(peerRecalls.historyId, history2.id));
    const packRecalls = recalls.filter((row) => row.objectKey.includes('/packs/'));
    expect(packRecalls).toHaveLength(2);
    expect(new Set(packRecalls.map((row) => row.objectKey)).size).toBe(2);
    for (const recall of packRecalls) {
      expect(recall.expectedSha256).toBe(
        path.posix.basename(recall.objectKey, '.pack')
      );
    }

    // Upload only the first ready pack: the restore must still report waiting
    // and must not consume the ready spool before every pack is ready.
    const [firstRecall, secondRecall] = packRecalls.sort((a, b) =>
      a.objectKey.localeCompare(b.objectKey)
    ) as [typeof packRecalls[number], typeof packRecalls[number]];
    await uploadRecallChunks({
      recallId: firstRecall.id,
      peerId: peer.id,
      quotaBytes: peer.quotaBytes,
      bytes: receiver.get(firstRecall.objectKey)!,
    });
    let partialPending: unknown = null;
    try {
      await resolveLocalRestoreArtifact(restoreArgs);
    } catch (error) {
      partialPending = error;
    }
    expect(partialPending).toBeInstanceOf(PeerRecallPendingError);
    expect((partialPending as PeerRecallPendingError).message).toMatch(
      /Waiting for .* to send 1 of 2 packs/
    );
    expect(
      await fs
        .stat(recallSpoolPath(peer.id, firstRecall.id))
        .then(() => true)
        .catch(() => false)
    ).toBe(true);

    await uploadRecallChunks({
      recallId: secondRecall.id,
      peerId: peer.id,
      quotaBytes: peer.quotaBytes,
      bytes: receiver.get(secondRecall.objectKey)!,
    });
    const restoreTarget = path.join(root, 'multi-pack-restore');
    await readRestoredTree(history2.id, restoreTarget);
    expect(
      (await fs.readFile(path.join(restoreTarget, 'big.bin'))).equals(bigBytes)
    ).toBe(true);
    expect(
      await fs.readFile(path.join(restoreTarget, 'small.txt'), 'utf8')
    ).toBe('version two\n');
    for (const recall of packRecalls) {
      expect(
        await fs
          .stat(recallSpoolPath(peer.id, recall.id))
          .then(() => true)
          .catch(() => false)
      ).toBe(false);
    }
    void history1;
  }, 30_000);

  test('direct transport restore fetches packs over HTTP, rejects a sha mismatch, and recovers from a missing catalog', async () => {
    const { sourceDir, bigBytes } = await setupSource('src-direct');
    const { peer } = await insertPeer('peer_direct_restore', {
      transport: 'direct',
      remoteBaseUrl: 'http://peer.test:3000',
      outboundToken: 'lbpeer_' + 'd'.repeat(64),
    });
    const config = peerConfig(peer, {
      id: 'cfg-direct-restore',
      sourcePath: sourceDir,
      destinationPath: 'folders/direct-restore',
    });
    const history = await runBackup(config, 'hist-direct-restore');
    expect(history.status).toBe('success');
    expect(history.mailboxPending).toBe(false);
    expect(remoteUploads.size).toBeGreaterThan(0);
    const base = 'folders/direct-restore';
    const packKeys = [...remoteUploads.keys()].filter((key) =>
      key.includes('/.lazybackup-chunks/packs/')
    );
    expect(packKeys.length).toBeGreaterThan(0);

    const restoreArgs = {
      artifactPath: history.artifactPath!,
      destinationKind: 'peer',
      destinationPeer: peer,
      enableDedup: true,
      expectedSha256: history.artifactSha256,
      historyId: history.id,
      decrypt: true,
    } as const;
    const materialized = await resolveLocalRestoreArtifact(restoreArgs);
    let plainBytes: Buffer;
    try {
      plainBytes = await fs.readFile(materialized.localPath);
      expect(gunzipSync(plainBytes).length).toBeGreaterThan(0);
    } finally {
      await cleanupTemp(materialized);
    }

    // Corrupt a pack on the fake peer: restore must fail its sha check.
    const packKey = packKeys[0]!;
    const goodPack = remoteUploads.get(packKey)!;
    const corrupted = Buffer.from(goodPack);
    corrupted[0] ^= 0xff;
    remoteUploads.set(packKey, corrupted);
    let integrityError: unknown = null;
    try {
      await resolveLocalRestoreArtifact(restoreArgs);
    } catch (error) {
      integrityError = error;
    }
    expect(integrityError).toBeInstanceOf(Error);
    expect((integrityError as Error).message).toMatch(/integrity check failed|sha256/i);
    remoteUploads.set(packKey, goodPack);

    // Disaster recovery: catalog gone; manifest + hinted indexes + packs are
    // fetched from the peer and the catalog is rebuilt.
    await removePeerDedupCatalog(peer.id);
    expect(
      await fs
        .stat(peerDedupDir(peer.id))
        .then(() => true)
        .catch(() => false)
    ).toBe(false);
    const recovered = await resolveLocalRestoreArtifact(restoreArgs);
    try {
      expect((await fs.readFile(recovered.localPath)).equals(plainBytes)).toBe(true);
    } finally {
      await cleanupTemp(recovered);
    }

    // Catalog rebuilt: manifest copy + every hinted pack index.
    const catalogBase = peerDedupBaseDir(peer.id, base);
    expect(catalogBase.endsWith(catalogBaseHash(base))).toBe(true);
    const manifestRel = history.artifactPath!.slice(
      `peer://${peer.id}/${base}/`.length
    );
    const manifestCopy = path.join(
      peerDedupManifestsDir(peer.id, base),
      ...manifestRel.split('/')
    );
    const manifestBytes = await fs.readFile(manifestCopy);
    expect(sha256Hex(manifestBytes)).toBe(history.artifactSha256!);
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as {
      packs: string[];
    };
    const catalogIndexes = (
      await fs.readdir(peerDedupIndexDir(peer.id, base))
    ).sort();
    expect(catalogIndexes).toEqual(
      manifest.packs.map((packId) => `${packId}.idx.age`).sort()
    );
  }, 30_000);
});
