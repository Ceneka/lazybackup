import { describe, expect, test } from 'bun:test';
import {
  deriveLocalManifestLocation,
  deriveRemoteManifestLocation,
  deriveS3ManifestLocation,
} from './location';
import {
  CHUNK_MANIFEST_SUFFIX,
  CHUNK_STORE_DIR,
  archiveNameFromManifestName,
  chunkManifestName,
  chunkStoreRelPathForManifest,
  isChunkManifestName,
  isSafeChunkStoreRelPath,
  manifestStoreResolvesToStore,
  parseChunkManifest,
  serializeChunkManifest,
  stripChunkManifestSuffix,
  type ChunkManifest,
} from './manifest';

const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);
const SHA = 'c'.repeat(64);

function plainManifest(overrides: Partial<ChunkManifest> = {}): ChunkManifest {
  return {
    format: 'lazybackup-chunks',
    version: 2,
    createdAt: '2026-12-16T03:00:00.000Z',
    archive: 'mydb.sql.gz',
    encoding: 'gzip-members',
    encryption: null,
    chunker: {
      algorithm: 'fastcdc-gear32-v1',
      min: 65536,
      avg: 131072,
      max: 524288,
    },
    store: '../.lazybackup-chunks',
    chunks: [ID_A, ID_B, ID_A],
    packs: [ID_A, ID_B],
    rawSize: 1234,
    contentSha256: SHA,
    ...overrides,
  } as ChunkManifest;
}

