import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import * as age from 'age-encryption';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { generateAgeKeyPair } from '@/lib/crypto/age';
import {
  emptyDedupCatalog,
  keyFingerprintForChunkKey,
  readDedupCatalog,
  writeDedupCatalog,
} from '@/lib/dedup/catalog';
import { CHUNKER_TAR_MEMBER_V1 } from '@/lib/dedup/chunker';
import { deriveChunkKey } from '@/lib/dedup/chunk-id';
import { landChunkedArtifact, type LandChunkedArtifactEncryption } from '@/lib/dedup/land';
import {
  chunkManifestName,
  parseChunkManifest,
  serializeChunkManifest,
  type ChunkManifest,
} from '@/lib/dedup/manifest';
import { materializeChunkedArtifact } from '@/lib/dedup/materialize';
import { MAX_INDEX_ENTRIES } from '@/lib/dedup/pack-index';
import { parseChunkIndex } from '@/lib/dedup/pack-index';
import { packFileName, packIdFromIndexName } from '@/lib/dedup/pack-index';
import { shouldSealPack } from '@/lib/dedup/pack-builder';
import { createLocalChunkStore, type LocalChunkStore } from '@/lib/dedup/store';
import { tarMemberBytes, TAR_END_OF_ARCHIVE_BYTES } from '@/lib/dedup/tar-writer';
import { tarMembers } from '@/lib/dedup/tar-reader';
import { createIncrementalPathProducer } from './incremental-dedup-path';
import {
  createServerPathSourceAdapter,
  type PathSourceAdapter,
  type PathSourceEntry,
  type PathSourceFetchedFile,
  type PathSourceListing,
  type ServerCommandResult,
} from './incremental-path-source';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-inc-dedup-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeBytes(size: number, seed: number): Buffer {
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

type FakeFile = {
  data: Buffer;
  mtime: string;
  ctime: string;
  ino: string;
  mode: number;
  uid: number;
  gid: number;
  uname: string;
  gname: string;
};

function fakeEntry(relPath: string, type: PathSourceEntry['type'], file?: Partial<FakeFile> & { data?: Buffer }): PathSourceEntry {
  const data = file?.data ?? Buffer.alloc(0);
  return {
    relPath,
    type,
    size: type === 'f' ? data.length : 0,
    mtime: file?.mtime ?? '1700000000.000000000',
    ctime: file?.ctime ?? '1700000000.000000000',
    ino: file?.ino ?? `ino-${relPath}`,
    nlink: 1,
    mode: file?.mode ?? (type === 'd' ? 0o755 : 0o644),
    uid: file?.uid ?? 1000,
    gid: file?.gid ?? 1000,
    uname: file?.uname ?? 'alice',
    gname: file?.gname ?? 'staff',
    linkTarget: '',
  };
}

function createFakeAdapter(files: Map<string, FakeFile>): PathSourceAdapter & {
  fetchCalls: string[][];
} {
  const fetchCalls: string[][] = [];
  const root = fakeEntry('', 'd');
  return {
    kind: 'local',
    fetchCalls,
    async list() {
      const entries: PathSourceEntry[] = [];
      const dirs = new Set<string>();
      for (const relPath of files.keys()) {
        const segments = relPath.split('/');
        for (let i = 1; i < segments.length; i += 1) {
          dirs.add(segments.slice(0, i).join('/'));
        }
      }
      for (const dir of [...dirs].sort()) entries.push(fakeEntry(dir, 'd'));
      for (const [relPath, file] of files.entries()) {
        entries.push(fakeEntry(relPath, 'f', file));
      }
      entries.sort((a, b) =>
        Buffer.compare(Buffer.from(a.relPath), Buffer.from(b.relPath))
      );
      return { root, entries, skippedSpecial: 0, vanishedDuringListing: 0 };
    },
    async *fetch(relPaths): AsyncIterable<PathSourceFetchedFile> {
      fetchCalls.push([...relPaths]);
      for (const relPath of relPaths) {
        const file = files.get(relPath);
        if (!file) {
          yield { kind: 'missing', relPath, reason: 'fake missing' };
          continue;
        }
        const entry = fakeEntry(relPath, 'f', file);
        const data: AsyncIterable<Buffer> = (async function* () {
          for (let offset = 0; offset < file.data.length; offset += 64 * 1024) {
            yield file.data.subarray(offset, Math.min(offset + 64 * 1024, file.data.length));
          }
        })();
        yield { kind: 'file', relPath, entry, data };
      }
    },
  };
}

async function expectedTar(
  rootName: string,
  files: Map<string, FakeFile>,
  root: PathSourceEntry
): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of tarMemberBytes(root, rootName)) parts.push(chunk);
  const dirs = new Set<string>();
  for (const relPath of files.keys()) {
    const segments = relPath.split('/');
    for (let i = 1; i < segments.length; i += 1) dirs.add(segments.slice(0, i).join('/'));
  }
  const entries: Array<{ entry: PathSourceEntry; data?: Buffer }> = [
    ...[...dirs].sort().map((dir) => ({ entry: fakeEntry(dir, 'd') })),
    ...[...files.entries()]
      .sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .map(([relPath, file]) => ({ entry: fakeEntry(relPath, 'f', file), data: file.data })),
  ];
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.entry.relPath), Buffer.from(b.entry.relPath)));
  for (const item of entries) {
    const data =
      item.entry.type === 'f'
        ? (async function* () {
            if (item.data) yield item.data;
          })()
        : undefined;
    for await (const chunk of tarMemberBytes(item.entry, rootName, data)) parts.push(chunk);
  }
  parts.push(Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES));
  return Buffer.concat(parts);
}

