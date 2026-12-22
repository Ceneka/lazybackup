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
import {
  ChunkMissingError,
  createLocalChunkStore,
  type ChunkStore,
  type LocalChunkStore,
} from './store';
import {
  serializeChunkManifest,
  type ChunkManifest,
} from './manifest';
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
    // A missing/wrong vault identity is not index damage.
    expect(wrong.damage.indexes).toEqual([]);
    expect(wrong.damage.packs).toEqual([]);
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

  test('double-read: transient pack corruption is not damage; read errors are unreadable, not damaged; local EIO counts as damaged', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await landPlain(dir, store);
    const [packId] = await packFiles(store);

    const wrap = (overrides: Partial<ChunkStore>): ChunkStore => ({
      label: store.label,
      listPacks: (signal) => store.listPacks(signal),
      listIndexes: (signal) => store.listIndexes(signal),
      putPack: (id, filePath, signal) => store.putPack(id, filePath, signal),
      putIndex: (name, bytes, signal) => store.putIndex(name, bytes, signal),
      readIndex: (name, signal) => store.readIndex(name, signal),
      readPackRanges: (id, ranges, signal) => store.readPackRanges(id, ranges, signal),
      deletePacks: (ids, signal) => store.deletePacks(ids, signal),
      deleteIndexes: (names, signal) => store.deleteIndexes(names, signal),
      putManifest: (relPath, bytes, signal) => store.putManifest(relPath, bytes, signal),
      readManifest: (relPath, signal) => store.readManifest(relPath, signal),
      listManifests: (signal) => store.listManifests(signal),
      sweepTemp: (olderThanMs, signal) => store.sweepTemp(olderThanMs, signal),
      dispose: () => store.dispose(),
      ...overrides,
    });

    let reads = 0;
    const flaky = wrap({
      readPackRanges: async (id, ranges, signal) => {
        const result = await store.readPackRanges(id, ranges, signal);
        if (id === packId) {
          reads += 1;
          if (reads === 1) {
            const copy = Buffer.from(result[0]!);
            copy[0]! ^= 0x01;
            return [copy];
          }
        }
        return result;
      },
    });
    const transient = await verifyChunkStore({ store: flaky, readData: true });
    expect(transient.ok).toBe(true);
    expect(transient.errorCount).toBe(0);
    expect(transient.damage).toEqual({
      packs: [],
      indexes: [],
      truncated: false,
      manifests: [],
    });

    const unreadable = wrap({
      readPackRanges: async () => {
        throw new Error('network read failed');
      },
    });
    const readError = await verifyChunkStore({ store: unreadable, readData: true });
    expect(readError.ok).toBe(false);
    expect(issueOf(readError.issues, 'pack-unreadable')?.object).toBe(packId);
    expect(readError.damage.packs).toEqual([]);
    expect(readError.damage.manifests).toEqual([]);

    const eio = wrap({
      readPackRanges: async (id, ranges, signal) => {
        if (id !== packId) return store.readPackRanges(id, ranges, signal);
        const error = new Error('Input/output error') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      },
    });
    const eioResult = await verifyChunkStore({ store: eio, readData: true });
    expect(eioResult.ok).toBe(false);
    expect(issueOf(eioResult.issues, 'pack-unreadable')?.object).toBe(packId);
    expect(eioResult.damage.packs).toEqual([packId!]);
  });

  test('index double-read: corrupt index is damage after two reads; transient corruption heals; read errors are not damage', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await landPlain(dir, store);
    const [indexName] = await indexFiles(store);

    const wrap = (readIndex: ChunkStore['readIndex']): ChunkStore => ({
      label: store.label,
      listPacks: (signal) => store.listPacks(signal),
      listIndexes: (signal) => store.listIndexes(signal),
      putPack: (id, filePath, signal) => store.putPack(id, filePath, signal),
      putIndex: (name, bytes, signal) => store.putIndex(name, bytes, signal),
      readIndex,
      readPackRanges: (id, ranges, signal) => store.readPackRanges(id, ranges, signal),
      deletePacks: (ids, signal) => store.deletePacks(ids, signal),
      deleteIndexes: (names, signal) => store.deleteIndexes(names, signal),
      putManifest: (relPath, bytes, signal) => store.putManifest(relPath, bytes, signal),
      readManifest: (relPath, signal) => store.readManifest(relPath, signal),
      listManifests: (signal) => store.listManifests(signal),
      sweepTemp: (olderThanMs, signal) => store.sweepTemp(olderThanMs, signal),
      dispose: () => store.dispose(),
    });

    let calls = 0;
    const transient = await verifyChunkStore({
      store: wrap(async (name, signal) => {
        calls += 1;
        if (calls === 1) return Buffer.from('{broken index');
        return store.readIndex(name, signal);
      }),
    });
    expect(transient.ok).toBe(true);
    expect(transient.damage.indexes).toEqual([]);

    const corrupt = await verifyChunkStore({
      store: wrap(async (name, signal) => {
        if (name !== indexName) return store.readIndex(name, signal);
        return Buffer.from('{not valid json');
      }),
    });
    expect(corrupt.ok).toBe(false);
    expect(corrupt.damage.indexes).toEqual([indexName!]);
    expect(issueOf(corrupt.issues, 'index-invalid')?.object).toBe(indexName);
    expect(corrupt.damage.manifests[0]?.missingChunks).toBeGreaterThan(0);

    const unreadable = await verifyChunkStore({
      store: wrap(async (name, signal) => {
        if (name !== indexName) return store.readIndex(name, signal);
        throw new Error('network read failed');
      }),
    });
    expect(unreadable.ok).toBe(false);
    expect(unreadable.damage.indexes).toEqual([]);
  });

  test('deep check ignores a pack retired by concurrent GC and errors if its index remains', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await landPlain(dir, store);
    const [packId] = await packFiles(store);

    const makeStore = (indexesGone: boolean): ChunkStore => {
      let retired = false;
      return {
        label: store.label,
        listPacks: async (signal) => (retired ? [] : store.listPacks(signal)),
        listIndexes: async (signal) =>
          retired && indexesGone ? [] : store.listIndexes(signal),
        putPack: (id, filePath, signal) => store.putPack(id, filePath, signal),
        putIndex: (name, bytes, signal) => store.putIndex(name, bytes, signal),
        readIndex: (name, signal) => store.readIndex(name, signal),
        readPackRanges: async (id, ranges, signal) => {
          if (id === packId) {
            retired = true;
            throw new ChunkMissingError(`${id}.pack`, store.label, 'pack');
          }
          return store.readPackRanges(id, ranges, signal);
        },
        deletePacks: (ids, signal) => store.deletePacks(ids, signal),
        deleteIndexes: (names, signal) => store.deleteIndexes(names, signal),
        putManifest: (relPath, bytes, signal) => store.putManifest(relPath, bytes, signal),
        readManifest: (relPath, signal) => store.readManifest(relPath, signal),
        listManifests: (signal) => store.listManifests(signal),
        sweepTemp: (olderThanMs, signal) => store.sweepTemp(olderThanMs, signal),
        dispose: () => store.dispose(),
      };
    };

    const gone = await verifyChunkStore({ store: makeStore(true), readData: true });
    expect(gone.ok).toBe(true);
    expect(gone.errorCount).toBe(0);
    expect(gone.damage.packs).toEqual([]);

    const packGoneIndexStays = await verifyChunkStore({
      store: makeStore(false),
      readData: true,
    });
    expect(packGoneIndexStays.ok).toBe(false);
    expect(issueOf(packGoneIndexStays.issues, 'pack-unreadable')?.object).toBe(packId);
    expect(packGoneIndexStays.damage.packs).toEqual([]);
  });

  test('canonical location rule: damagedChunks only counts the location a restore would pick', async () => {
    const run = async (corrupt: 'smaller' | 'larger') => {
      const dir = await tempDir();
      const baseDir = path.join(dir, 'dest');
      const store = createLocalChunkStore({ baseDir });
      const rawShared = Buffer.from('shared chunk content '.repeat(200));
      const rawExtra = Buffer.from('extra chunk content '.repeat(200));
      const blobShared = gzipSync(rawShared);
      const blobExtra = gzipSync(rawExtra);
      const idShared = sha256(rawShared);
      const idExtra = sha256(rawExtra);
      const packA = await writeManualPack(store, dir, [
        { id: idShared, bytes: blobShared },
      ]);
      const packB = await writeManualPack(store, dir, [
        { id: idExtra, bytes: blobExtra },
        { id: idShared, bytes: blobShared },
      ]);
      expect(packA.packId).not.toBe(packB.packId);
      const manifest: ChunkManifest = {
        format: 'lazybackup-chunks',
        version: 2,
        createdAt: new Date().toISOString(),
        archive: 'canon.sql.gz',
        encoding: 'gzip-members',
        encryption: null,
        chunker: {
          algorithm: 'fastcdc-gear32-v1',
          min: 65536,
          avg: 131072,
          max: 524288,
        },
        store: '.lazybackup-chunks',
        chunks: [idShared],
        packs: [idShared],
        rawSize: rawShared.length,
        contentSha256: idShared,
      };
      const manifestRel = chunkManifestName('canon.sql.gz');
      await store.putManifest(manifestRel, serializeChunkManifest(manifest));
      const sorted = [packA, packB].sort((a, b) =>
        a.packId.localeCompare(b.packId)
      );
      const targetPack = corrupt === 'smaller' ? sorted[0]! : sorted[1]!;
      const target = {
        pack: targetPack,
        offset: targetPack.packId === packA.packId ? 0 : blobExtra.length,
      };
      const packPath = path.join(baseDir, '.lazybackup-chunks', 'packs', `${target.pack.packId}.pack`);
      const bytes = await fs.readFile(packPath);
      bytes[target.offset + Math.floor(blobShared.length / 2)]! ^= 0x01;
      await fs.writeFile(packPath, bytes);

      const deep = await verifyChunkStore({ store, readData: true });
      expect(deep.ok).toBe(false);
      expect(deep.damage.packs).toEqual([target.pack.packId]);
      return { deep, manifestRel };
    };

    const largerCorrupt = await run('larger');
    expect(largerCorrupt.deep.damage.manifests).toEqual([]);

    const smallerCorrupt = await run('smaller');
    expect(smallerCorrupt.deep.damage.manifests).toEqual([
      { relPath: smallerCorrupt.manifestRel, missingChunks: 0, damagedChunks: 1 },
    ]);
  });

  test('onProgress reports metadata and data phases with final totals', async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    await landPlain(dir, store);

    const quickEvents: Array<{
      phase: 'metadata' | 'data';
      packsDone: number;
      packsTotal: number;
      bytesDone: number;
      bytesTotal: number;
    }> = [];
    const quick = await verifyChunkStore({
      store,
      onProgress: (progress) => quickEvents.push(progress),
    });
    expect(quickEvents.length).toBeGreaterThan(0);
    expect(quickEvents.every((event) => event.phase === 'metadata')).toBe(true);
    const quickLast = quickEvents[quickEvents.length - 1]!;
    expect(quickLast.packsTotal).toBe(quick.indexes.count);
    expect(quickLast.packsDone).toBe(quickLast.packsTotal);
    expect(quickLast.bytesDone).toBe(quickLast.bytesTotal);
    expect(quickLast.bytesTotal).toBeGreaterThan(0);

    const deepEvents: typeof quickEvents = [];
    const deep = await verifyChunkStore({
      store,
      readData: true,
      onProgress: (progress) => deepEvents.push(progress),
    });
    expect(deepEvents.some((event) => event.phase === 'metadata')).toBe(true);
    expect(deepEvents.some((event) => event.phase === 'data')).toBe(true);
    const deepLast = deepEvents[deepEvents.length - 1]!;
    expect(deepLast.phase).toBe('data');
    expect(deepLast.packsTotal).toBe(deep.packs.count);
    expect(deepLast.packsDone).toBe(deepLast.packsTotal);
    expect(deepLast.bytesTotal).toBe(deep.packs.bytes);
    expect(deepLast.bytesDone).toBe(deepLast.bytesTotal);
  });
});
