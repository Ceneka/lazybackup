import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { generateAgeKeyPair } from '@/lib/crypto/age';
import { deriveChunkKey } from './chunk-id';
import { landChunkedArtifact } from './land';
import { chunkManifestName } from './manifest';
import {
  PACK_INDEX_FORMAT,
  PACK_INDEX_VERSION,
  indexFileName,
  parseChunkIndex,
  serializeChunkIndex,
  type ChunkIndex,
} from './pack-index';
import { createLocalChunkStore, type LocalChunkStore } from './store';
import { verifyChunkStore, type DedupVerifyIssue } from './verify';

const tempDirs: string[] = [];

async function tempDir(prefix = 'lazybackup-verify-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function sha256(input: Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

function makeData(size: number, seed = 7): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 0xff;
  };
  for (let i = 0; i < size; i += 1) {
    out[i] = i % 5 === 0 ? 0 : next();
  }
  return out;
}

async function gzipToFile(data: Buffer, dir: string, name: string): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, gzipSync(data, { level: 6 }));
  return filePath;
}

async function landPlain(
  dir: string,
  store: LocalChunkStore,
  options: { name?: string; manifestRelPath?: string; size?: number; seed?: number } = {}
): Promise<Awaited<ReturnType<typeof landChunkedArtifact>>> {
  const name = options.name ?? 'data.sql.gz';
  const filePath = await gzipToFile(makeData(options.size ?? 700 * 1024, options.seed), dir, name);
  return landChunkedArtifact({
    localFilePath: filePath,
    archiveName: name,
    store,
    manifestRelPath: options.manifestRelPath ?? chunkManifestName(name),
    encryption: null,
    packTargetBytes: 256 * 1024,
  });
}

async function indexFiles(store: LocalChunkStore): Promise<string[]> {
  return (await store.listIndexes()).map((info) => info.name).sort();
}

async function packFiles(store: LocalChunkStore): Promise<string[]> {
  return (await store.listPacks()).map((info) => info.name).sort();
}

function codes(issues: DedupVerifyIssue[]): string[] {
  return issues.map((issue) => issue.code);
}

function issueOf(issues: DedupVerifyIssue[], code: string): DedupVerifyIssue | undefined {
  return issues.find((issue) => issue.code === code);
}

async function snapshotTree(root: string): Promise<string[]> {
  const entries: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const full = path.join(dir, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, childRel);
      } else {
        entries.push(`${childRel}:${sha256(await fs.readFile(full))}`);
      }
    }
  };
  await walk(root, '');
  return entries;
}

async function writeManualPack(
  store: LocalChunkStore,
  dir: string,
  blobs: Array<{ id: string; bytes: Buffer }>
): Promise<{ packId: string; packBytes: Buffer }> {
  const packBytes = Buffer.concat(blobs.map((blob) => blob.bytes));
  const packId = sha256(packBytes);
  const tempPath = path.join(dir, `manual-pack-${packId}.tmp`);
  await fs.writeFile(tempPath, packBytes, { mode: 0o600 });
  await store.putPack(packId, tempPath);
  let offset = 0;
  const chunks = blobs.map((blob) => {
    const entry: [string, number, number] = [blob.id, offset, blob.bytes.length];
    offset += blob.bytes.length;
    return entry;
  });
  const index: ChunkIndex = {
    format: PACK_INDEX_FORMAT,
    version: PACK_INDEX_VERSION,
    pack: packId,
    packSize: packBytes.length,
    encryption: 'none',
    chunks,
  };
  await store.putIndex(indexFileName(packId, false), serializeChunkIndex(index));
  return { packId, packBytes };
}