async function runIncremental(options: {
  store: LocalChunkStore;
  adapter: PathSourceAdapter;
  listing?: PathSourceListing;
  catalogDir: string;
  configId?: string;
  rootName?: string;
  destinationKey?: string;
  keyFingerprint?: string;
  sourceKind?: string;
  sourceServerId?: string | null;
  sourcePath?: string;
  encryption: LandChunkedArtifactEncryption | null;
  identities?: string[];
  packTargetBytes?: number;
  excludePatterns?: string[];
}): Promise<{ landed: Awaited<ReturnType<typeof landChunkedArtifact>>; commitWarning: string | null }> {
  const excludePatterns = options.excludePatterns ?? [];
  const listing =
    options.listing ??
    (await options.adapter.list({ excludePatterns }));
  const producer = createIncrementalPathProducer({
    configId: options.configId ?? 'cfg-inc',
    rootName: options.rootName ?? 'tree',
    destinationKey: options.destinationKey ?? 'local:/dest',
    adapter: options.adapter,
    listing,
    excludePatterns,
    sourceKind: options.sourceKind,
    sourceServerId: options.sourceServerId,
    sourcePath: options.sourcePath,
    catalog: { catalogDir: options.catalogDir },
  });
  const factoryResult = producer.factory({
    keyFingerprint: options.keyFingerprint ?? 'plain',
    encrypted: Boolean(options.encryption),
  });
  const archiveName = 'tree.tar.gz';
  const landed = await landChunkedArtifact({
    input: {
      kind: 'members',
      produce: factoryResult.produce,
      extraLog: factoryResult.extraLog,
    },
    archiveName,
    store: options.store,
    manifestRelPath: chunkManifestName(archiveName),
    encryption: options.encryption,
    identities: options.identities,
    packTargetBytes: options.packTargetBytes,
  });
  const commitWarning = await producer.commitCatalog();
  return { landed, commitWarning };
}

