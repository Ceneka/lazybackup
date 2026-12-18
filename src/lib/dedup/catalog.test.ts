import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  DEDUP_CATALOG_ALGORITHM,
  DEDUP_CATALOG_VERSION,
  dedupCatalogMismatch,
  emptyDedupCatalog,
  keyFingerprintForChunkKey,
  readDedupCatalog,
  removeDedupCatalog,
  resolveDedupCatalogPath,
  writeDedupCatalog,
  type DedupCatalog,
} from './catalog';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-catalog-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const ID_A = 'a'.repeat(64);

function sampleCatalog(overrides: Partial<DedupCatalog> = {}): DedupCatalog {
  return {
    version: DEDUP_CATALOG_VERSION,
    algorithm: DEDUP_CATALOG_ALGORITHM,
    sourceKind: 'local',
    sourceServerId: null,
    sourcePath: '/srv/data',
    excludePatterns: ['*.log', 'cache'],
    rootName: 'tree',
    destinationKey: 'local:/backups/tree',
    keyFingerprint: 'plain',
    files: {
      'dir/file.txt': {
        size: 5,
        mtime: '1700000000.123456789',
        ctime: '1700000000.123456789',
        ino: '42',
        mode: 0o644,
        uid: 1000,
        gid: 1000,
        uname: '',
        gname: '',
        chunks: [{ id: ID_A, rawSize: 512, plainSha256: 'b'.repeat(64) }],
      },
    },
    ...overrides,
  };
}

describe('dedup catalog', () => {
  test('writes atomically with 0600 and reads back', async () => {
    const catalogDir = await tempDir();
    const catalog = sampleCatalog();
    expect(await writeDedupCatalog('cfg-1', catalog, { catalogDir })).toBe(true);
    const catalogPath = resolveDedupCatalogPath('cfg-1', { catalogDir })!;
    const stat = await fs.stat(catalogPath);
    expect(stat.mode & 0o777).toBe(0o600);
    const entries = await fs.readdir(catalogDir);
    expect(entries).toEqual(['cfg-1.json.gz']);
    const read = await readDedupCatalog('cfg-1', { catalogDir });
    expect(read.status).toBe('ok');
    expect(read.status === 'ok' && read.catalog).toEqual(catalog);
  });

  test('missing, disabled and corrupt files are reported without throwing', async () => {
    const catalogDir = await tempDir();
    expect((await readDedupCatalog('missing', { catalogDir })).status).toBe('missing');
    expect((await readDedupCatalog('disabled', { catalogDir: null })).status).toBe('disabled');

    const catalogPath = resolveDedupCatalogPath('broken', { catalogDir })!;
    await fs.writeFile(catalogPath, 'not gzip');
    const corrupt = await readDedupCatalog('broken', { catalogDir });
    expect(corrupt.status).toBe('corrupt');
    if (corrupt.status === 'corrupt') expect(corrupt.reason).toMatch(/gzip|incorrect/i);

    await fs.writeFile(catalogPath, Buffer.from(JSON.stringify({ nope: true })));
    const badSchema = await readDedupCatalog('broken', { catalogDir });
    expect(badSchema.status).toBe('corrupt');
  });

  test('mismatch reports destination/key/root/algorithm/source/exclude changes', () => {
    const catalog = sampleCatalog();
    const expected = {
      rootName: 'tree',
      destinationKey: 'local:/backups/tree',
      keyFingerprint: 'plain',
      sourceKind: 'local',
      sourceServerId: null,
      sourcePath: '/srv/data',
      excludePatterns: ['*.log', 'cache'],
    };
    expect(dedupCatalogMismatch(catalog, expected)).toBeNull();
    // Exclude order is normalized (sorted) and does not reset the catalog.
    expect(
      dedupCatalogMismatch(catalog, { ...expected, excludePatterns: ['cache', '*.log'] })
    ).toBeNull();
    expect(
      dedupCatalogMismatch(catalog, { ...expected, destinationKey: 'local:/backups/other' })
    ).toBe('destination');
    expect(dedupCatalogMismatch(catalog, { ...expected, keyFingerprint: 'abc' })).toBe('key');
    expect(dedupCatalogMismatch(catalog, { ...expected, rootName: 'renamed' })).toBe('root');
    expect(
      dedupCatalogMismatch(catalog, { ...expected, sourceKind: 'server' })
    ).toBe('source');
    expect(
      dedupCatalogMismatch(catalog, { ...expected, sourceServerId: 'srv-1' })
    ).toBe('source');
    expect(
      dedupCatalogMismatch(catalog, { ...expected, sourcePath: '/srv/other' })
    ).toBe('source');
    expect(
      dedupCatalogMismatch(catalog, { ...expected, excludePatterns: ['cache'] })
    ).toBe('exclude');
    expect(
      dedupCatalogMismatch(
        { ...catalog, algorithm: 'other-algorithm' as typeof catalog.algorithm },
        expected
      )
    ).toBe('algorithm');
  });

  test('key fingerprint is sha256 of the chunk key or plain; remove deletes', async () => {
    expect(keyFingerprintForChunkKey(null)).toBe('plain');
    expect(keyFingerprintForChunkKey(Buffer.from('secret'))).toMatch(/^[0-9a-f]{64}$/);
    const catalogDir = await tempDir();
    await writeDedupCatalog('cfg-rm', emptyDedupCatalog({
      rootName: 'tree',
      destinationKey: 'k',
      keyFingerprint: 'plain',
      sourceKind: 'local',
      sourceServerId: null,
      sourcePath: '/srv/data',
      excludePatterns: [],
    }), { catalogDir });
    expect(await removeDedupCatalog('cfg-rm', { catalogDir })).toBe(true);
    expect((await readDedupCatalog('cfg-rm', { catalogDir })).status).toBe('missing');
    expect(await removeDedupCatalog('cfg-rm', { catalogDir })).toBe(true);
  });
});