describe('verifyChunkStore', () => {
  test('healthy plain store passes quick and deep checks with multiple manifests', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const first = await landPlain(dir, store);
    await landPlain(dir, store, {
      name: 'data.sql.gz',
      manifestRelPath: '2026-12-20_03-00-00/data.sql.gz.chunks.json',
      seed: 7,
    });

    const quick = await verifyChunkStore({ store });
    expect(quick.ok).toBe(true);
    expect(quick.errorCount).toBe(0);
    expect(quick.warningCount).toBe(0);
    expect(quick.readData).toBe(false);
    expect(quick.manifests.count).toBe(2);
    expect(quick.packs.count).toBeGreaterThan(0);
    expect(quick.chunks.live).toBeGreaterThan(0);
    expect(quick.chunks.missing).toBe(0);

    const deep = await verifyChunkStore({
      store,
      readData: true,
      expectedManifests: new Map([[first.manifestRelPath, first.manifestSha256]]),
    });
    expect(deep.ok).toBe(true);
    expect(deep.readData).toBe(true);
    expect(deep.issues).toEqual([]);
  });

  test('bit rot in a pack passes the structure check but fails a deep check', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await landPlain(dir, store);
    const [packId] = await packFiles(store);
    const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${packId}.pack`);
    const bytes = await fs.readFile(packPath);
    bytes[Math.floor(bytes.length / 2)] ^= 0x01;
    await fs.writeFile(packPath, bytes);

    const quick = await verifyChunkStore({ store });
    expect(quick.ok).toBe(true);

    const deep = await verifyChunkStore({ store, readData: true });
    expect(deep.ok).toBe(false);
    const corrupt = issueOf(deep.issues, 'pack-corrupt');
    expect(corrupt).toBeTruthy();
    expect(corrupt!.severity).toBe('error');
    expect(corrupt!.object).toBe(packId);
  });

  test('a tampered plain index that swaps chunk ids is caught by the deep check', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await landPlain(dir, store);
    const [indexName] = await indexFiles(store);
    const packId = indexName!.replace(/\.idx$/, '');
    const indexPath = path.join(baseDir, '.lazybackup-chunks', 'index', indexName!);
    const index = parseChunkIndex(await fs.readFile(indexPath), {
      packId,
      encryption: 'none',
    });
    expect(index.chunks.length).toBeGreaterThanOrEqual(2);
    const firstId = index.chunks[0]![0];
    const secondId = index.chunks[1]![0];
    expect(firstId).not.toBe(secondId);
    index.chunks[0] = [secondId, index.chunks[0]![1], index.chunks[0]![2]];
    index.chunks[1] = [firstId, index.chunks[1]![1], index.chunks[1]![2]];
    await fs.writeFile(indexPath, serializeChunkIndex(index));

    const quick = await verifyChunkStore({ store });
    expect(quick.ok).toBe(true);
    const deep = await verifyChunkStore({ store, readData: true });
    expect(deep.ok).toBe(false);
    const corrupt = issueOf(deep.issues, 'chunk-corrupt');
    expect(corrupt).toBeTruthy();
    expect(corrupt!.object).toBe(packId);
    expect(corrupt!.count).toBeGreaterThanOrEqual(2);
  });

  test('missing pack or missing index is reported as missing chunks', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await landPlain(dir, store);
    const [packId] = await packFiles(store);
    await store.deletePacks([packId!]);
    const noPack = await verifyChunkStore({ store });
    expect(noPack.ok).toBe(false);
    expect(issueOf(noPack.issues, 'chunk-missing')).toBeTruthy();
    expect(issueOf(noPack.issues, 'orphan-index')).toBeTruthy();
    expect(noPack.chunks.missing).toBeGreaterThan(0);

    const dir2 = await tempDir();
    const base2 = path.join(dir2, 'dest');
    const store2 = createLocalChunkStore({ baseDir: base2 });
    await landPlain(dir2, store2);
    const [indexName] = await indexFiles(store2);
    await store2.deleteIndexes([indexName!]);
    const noIndex = await verifyChunkStore({ store: store2 });
    expect(noIndex.ok).toBe(false);
    expect(issueOf(noIndex.issues, 'chunk-missing')).toBeTruthy();
    expect(issueOf(noIndex.issues, 'orphan-pack')).toBeTruthy();
  });

  test('invalid manifest and manifest/store mismatch are errors', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const landed = await landPlain(dir, store);
    const manifestPath = path.join(baseDir, landed.manifestRelPath);
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.store = '../.lazybackup-chunks';
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    const mismatch = await verifyChunkStore({ store });
    expect(mismatch.ok).toBe(false);
    expect(issueOf(mismatch.issues, 'manifest-store-mismatch')).toBeTruthy();

    await fs.writeFile(manifestPath, '{"broken":');
    const invalid = await verifyChunkStore({ store });
    expect(invalid.ok).toBe(false);
    expect(issueOf(invalid.issues, 'manifest-invalid')).toBeTruthy();
  });

  test('expected manifests from history are checked for hashes and presence', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const landed = await landPlain(dir, store);

    const ok = await verifyChunkStore({
      store,
      expectedManifests: { [landed.manifestRelPath]: landed.manifestSha256 },
    });
    expect(ok.ok).toBe(true);

    const bad = await verifyChunkStore({
      store,
      expectedManifests: {
        [landed.manifestRelPath]: '0'.repeat(64),
        'missing.sql.gz.chunks.json': '1'.repeat(64),
      },
    });
    expect(bad.ok).toBe(false);
    expect(issueOf(bad.issues, 'manifest-hash-mismatch')).toBeTruthy();
    expect(issueOf(bad.issues, 'manifest-missing')).toBeTruthy();
  });

  test('orphan and unreferenced objects are warnings, not errors', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await landPlain(dir, store);

    // Unreferenced pack + index with one valid plain chunk.
    const raw = Buffer.from('unreferenced chunk data');
    const blob = gzipSync(raw, { level: 6 });
    await writeManualPack(store, dir, [{ id: sha256(raw), bytes: blob }]);

    // Orphan pack without an index.
    const orphanBytes = Buffer.from('orphan pack bytes');
    const orphanId = sha256(orphanBytes);
    const orphanTmp = path.join(dir, 'orphan.tmp');
    await fs.writeFile(orphanTmp, orphanBytes);
    await store.putPack(orphanId, orphanTmp);

    // Index without a pack.
    const missingPackId = sha256(Buffer.from('missing pack'));
    const missingIndex: ChunkIndex = {
      format: PACK_INDEX_FORMAT,
      version: PACK_INDEX_VERSION,
      pack: missingPackId,
      packSize: blob.length,
      encryption: 'none',
      chunks: [[sha256(Buffer.from('x')), 0, blob.length]],
    };
    await store.putIndex(indexFileName(missingPackId, false), serializeChunkIndex(missingIndex));

    const result = await verifyChunkStore({ store });
    expect(result.ok).toBe(true);
    expect(issueOf(result.issues, 'unreferenced-pack')?.severity).toBe('warning');
    expect(issueOf(result.issues, 'orphan-pack')?.severity).toBe('warning');
    expect(issueOf(result.issues, 'orphan-index')?.severity).toBe('warning');
    expect(result.packs.orphans).toBe(1);

    const deep = await verifyChunkStore({ store, readData: true });
    expect(deep.ok).toBe(true);
  });

  test('encrypted stores require identities and verify chunks with them', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'verify-config', [recipient]);
    const filePath = await gzipToFile(makeData(700 * 1024, 11), dir, 'enc.sql.gz');
    const landed = await landChunkedArtifact({
      localFilePath: filePath,
      archiveName: 'enc.sql.gz',
      store,
      manifestRelPath: chunkManifestName('enc.sql.gz'),
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
      packTargetBytes: 256 * 1024,
    });

    const missing = await verifyChunkStore({ store });
    expect(missing.ok).toBe(false);
    expect(issueOf(missing.issues, 'identities-missing')).toBeTruthy();

    const quick = await verifyChunkStore({ store, identities: [identity] });
    expect(quick.ok).toBe(true);
    expect(quick.errorCount).toBe(0);

    const deep = await verifyChunkStore({
      store,
      identities: () => Promise.resolve([identity]),
      readData: true,
      expectedManifests: new Map([[landed.manifestRelPath, landed.manifestSha256]]),
    });
    expect(deep.ok).toBe(true);
    expect(deep.errorCount).toBe(0);

    const wrongKey = await generateAgeKeyPair();
    const wrong = await verifyChunkStore({ store, identities: [wrongKey.identity] });
    expect(wrong.ok).toBe(false);
    expect(codes(wrong.issues)).toContain('index-invalid');
  });

  test('encrypted bit rot is caught by the deep check', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'verify-config-2', [recipient]);
    const filePath = await gzipToFile(makeData(600 * 1024, 13), dir, 'enc2.sql.gz');
    await landChunkedArtifact({
      localFilePath: filePath,
      archiveName: 'enc2.sql.gz',
      store,
      manifestRelPath: chunkManifestName('enc2.sql.gz'),
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
      packTargetBytes: 256 * 1024,
    });
    const [packId] = await packFiles(store);
    const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${packId}.pack`);
    const bytes = await fs.readFile(packPath);
    bytes[Math.floor(bytes.length / 2)] ^= 0x01;
    await fs.writeFile(packPath, bytes);

    const quick = await verifyChunkStore({ store, identities: [identity] });
    expect(quick.ok).toBe(true);
    const deep = await verifyChunkStore({ store, identities: [identity], readData: true });
    expect(deep.ok).toBe(false);
    expect(issueOf(deep.issues, 'pack-corrupt')).toBeTruthy();
  });

  test('tampered sealed metadata in an encrypted manifest is an error', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const { identity, recipient } = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'verify-config-3', [recipient]);
    const filePath = await gzipToFile(makeData(300 * 1024, 17), dir, 'enc3.sql.gz');
    const landed = await landChunkedArtifact({
      localFilePath: filePath,
      archiveName: 'enc3.sql.gz',
      store,
      manifestRelPath: chunkManifestName('enc3.sql.gz'),
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
    });
    const manifestPath = path.join(baseDir, landed.manifestRelPath);
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as {
      sealed: string;
    };
    const sealedBytes = Buffer.from(manifest.sealed, 'base64');
    sealedBytes[sealedBytes.length - 1] ^= 0x01;
    manifest.sealed = sealedBytes.toString('base64');
    await fs.writeFile(manifestPath, JSON.stringify(manifest));

    const result = await verifyChunkStore({ store, identities: [identity] });
    expect(result.ok).toBe(false);
    expect(issueOf(result.issues, 'manifest-invalid')).toBeTruthy();
  });

  test('plain and encrypted runs in one store resolve in their own modes', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await landPlain(dir, store, { name: 'plain.sql.gz' });
    const { identity, recipient } = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(identity, 'verify-mixed', [recipient]);
    const encPath = await gzipToFile(makeData(500 * 1024, 19), dir, 'enc.sql.gz');
    await landChunkedArtifact({
      localFilePath: encPath,
      archiveName: 'enc.sql.gz',
      store,
      manifestRelPath: chunkManifestName('enc.sql.gz'),
      encryption: { recipients: [recipient], chunkKey },
      identities: [identity],
      packTargetBytes: 256 * 1024,
    });

    const result = await verifyChunkStore({
      store,
      identities: [identity],
      readData: true,
    });
    expect(result.ok).toBe(true);
    expect(result.manifests.count).toBe(2);
    expect(result.issues).toEqual([]);
  });

  test('verification never modifies the destination', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await landPlain(dir, store);
    const before = await snapshotTree(baseDir);
    const result = await verifyChunkStore({ store, readData: true });
    expect(result.ok).toBe(true);
    expect(await snapshotTree(baseDir)).toEqual(before);
  });
});