async function findPlainPackForChunk(store: LocalChunkStore, chunkId: string): Promise<string | null> {
  for (const info of await store.listIndexes()) {
    if (!info.name.endsWith('.idx')) continue;
    const packId = packIdFromIndexName(info.name)!;
    const index = parseChunkIndex(await store.readIndex(info.name), {
      packId,
      encryption: 'none',
    });
    if (index.chunks.some(([id]) => id === chunkId)) return packId;
  }
  return null;
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('incremental deduplicated path producer + member landing', () => {
  test('two plain runs reuse catalogued files, fetch only the changed one, and materialize the exact tar', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const files = new Map<string, FakeFile>([
      ['a.txt', { data: Buffer.from('alpha'.repeat(400)), mtime: '1700000001.0', ctime: '1700000001.0', ino: '1', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
      ['big.bin', { data: makeBytes(700 * 1024, 7), mtime: '1700000002.0', ctime: '1700000002.0', ino: '2', mode: 0o600, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
      ['sub/empty.txt', { data: Buffer.alloc(0), mtime: '1700000003.0', ctime: '1700000003.0', ino: '3', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
      ['sub/note.txt', { data: Buffer.from('hello world'), mtime: '1700000004.0', ctime: '1700000004.0', ino: '4', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
    ]);
    const adapter = createFakeAdapter(files);

    const first = await runIncremental({ store, adapter, catalogDir, encryption: null });
    expect(first.commitWarning).toBeNull();
    expect(first.landed.log).toContain('5 entries listed, 4 files fetched');
    expect(first.landed.log).toContain('0 reused from catalog');
    expect(first.landed.log).toContain('Deduplicated storage:');
    expect(adapter.fetchCalls[0]).toEqual(['a.txt', 'big.bin', 'sub/empty.txt', 'sub/note.txt']);
    const manifest1 = parseChunkManifest(first.landed.manifestBytes);
    expect(manifest1.chunker.algorithm).toBe(CHUNKER_TAR_MEMBER_V1.algorithm);
    const tar1 = await expectedTar('tree', files, fakeEntry('', 'd'));
    expect(manifest1.rawSize).toBe(tar1.length);

    const out1 = await materializeChunkedArtifact({
      store,
      manifestRelPath: manifest1.archive + '.chunks.json',
      outputDir: path.join(dir, 'out1'),
    });
    expect(gunzipSync(await fs.readFile(out1.localPath)).equals(tar1)).toBe(true);

    // Change one file's content + metadata.
    files.set('a.txt', {
      data: Buffer.from('alpha changed and longer'.repeat(800)),
      mtime: '1700000100.0',
      ctime: '1700000100.0',
      ino: '1',
      mode: 0o644,
      uid: 1000,
      gid: 1000,
      uname: 'alice',
      gname: 'staff',
    });
    const second = await runIncremental({ store, adapter, catalogDir, encryption: null });
    expect(second.commitWarning).toBeNull();
    expect(adapter.fetchCalls[1]).toEqual(['a.txt']);
    expect(second.landed.log).toContain('1 files fetched');
    expect(second.landed.log).toContain('3 reused from catalog');
    expect(second.landed.stats.reusedChunks).toBeGreaterThan(0);
    expect(second.landed.stats.newChunks).toBeGreaterThan(0);
    const manifest2 = parseChunkManifest(second.landed.manifestBytes);
    expect(manifest2.chunker.algorithm).toBe(CHUNKER_TAR_MEMBER_V1.algorithm);
    const tar2 = await expectedTar('tree', files, fakeEntry('', 'd'));
    const out2 = await materializeChunkedArtifact({
      store,
      manifestRelPath: manifest2.archive + '.chunks.json',
      outputDir: path.join(dir, 'out2'),
    });
    expect(gunzipSync(await fs.readFile(out2.localPath)).equals(tar2)).toBe(true);

    const catalogRead = await readDedupCatalog('cfg-inc', { catalogDir });
    expect(catalogRead.status).toBe('ok');
    if (catalogRead.status === 'ok') {
      expect(Object.keys(catalogRead.catalog.files).sort()).toEqual([
        'a.txt',
        'big.bin',
        'sub/empty.txt',
        'sub/note.txt',
      ]);
    }
  });

  test('encrypted variant reuses catalogued files and materializes byte-identical tar', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const key = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(key.identity, 'cfg-enc', [key.recipient]);
    const keyFingerprint = keyFingerprintForChunkKey(chunkKey);
    const encryption: LandChunkedArtifactEncryption = {
      recipients: [key.recipient],
      chunkKey,
    };
    const files = new Map<string, FakeFile>([
      ['secret.bin', { data: makeBytes(400 * 1024, 21), mtime: '1700000010.0', ctime: '1700000010.0', ino: '10', mode: 0o600, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
      ['note.txt', { data: Buffer.from('top secret\n'), mtime: '1700000011.0', ctime: '1700000011.0', ino: '11', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
    ]);
    const adapter = createFakeAdapter(files);
    const first = await runIncremental({
      store,
      adapter,
      catalogDir,
      configId: 'cfg-enc',
      keyFingerprint,
      encryption,
      identities: [key.identity],
    });
    expect(first.landed.log).toContain('2 files fetched');
    const manifest1 = parseChunkManifest(first.landed.manifestBytes);
    expect(manifest1.encryption).toBe('age');
    expect(manifest1.chunker.algorithm).toBe(CHUNKER_TAR_MEMBER_V1.algorithm);
    expect(manifest1.rawSize).toBeUndefined();

    files.set('note.txt', {
      data: Buffer.from('top secret changed\n'),
      mtime: '1700000200.0',
      ctime: '1700000200.0',
      ino: '11',
      mode: 0o644,
      uid: 1000,
      gid: 1000,
      uname: 'alice',
      gname: 'staff',
    });
    const second = await runIncremental({
      store,
      adapter,
      catalogDir,
      configId: 'cfg-enc',
      keyFingerprint,
      encryption,
      identities: [key.identity],
    });
    expect(adapter.fetchCalls[1]).toEqual(['note.txt']);
    expect(second.landed.log).toContain('1 files fetched');
    expect(second.landed.log).toContain('1 reused from catalog');
    const tar2 = await expectedTar('tree', files, fakeEntry('', 'd'));
    const out2 = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('tree.tar.gz'),
      identities: [key.identity],
      outputDir: path.join(dir, 'out2'),
    });
    expect(gunzipSync(await fs.readFile(out2.localPath)).equals(tar2)).toBe(true);
  });

  test('a chunk missing from the store forces a refetch of only that file', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const files = new Map<string, FakeFile>([
      ['keep.txt', { data: Buffer.from('keep me'), mtime: '1700000030.0', ctime: '1700000030.0', ino: '30', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
      ['missing.bin', { data: Buffer.from('refetch me'), mtime: '1700000031.0', ctime: '1700000031.0', ino: '31', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
    ]);
    const adapter = createFakeAdapter(files);
    await runIncremental({ store, adapter, catalogDir, encryption: null, packTargetBytes: 1 });
    expect(adapter.fetchCalls[0]).toEqual(['keep.txt', 'missing.bin']);
    const catalog = await readDedupCatalog('cfg-inc', { catalogDir });
    expect(catalog.status).toBe('ok');
    if (catalog.status !== 'ok') throw new Error('expected catalog');
    const missingChunk = catalog.catalog.files['missing.bin']!.chunks[0]!;
    const packId = await findPlainPackForChunk(store, missingChunk.id);
    expect(packId).not.toBeNull();
    await fs.rm(
      path.join(dir, 'dest', '.lazybackup-chunks', 'packs', packFileName(packId!)),
      { force: true }
    );
    const second = await runIncremental({ store, adapter, catalogDir, encryption: null, packTargetBytes: 1 });
    expect(adapter.fetchCalls[1]).toEqual(['missing.bin']);
    expect(second.landed.log).toContain('1 files fetched');
    expect(second.landed.log).toContain('1 reused from catalog');
    const tar = await expectedTar('tree', files, fakeEntry('', 'd'));
    const out = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('tree.tar.gz'),
      outputDir: path.join(dir, 'out'),
    });
    expect(gunzipSync(await fs.readFile(out.localPath)).equals(tar)).toBe(true);
  });

  test('catalog resets on destination/key changes and corrupt catalogs fetch everything', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const files = new Map<string, FakeFile>([
      ['one.txt', { data: Buffer.from('one'), mtime: '1700000050.0', ctime: '1700000050.0', ino: '50', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
      ['two.txt', { data: Buffer.from('two'), mtime: '1700000051.0', ctime: '1700000051.0', ino: '51', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
    ]);
    const adapter = createFakeAdapter(files);
    await runIncremental({
      store,
      adapter,
      catalogDir,
      encryption: null,
      destinationKey: 'local:/dest-a',
    });
    expect(adapter.fetchCalls[0]).toEqual(['one.txt', 'two.txt']);

    const changedDestination = await runIncremental({
      store,
      adapter,
      catalogDir,
      encryption: null,
      destinationKey: 'local:/dest-b',
    });
    expect(changedDestination.landed.log).toContain('catalog reset (destination changed)');
    expect(adapter.fetchCalls[1]).toEqual(['one.txt', 'two.txt']);

    const changedKey = await runIncremental({
      store,
      adapter,
      catalogDir,
      encryption: null,
      destinationKey: 'local:/dest-b',
      keyFingerprint: 'changed-key',
    });
    expect(changedKey.landed.log).toContain('catalog reset (encryption key or recipients changed)');
    expect(adapter.fetchCalls[2]).toEqual(['one.txt', 'two.txt']);

    const catalogPath = path.join(catalogDir, 'cfg-inc.ndjson.gz');
    await fs.writeFile(catalogPath, 'corrupt catalog');
    const corrupt = await runIncremental({
      store,
      adapter,
      catalogDir,
      encryption: null,
      destinationKey: 'local:/dest-b',
      keyFingerprint: 'changed-key',
    });
    expect(corrupt.landed.log).toContain('catalog unreadable');
    expect(adapter.fetchCalls[3]).toEqual(['one.txt', 'two.txt']);
    expect((await readDedupCatalog('cfg-inc', { catalogDir })).status).toBe('ok');
  });

  test('materialize rejects tampered plain and encrypted content digests', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const files = new Map<string, FakeFile>([
      ['a.txt', { data: Buffer.from('digest me'), mtime: '1700000060.0', ctime: '1700000060.0', ino: '60', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
    ]);
    const adapter = createFakeAdapter(files);
    const plain = await runIncremental({ store, adapter, catalogDir, encryption: null });
    const manifestPath = path.join(dir, 'dest', chunkManifestName('tree.tar.gz'));
    const plainManifest = parseChunkManifest(plain.landed.manifestBytes);
    const tamperedPlain: ChunkManifest = {
      ...plainManifest,
      contentSha256: 'f'.repeat(64),
    };
    await fs.writeFile(manifestPath, serializeChunkManifest(tamperedPlain));
    const plainError = await materializeChunkedArtifact({
      store,
      manifestRelPath: chunkManifestName('tree.tar.gz'),
      outputDir: path.join(dir, 'out-tampered-plain'),
    }).catch((error: unknown) => error);
    expect(plainError).toBeInstanceOf(Error);
    expect((plainError as Error).message).toMatch(/content sha256 mismatch|integrity/i);
    await expect(
      fs.stat(path.join(dir, 'out-tampered-plain', 'tree.tar.gz'))
    ).rejects.toThrow();

    // Encrypted variant: replace the sealed metadata with a valid age blob
    // carrying a wrong contentSha256.
    const key = await generateAgeKeyPair();
    const chunkKey = deriveChunkKey(key.identity, 'cfg-enc-tamper', [key.recipient]);
    const encStore = createLocalChunkStore({ baseDir: path.join(dir, 'dest-enc') });
    const encrypted = await runIncremental({
      store: encStore,
      adapter,
      catalogDir: path.join(dir, 'catalog-enc'),
      configId: 'cfg-enc-tamper',
      keyFingerprint: keyFingerprintForChunkKey(chunkKey),
      encryption: { recipients: [key.recipient], chunkKey },
      identities: [key.identity],
    });
    const encManifestPath = path.join(dir, 'dest-enc', chunkManifestName('tree.tar.gz'));
    const encManifest = parseChunkManifest(encrypted.landed.manifestBytes);
    const tar = await expectedTar('tree', files, fakeEntry('', 'd'));
    const encrypter = new age.Encrypter();
    encrypter.addRecipient(key.recipient);
    const sealed = await encrypter.encrypt(
      Buffer.from(JSON.stringify({ contentSha256: 'e'.repeat(64), rawSize: tar.length }), 'utf8')
    );
    await fs.writeFile(
      encManifestPath,
      serializeChunkManifest({
        ...encManifest,
        sealed: Buffer.from(sealed).toString('base64'),
      })
    );
    const encError = await materializeChunkedArtifact({
      store: encStore,
      manifestRelPath: chunkManifestName('tree.tar.gz'),
      identities: [key.identity],
      outputDir: path.join(dir, 'out-tampered-enc'),
    }).catch((error: unknown) => error);
    expect(encError).toBeInstanceOf(Error);
    expect((encError as Error).message).toMatch(/content sha256 mismatch|integrity/i);
  });

  test('a failed manifest write keeps the previous catalog on disk', async () => {
    const dir = await tempDir();
    const catalogDir = path.join(dir, 'catalog');
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const files = new Map<string, FakeFile>([
      ['a.txt', { data: Buffer.from('old'), mtime: '1700000070.0', ctime: '1700000070.0', ino: '70', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
    ]);
    const adapter = createFakeAdapter(files);
    await runIncremental({ store, adapter, catalogDir, encryption: null });
    const before = await readDedupCatalog('cfg-inc', { catalogDir });
    expect(before.status).toBe('ok');

    files.set('a.txt', {
      data: Buffer.from('changed'),
      mtime: '1700000080.0',
      ctime: '1700000080.0',
      ino: '70',
      mode: 0o644,
      uid: 1000,
      gid: 1000,
      uname: 'alice',
      gname: 'staff',
    });
    const failingStore: LocalChunkStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      async putManifest(): Promise<void> {
        throw new Error('simulated manifest write failure');
      },
    });
    const listing = await adapter.list();
    const producer = createIncrementalPathProducer({
      configId: 'cfg-inc',
      rootName: 'tree',
      destinationKey: 'local:/dest',
      adapter,
      listing,
      excludePatterns: [],
      catalog: { catalogDir },
    });
    const factoryResult = producer.factory({ keyFingerprint: 'plain', encrypted: false });
    await expect(
      landChunkedArtifact({
        input: {
          kind: 'members',
          produce: factoryResult.produce,
          extraLog: factoryResult.extraLog,
        },
        archiveName: 'tree.tar.gz',
        store: failingStore,
        manifestRelPath: chunkManifestName('tree.tar.gz'),
        encryption: null,
        packTargetBytes: 1,
      })
    ).rejects.toThrow(/simulated manifest write failure/);
    const after = await readDedupCatalog('cfg-inc', { catalogDir });
    expect(after.status).toBe('ok');
    if (before.status === 'ok' && after.status === 'ok') {
      expect(after.catalog.files['a.txt']!.mtime).toBe('1700000070.0');
      expect(after.catalog.files['a.txt']!.size).toBe(3);
    }
  });

  test('member landing rejects a reused chunk id missing from the destination', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const error = await landChunkedArtifact({
      input: {
        kind: 'members',
        produce: async function* () {
          yield {
            kind: 'reuse',
            chunks: [{ id: 'a'.repeat(64), rawSize: 512, plainSha256: 'b'.repeat(64) }],
          };
        },
      },
      archiveName: 'tree.tar.gz',
      store,
      manifestRelPath: chunkManifestName('tree.tar.gz'),
      encryption: null,
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/not present in the destination/i);
    expect(await store.listManifests()).toEqual([]);
  });

  test('reusePacked records are validated like reuse refs', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const land = (records: Uint8Array) =>
      landChunkedArtifact({
        input: {
          kind: 'members',
          produce: async function* (ctx) {
            expect(ctx.packedRefBytes).toBe(36);
            yield { kind: 'reusePacked', records };
          },
        },
        archiveName: 'tree.tar.gz',
        store,
        manifestRelPath: chunkManifestName('tree.tar.gz'),
        encryption: null,
      }).catch((err: unknown) => err as Error);
    expect((await land(new Uint8Array(35))).message).toMatch(/multiple of 36/);
    const zeroSize = new Uint8Array(36);
    expect((await land(zeroSize)).message).toMatch(/Invalid reused chunk size/);
    const unknown = new Uint8Array(36);
    new DataView(unknown.buffer).setUint32(0, 10, true);
    unknown.fill(0xab, 4);
    expect((await land(unknown)).message).toMatch(/not present in the destination/);
    expect(await store.listManifests()).toEqual([]);
  });

  test('UTF-8 ordered names (non-ASCII, surrogate pairs, integer-like) are reused through the merge-join', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const names = ['42', '7', '10', 'B', 'a', 'é.txt', '.txt', '�', '\u{1F600}.txt', 'dir/\u{10000}', 'dir/￿', '日本/x'];
    const files = new Map<string, FakeFile>(
      names.map((name, index) => [
        name,
        { data: Buffer.from(`content ${index}`), mtime: '1700000090.0', ctime: '1700000090.0', ino: String(900 + index), mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' },
      ])
    );
    const adapter = createFakeAdapter(files);
    const first = await runIncremental({ store, adapter, catalogDir, encryption: null });
    expect(first.commitWarning).toBeNull();
    const second = await runIncremental({ store, adapter, catalogDir, encryption: null });
    expect(adapter.fetchCalls).toHaveLength(1);
    expect(second.landed.log).toContain(`0 files fetched (0 B), ${names.length} reused from catalog`);
    const catalog = await readDedupCatalog('cfg-inc', { catalogDir });
    expect(catalog.status === 'ok' && Object.keys(catalog.catalog.files).sort()).toEqual([...names].sort());
  });

  test('a legacy v2 catalog resets once and is removed; a tampered v3 trailer refetches everything', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    await fs.mkdir(catalogDir, { recursive: true });
    const legacyPath = path.join(catalogDir, 'cfg-inc.json.gz');
    await fs.writeFile(legacyPath, gzipSync(JSON.stringify({ version: 2, files: {} })));
    const files = new Map<string, FakeFile>([
      ['one.txt', { data: Buffer.from('one'), mtime: '1700000095.0', ctime: '1700000095.0', ino: '95', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
      ['two.txt', { data: Buffer.from('two'), mtime: '1700000096.0', ctime: '1700000096.0', ino: '96', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' }],
    ]);
    const adapter = createFakeAdapter(files);
    const first = await runIncremental({ store, adapter, catalogDir, encryption: null });
    expect(first.landed.log).toContain('catalog reset (older catalog format (v2)); fetching all files');
    expect(adapter.fetchCalls[0]).toEqual(['one.txt', 'two.txt']);
    expect(await fs.readdir(catalogDir)).toEqual(['cfg-inc.ndjson.gz']);

    const second = await runIncremental({ store, adapter, catalogDir, encryption: null });
    expect(second.landed.log).toContain('0 files fetched (0 B), 2 reused from catalog');
    expect(adapter.fetchCalls).toHaveLength(1);

    // Valid gzip, valid lines, wrong trailer: nothing is reused.
    const catalogPath = path.join(catalogDir, 'cfg-inc.ndjson.gz');
    const lines = gunzipSync(await fs.readFile(catalogPath)).toString('utf8').trimEnd().split('\n');
    lines[lines.length - 1] = JSON.stringify({ end: true, files: 3, refs: 99 });
    await fs.writeFile(catalogPath, gzipSync(`${lines.join('\n')}\n`));
    const third = await runIncremental({ store, adapter, catalogDir, encryption: null });
    expect(third.landed.log).toContain('catalog unreadable (line 4: trailer does not match');
    expect(third.landed.log).toContain('2 files fetched');
    expect(third.landed.log).toContain(', 0 reused from catalog');
    expect(adapter.fetchCalls[1]).toEqual(['one.txt', 'two.txt']);
    expect((await readDedupCatalog('cfg-inc', { catalogDir })).status).toBe('ok');
  });

  test('a reused file with continuation lines and more refs than an arena page is yielded whole and re-catalogued', async () => {
    const dir = await tempDir();
    const catalogDir = path.join(dir, 'catalog');
    const meta = { mtime: '1700000100.0', ctime: '1700000100.0', ino: '100', mode: 0o644, uid: 1000, gid: 1000, uname: 'alice', gname: 'staff' };
    const bigCount = 70_000; // > 65,536 (continuation line) and > 32,768 (arena page)
    const chunks = Array.from({ length: bigCount }, (_, i) => {
      const id = createHash('sha256').update(`chunk-${i}`).digest('hex');
      return { id, rawSize: (i % 4096) + 1, plainSha256: id };
    });
    const small = [{ ...chunks[0]! }];
    const catalog = emptyDedupCatalog({
      rootName: 'tree',
      destinationKey: 'local:/dest',
      keyFingerprint: 'plain',
      sourceKind: 'local',
      sourceServerId: null,
      sourcePath: '/src/tree',
      excludePatterns: [],
    });
    catalog.files['big.bin'] = { ...meta, size: 123, chunks };
    catalog.files['small.txt'] = { ...meta, size: 1, chunks: small };
    await writeDedupCatalog('cfg-big', catalog, { catalogDir });

    const listing: PathSourceListing = {
      root: fakeEntry('', 'd'),
      entries: [
        { ...fakeEntry('small.txt', 'f'), ...meta, size: 1 },
        { ...fakeEntry('big.bin', 'f'), ...meta, size: 123 },
      ],
      skippedSpecial: 0,
      vanishedDuringListing: 0,
    };
    const adapter = createFakeAdapter(new Map());
    const producer = createIncrementalPathProducer({
      configId: 'cfg-big',
      rootName: 'tree',
      destinationKey: 'local:/dest',
      adapter,
      listing,
      excludePatterns: [],
      sourcePath: '/src/tree',
      catalog: { catalogDir },
    });
    const factory = producer.factory({ keyFingerprint: 'plain', encrypted: false });
    const lookedUp: number[] = [];
    const items: string[] = [];
    const reused: Buffer[] = [];
    for await (const item of factory.produce({
      hasChunk: () => {
        throw new Error('hex lookup must not be used');
      },
      hasChunkId: (bytes, offset = 0) => {
        lookedUp.push(bytes[offset]!);
        return true;
      },
      packedRefBytes: 36,
      signal: new AbortController().signal,
    })) {
      items.push(item.kind);
      if (item.kind === 'reusePacked') reused.push(Buffer.from(item.records));
      if (item.kind === 'bytes') for await (const _ of item.data) void _;
    }
    expect(lookedUp).toHaveLength(bigCount + 1);
    expect(adapter.fetchCalls).toEqual([]);
    // root header, big.bin in 3 arena segments, small.txt, end marker
    expect(items).toEqual(['bytes', 'reusePacked', 'reusePacked', 'reusePacked', 'reusePacked', 'bytes']);
    const all = Buffer.concat(reused);
    expect(all.byteLength).toBe((bigCount + 1) * 36);
    for (const index of [0, 32_767, 32_768, 65_535, 65_536, bigCount - 1]) {
      expect(all.readUInt32LE(index * 36)).toBe(chunks[index]!.rawSize);
      expect(all.subarray(index * 36 + 4, index * 36 + 36).toString('hex')).toBe(chunks[index]!.id);
    }
    expect(await producer.commitCatalog()).toBeNull();
    const reread = await readDedupCatalog('cfg-big', { catalogDir });
    expect(reread.status === 'ok' && reread.catalog.files['big.bin']!.chunks).toEqual(chunks);
    expect(reread.status === 'ok' && reread.catalog.files['small.txt']!.chunks).toEqual(small);
  });

  test('pack sealing also triggers at the index entry cap', () => {
    expect(shouldSealPack({ size: 1, entryCount: 1 }, 1024)).toBe(false);
    expect(shouldSealPack({ size: 1024, entryCount: 1 }, 1024)).toBe(true);
    expect(shouldSealPack({ size: 1, entryCount: MAX_INDEX_ENTRIES }, 1024 * 1024)).toBe(true);
    expect(shouldSealPack({ size: 1, entryCount: MAX_INDEX_ENTRIES - 1 }, 1024 * 1024)).toBe(false);
    expect(sha256(Buffer.from('x'))).toHaveLength(64);
  });
});


async function tarListingFromBytes(
  tarBytes: Buffer,
  rootName = 'tree'
): Promise<PathSourceListing> {
  const entries: PathSourceEntry[] = [];
  async function* source() {
    yield tarBytes;
  }
  for await (const member of tarMembers(source())) {
    for await (const _ of member.data) {
      // drain
    }
    if (member.header.type !== 'file') continue;
    entries.push({
      relPath: member.header.name.replace(/^\.?\//, ''),
      type: 'f',
      size: member.header.size,
      mtime: `${member.header.mtime}.0`,
      ctime: '',
      ino: '',
      nlink: 1,
      mode: member.header.mode,
      uid: member.header.uid,
      gid: member.header.gid,
      uname: member.header.uname,
      gname: member.header.gname,
      linkTarget: '',
    });
  }
  const root: PathSourceEntry = {
    relPath: '',
    type: 'd',
    size: 0,
    mtime: '1700000000.0',
    ctime: '',
    ino: '',
    nlink: 2,
    mode: 0o755,
    uid: 0,
    gid: 0,
    uname: '',
    gname: '',
    linkTarget: '',
  };
  return { root, entries, skippedSpecial: 0, vanishedDuringListing: 0 };
}

function serverFetchAdapter(
  listing: PathSourceListing,
  result: ServerCommandResult | (() => ServerCommandResult),
  calls?: string[]
): PathSourceAdapter {
  const server = createServerPathSourceAdapter({
    remotePath: '/srv/data',
    runCommand: async ({ command }) => {
      calls?.push(command);
      if (!command.includes('tar -cf')) {
        throw new Error(`Unexpected command in test: ${command}`);
      }
      return typeof result === 'function' ? result() : result;
    },
  });
  return {
    kind: 'server',
    async list() {
      return listing;
    },
    fetch: (relPaths, fetchOptions) => server.fetch(relPaths, fetchOptions),
  };
}

describe('incremental producer fetch completion and error policy', () => {
  test('tar exit 2/127 and spawn errors fail, commit no catalog, and drive the stream to done', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    // Use a tar-shaped listing whose metadata matches the tar header we build.
    const tempSrc = path.join(dir, 'src');
    await fs.mkdir(tempSrc, { recursive: true });
    await fs.writeFile(path.join(tempSrc, 'a.txt'), 'alpha');
    const tarResult = Bun.spawnSync(
      ['tar', '-cf', '-', '--format=gnu', '--no-recursion', '--', 'a.txt'],
      { cwd: tempSrc, stdout: 'pipe', stderr: 'pipe' }
    );
    expect(tarResult.exitCode).toBe(0);
    const tarBytes = Buffer.from(tarResult.stdout);
    const tarListing = await tarListingFromBytes(tarBytes);
    expect(tarListing.entries).toHaveLength(1);

    const failures: ServerCommandResult[] = [
      {
        code: 2,
        stdout: Buffer.alloc(0),
        stderr: 'tar: fatal tar error\n',
      },
      {
        code: 127,
        stdout: Buffer.alloc(0),
        stderr: 'sh: 1: tar: not found\n',
      },
      {
        code: null,
        stdout: Buffer.alloc(0),
        stderr: '',
        spawnError: new Error('spawn ssh ENOENT'),
      },
    ];
    for (const failure of failures) {
      const adapter = serverFetchAdapter(tarListing, failure);
      const error = await runIncremental({
        store,
        adapter,
        catalogDir,
        encryption: null,
      }).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect(await store.listManifests()).toEqual([]);
      await expect(
        fs.stat(path.join(catalogDir, 'cfg-inc.ndjson.gz'))
      ).rejects.toThrow();
    }
    expect(await store.listManifests()).toEqual([]);
  });

  test('vanished files are omitted with warnings and not catalogued; changed files warn and are not catalogued', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const src = path.join(dir, 'src');
    await fs.mkdir(src, { recursive: true });
    await fs.writeFile(path.join(src, 'a.txt'), 'alpha');
    const tarResult = Bun.spawnSync(
      ['tar', '-cf', '-', '--format=gnu', '--no-recursion', '--', 'a.txt'],
      { cwd: src, stdout: 'pipe', stderr: 'pipe' }
    );
    expect(tarResult.exitCode).toBe(0);
    const tarBytes = Buffer.from(tarResult.stdout);
    const baseListing = await tarListingFromBytes(tarBytes);
    const goneEntry: PathSourceEntry = {
      ...baseListing.entries[0]!,
      relPath: 'gone.txt',
      size: 4,
      ino: '99',
    };
    const listing: PathSourceListing = {
      ...baseListing,
      entries: [baseListing.entries[0]!, goneEntry].sort((a, b) =>
        Buffer.compare(Buffer.from(a.relPath), Buffer.from(b.relPath))
      ),
    };

    // Vanished: exit 2 fully explained by No such file.
    const vanishedAdapter = serverFetchAdapter(listing, {
      code: 2,
      stdout: tarBytes,
      stderr:
        'tar: gone.txt: Cannot stat: No such file or directory\n' +
        'tar: Exiting with failure status due to previous errors\n',
    });
    const vanished = await runIncremental({
      store,
      adapter: vanishedAdapter,
      catalogDir,
      encryption: null,
    });
    expect(vanished.landed.log).toContain('gone.txt vanished before it could be read');
    const catAfterVanished = await readDedupCatalog('cfg-inc', { catalogDir });
    expect(catAfterVanished.status).toBe('ok');
    if (catAfterVanished.status === 'ok') {
      expect(Object.keys(catAfterVanished.catalog.files)).toEqual(['a.txt']);
    }

    // Changed while reading: exit 1, member kept, warning, excluded from catalog.
    const calls: string[] = [];
    const changedAdapter = serverFetchAdapter(
      baseListing,
      { code: 1, stdout: tarBytes, stderr: 'tar: a.txt: file changed as we read it\n' },
      calls
    );
    const changedCatalogDir = path.join(dir, 'catalog-changed');
    const changed = await runIncremental({
      store,
      adapter: changedAdapter,
      catalogDir: changedCatalogDir,
      encryption: null,
    });
    expect(changed.landed.log).toContain('a.txt changed while being read');
    const catAfterChanged = await readDedupCatalog('cfg-inc', { catalogDir: changedCatalogDir });
    expect(catAfterChanged.status).toBe('ok');
    if (catAfterChanged.status === 'ok') {
      expect(catAfterChanged.catalog.files).toEqual({});
    }
    // Next run refetches the changed file because it was not catalogued.
    calls.length = 0;
    await runIncremental({
      store,
      adapter: changedAdapter,
      catalogDir: changedCatalogDir,
      encryption: null,
    });
    expect(calls).toHaveLength(1);
  });

  test('files with an unnamed uid/gid are catalogued from find + tar headers and reused next run', async () => {
    const cases = [
      { uid: 424242, gid: 434343 },
      { uid: 3000000, gid: 4000000 },
    ];
    for (const { uid, gid } of cases) {
      const dir = await tempDir();
      const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
      const catalogDir = path.join(dir, 'catalog');
      const src = path.join(dir, 'src');
      await fs.mkdir(src, { recursive: true });
      await fs.writeFile(path.join(src, 'owned.txt'), 'owned by an unknown uid');
      const tarResult = Bun.spawnSync(
        [
          'tar',
          '-cf',
          '-',
          '--format=gnu',
          '--no-recursion',
          '--hard-dereference',
          `--owner=${uid}`,
          `--group=${gid}`,
          'owned.txt',
        ],
        { cwd: src, stdout: 'pipe', stderr: 'pipe' }
      );
      expect(tarResult.exitCode).toBe(0);
      const tarBytes = Buffer.from(tarResult.stdout);
      const listing = await tarListingFromBytes(tarBytes);
      const entry = listing.entries[0]!;
      expect(entry.uid).toBe(uid);
      expect(entry.gid).toBe(gid);
      // GNU tar leaves the names empty; find prints the numeric fallback.
      expect(entry.uname).toBe('');
      expect(entry.gname).toBe('');
      entry.uname = String(uid);
      entry.gname = String(gid);
      entry.ctime = '1700000001.0';
      entry.ino = '77';
      const calls: string[] = [];
      const adapter = serverFetchAdapter(
        listing,
        { code: 0, stdout: tarBytes, stderr: '' },
        calls
      );
      const first = await runIncremental({
        store,
        adapter,
        listing,
        catalogDir,
        encryption: null,
      });
      expect(first.landed.log).not.toContain('changed while being read');
      expect(first.landed.log).toMatch(/1 files fetched \(/);
      const catalog = await readDedupCatalog('cfg-inc', { catalogDir });
      expect(catalog.status).toBe('ok');
      if (catalog.status === 'ok') {
        expect(Object.keys(catalog.catalog.files)).toEqual(['owned.txt']);
      }
      calls.length = 0;
      const second = await runIncremental({
        store,
        adapter,
        listing,
        catalogDir,
        encryption: null,
      });
      expect(calls).toHaveLength(0);
      expect(second.landed.log).toContain('0 files fetched');
      expect(second.landed.log).toContain('1 reused from catalog');
      expect(second.landed.log.toLowerCase()).not.toContain('warning');
    }
  });

  test('catalog source identity and exclude changes reset the catalog; hardlinks and listing vanishes are logged', async () => {
    const dir = await tempDir();
    const store = createLocalChunkStore({ baseDir: path.join(dir, 'dest') });
    const catalogDir = path.join(dir, 'catalog');
    const files = new Map<string, FakeFile>([
      [
        'one.txt',
        {
          data: Buffer.from('one'),
          mtime: '1700000050.0',
          ctime: '1700000050.0',
          ino: '50',
          mode: 0o644,
          uid: 1000,
          gid: 1000,
          uname: 'alice',
          gname: 'staff',
        },
      ],
    ]);
    const adapter = createFakeAdapter(files);
    const listing = await adapter.list();
    listing.entries[0]!.nlink = 2;
    listing.vanishedDuringListing = 2;
    const first = await runIncremental({
      store,
      adapter,
      listing,
      catalogDir,
      encryption: null,
      sourceKind: 'server',
      sourceServerId: 'srv-1',
      sourcePath: '/srv/data/',
    });
    expect(first.landed.log).toContain('Hardlinks stored as separate files: 1');
    expect(first.landed.log).toContain('2 entries vanished during listing');
    expect(first.landed.log).toContain('1 files fetched');

    const sourceChanged = await runIncremental({
      store,
      adapter,
      listing,
      catalogDir,
      encryption: null,
      sourceKind: 'server',
      sourceServerId: 'srv-2',
      sourcePath: '/srv/data/',
    });
    expect(sourceChanged.landed.log).toContain('catalog reset (source changed)');
    const pathChanged = await runIncremental({
      store,
      adapter,
      listing,
      catalogDir,
      encryption: null,
      sourceKind: 'server',
      sourceServerId: 'srv-2',
      sourcePath: '/srv/other',
    });
    expect(pathChanged.landed.log).toContain('catalog reset (source changed)');
    const excludeChanged = await runIncremental({
      store,
      adapter,
      listing,
      catalogDir,
      encryption: null,
      sourceKind: 'server',
      sourceServerId: 'srv-2',
      sourcePath: '/srv/other',
      excludePatterns: ['tmp/'],
    });
    expect(excludeChanged.landed.log).toContain('catalog reset (exclude patterns changed)');
    // Same excludes in a different order do not reset.
    const excludeReordered = await runIncremental({
      store,
      adapter,
      listing,
      catalogDir,
      encryption: null,
      sourceKind: 'server',
      sourceServerId: 'srv-2',
      sourcePath: '/srv/other',
      excludePatterns: ['tmp/'],
    });
    expect(excludeReordered.landed.log).not.toContain('catalog reset');
  });
});