describe('manifest names and layout helpers', () => {
  test('manifest name helpers', () => {
    expect(chunkManifestName('mydb.sql.gz')).toBe('mydb.sql.gz.chunks.json');
    expect(CHUNK_MANIFEST_SUFFIX).toBe('.chunks.json');
    expect(isChunkManifestName('mydb.sql.gz.chunks.json')).toBe(true);
    expect(isChunkManifestName('mydb.sql.gz')).toBe(false);
    expect(isChunkManifestName('.chunks.json')).toBe(false);
    expect(isChunkManifestName('a/b.chunks.json')).toBe(false);
    expect(archiveNameFromManifestName('mydb.sql.gz.chunks.json')).toBe('mydb.sql.gz');
    expect(() => archiveNameFromManifestName('nope')).toThrow();
    expect(() => chunkManifestName('../evil')).toThrow();
    expect(stripChunkManifestSuffix('mydb.sql.gz.chunks.json')).toBe('mydb.sql.gz');
    expect(stripChunkManifestSuffix('web.tar.gz.chunks.json')).toBe('web.tar.gz');
    expect(stripChunkManifestSuffix('mydb.sql.gz')).toBe('mydb.sql.gz');
    expect(stripChunkManifestSuffix('mydb.sql.gz.age')).toBe('mydb.sql.gz.age');
  });

  test('store path field and manifest location resolution', () => {
    expect(isSafeChunkStoreRelPath('.lazybackup-chunks')).toBe(true);
    expect(isSafeChunkStoreRelPath('../.lazybackup-chunks')).toBe(true);
    expect(isSafeChunkStoreRelPath('../../.lazybackup-chunks')).toBe(false);
    expect(isSafeChunkStoreRelPath('../other')).toBe(false);
    expect(isSafeChunkStoreRelPath('/.lazybackup-chunks')).toBe(false);
    expect(isSafeChunkStoreRelPath('./.lazybackup-chunks')).toBe(false);
    expect(isSafeChunkStoreRelPath('foo/../.lazybackup-chunks')).toBe(false);

    expect(chunkStoreRelPathForManifest('mydb.sql.gz.chunks.json')).toBe(CHUNK_STORE_DIR);
    expect(chunkStoreRelPathForManifest('2026-12-16_03-00-00/mydb.sql.gz.chunks.json')).toBe(
      '../.lazybackup-chunks'
    );
    expect(() =>
      chunkStoreRelPathForManifest('outer/2026-12-16_03-00-00/mydb.sql.gz.chunks.json')
    ).toThrow(/Unsupported chunk manifest location/);

    expect(manifestStoreResolvesToStore('mydb.sql.gz.chunks.json', '.lazybackup-chunks')).toBe(
      true
    );
    expect(
      manifestStoreResolvesToStore('2026-12-16_03-00-00/mydb.sql.gz.chunks.json', '../.lazybackup-chunks')
    ).toBe(true);
    expect(
      manifestStoreResolvesToStore('2026-12-16_03-00-00/mydb.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toBe(false);
    expect(manifestStoreResolvesToStore('mydb.sql.gz.chunks.json', '../.lazybackup-chunks')).toBe(
      false
    );
    expect(
      manifestStoreResolvesToStore(
        'outer/2026-12-16_03-00-00/mydb.sql.gz.chunks.json',
        '../.lazybackup-chunks'
      )
    ).toBe(false);
    expect(manifestStoreResolvesToStore('mydb.sql.gz.chunks.json', '../../.lazybackup-chunks')).toBe(
      false
    );
  });
});

describe('A3 string-based store location derivation', () => {
  test('derives S3/remote/local bases by dropping the manifest depth only', () => {
    expect(
      deriveS3ManifestLocation('tenant/a/db.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toEqual({ base: 'tenant/a', manifestRelPath: 'db.sql.gz.chunks.json' });
    expect(
      deriveS3ManifestLocation(
        'tenant/a/2026-12-16_03-00-00/db.sql.gz.chunks.json',
        '../.lazybackup-chunks'
      )
    ).toEqual({
      base: 'tenant/a',
      manifestRelPath: '2026-12-16_03-00-00/db.sql.gz.chunks.json',
    });
    expect(
      deriveS3ManifestLocation('db.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toEqual({ base: '', manifestRelPath: 'db.sql.gz.chunks.json' });
    expect(
      deriveS3ManifestLocation('a/../db.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toBeNull();
    expect(
      deriveS3ManifestLocation('db.sql.gz.chunks.json', '../.lazybackup-chunks')
    ).toBeNull();

    expect(
      deriveRemoteManifestLocation('/backups/web/db.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toEqual({ base: '/backups/web', manifestRelPath: 'db.sql.gz.chunks.json' });
    expect(
      deriveRemoteManifestLocation(
        '/backups/web/2026-12-16_03-00-00/db.sql.gz.chunks.json',
        '../.lazybackup-chunks'
      )
    ).toEqual({
      base: '/backups/web',
      manifestRelPath: '2026-12-16_03-00-00/db.sql.gz.chunks.json',
    });
    expect(
      deriveRemoteManifestLocation('~/backups/web/db.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toEqual({ base: '~/backups/web', manifestRelPath: 'db.sql.gz.chunks.json' });
    expect(
      deriveRemoteManifestLocation('/db.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toEqual({ base: '/', manifestRelPath: 'db.sql.gz.chunks.json' });
    expect(
      deriveRemoteManifestLocation('/backups//web/db.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toBeNull();
    expect(
      deriveRemoteManifestLocation('/backups/../db.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toBeNull();
    expect(
      deriveRemoteManifestLocation('db.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toBeNull();
    expect(
      deriveRemoteManifestLocation('~/db.sql.gz.chunks.json', '../.lazybackup-chunks')
    ).toBeNull();

    expect(
      deriveLocalManifestLocation('/backups/web/db.sql.gz.chunks.json', '.lazybackup-chunks')
    ).toEqual({ base: '/backups/web', manifestRelPath: 'db.sql.gz.chunks.json' });
    expect(
      deriveLocalManifestLocation(
        '/backups/web/2026-12-16_03-00-00/db.sql.gz.chunks.json',
        '../.lazybackup-chunks'
      )
    ).toEqual({
      base: '/backups/web',
      manifestRelPath: '2026-12-16_03-00-00/db.sql.gz.chunks.json',
    });
    expect(
      deriveLocalManifestLocation('/db.sql.gz.chunks.json', '../.lazybackup-chunks')
    ).toBeNull();
  });
});

describe('manifest parse/serialize', () => {
  test('roundtrips a plain manifest', () => {
    const manifest = plainManifest();
    const bytes = serializeChunkManifest(manifest);
    expect(parseChunkManifest(bytes)).toEqual(manifest);
  });

  test('roundtrips an encrypted manifest', () => {
    const manifest = plainManifest({
      encryption: 'age',
      rawSize: undefined,
      contentSha256: undefined,
      sealed: Buffer.from('sealed-bytes').toString('base64'),
    });
    const bytes = serializeChunkManifest(manifest);
    const parsed = parseChunkManifest(bytes);
    expect(parsed.encryption).toBe('age');
    expect(parsed.sealed).toBe(manifest.sealed);
  });

  test('rejects unknown version, format, keys, ids, unsafe store and paths', () => {
    const raw = JSON.parse(serializeChunkManifest(plainManifest()).toString('utf8'));
    const rejects = (mutate: (value: any) => void) => {
      const copy = structuredClone(raw);
      mutate(copy);
      expect(() => parseChunkManifest(JSON.stringify(copy))).toThrow();
    };

    rejects((v) => {
      v.version = 1;
    });
    rejects((v) => {
      v.version = 3;
    });
    rejects((v) => {
      v.format = 'other';
    });
    rejects((v) => {
      v.extra = true;
    });
    rejects((v) => {
      v.chunks = ['A'.repeat(64)];
    });
    rejects((v) => {
      v.chunks = ['a'.repeat(63)];
    });
    rejects((v) => {
      v.chunks = ['g'.repeat(64)];
    });
    rejects((v) => {
      v.store = '../elsewhere';
    });
    rejects((v) => {
      v.store = './.lazybackup-chunks';
    });
    rejects((v) => {
      v.store = '../../.lazybackup-chunks';
    });
    rejects((v) => {
      v.archive = '../escape.gz';
    });
    rejects((v) => {
      v.encoding = 'raw';
    });
    rejects((v) => {
      delete v.contentSha256;
    });
    rejects((v) => {
      v.sealed = Buffer.from('x').toString('base64');
    });
    rejects((v) => {
      v.chunker = { ...v.chunker, avg: 262144 };
    });
    rejects((v) => {
      delete v.packs;
    });
    rejects((v) => {
      v.packs = [];
    });
    rejects((v) => {
      v.packs = [ID_B, ID_A];
    });
    rejects((v) => {
      v.packs = [ID_A, ID_A];
    });
    rejects((v) => {
      v.packs = ['a'.repeat(63)];
    });
    rejects((v) => {
      v.packs = [ID_A, ID_B, SHA, 'd'.repeat(64)];
    });
    rejects((v) => {
      v.chunks = [ID_A];
      v.packs = [ID_A, ID_B];
    });
    rejects((v) => {
      v.createdAt = 'not-a-date';
    });
  });

  test('encrypted manifest requires sealed and forbids plaintext metadata', () => {
    const encrypted = plainManifest({
      encryption: 'age',
      rawSize: undefined,
      contentSha256: undefined,
      sealed: Buffer.from('sealed').toString('base64'),
    });
    const raw = JSON.parse(serializeChunkManifest(encrypted).toString('utf8'));

    const noSealed = structuredClone(raw);
    delete noSealed.sealed;
    expect(() => parseChunkManifest(JSON.stringify(noSealed))).toThrow();

    const withRawSize = structuredClone(raw);
    withRawSize.rawSize = 10;
    expect(() => parseChunkManifest(JSON.stringify(withRawSize))).toThrow();

    const withHash = structuredClone(raw);
    withHash.contentSha256 = SHA;
    expect(() => parseChunkManifest(JSON.stringify(withHash))).toThrow();

    const badBase64 = structuredClone(raw);
    badBase64.sealed = 'not base64!';
    expect(() => parseChunkManifest(JSON.stringify(badBase64))).toThrow();
  });

  test('accepts tar-member-fastcdc-v1 with exact params and rejects wrong ones', () => {
    const memberManifest = plainManifest({
      chunker: {
        algorithm: 'tar-member-fastcdc-v1',
        min: 65536,
        avg: 131072,
        max: 524288,
      },
    });
    const bytes = serializeChunkManifest(memberManifest);
    expect(parseChunkManifest(bytes)).toEqual(memberManifest);
    const raw = JSON.parse(bytes.toString('utf8'));
    const reject = (mutate: (value: any) => void) => {
      const copy = structuredClone(raw);
      mutate(copy);
      expect(() => parseChunkManifest(JSON.stringify(copy))).toThrow();
    };
    reject((v) => {
      v.chunker.min = 32768;
    });
    reject((v) => {
      v.chunker.avg = 262144;
    });
    reject((v) => {
      v.chunker.max = 1048576;
    });
    reject((v) => {
      v.chunker.algorithm = 'tar-member-fastcdc-v2';
    });
    reject((v) => {
      v.chunker.extra = true;
    });
  });

  test('rejects malformed JSON', () => {
    expect(() => parseChunkManifest('{not json')).toThrow(/Invalid chunk manifest/);
  });
});
