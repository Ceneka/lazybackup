import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import {
  DEDUP_CATALOG_ALGORITHM,
  DEDUP_CATALOG_FORMAT,
  DEDUP_CATALOG_REFS_PER_LINE,
  DEDUP_CATALOG_VERSION,
  MAX_DEDUP_CATALOG_LINE_BYTES,
  dedupCatalogConfigIdFromFileName,
  dedupCatalogMismatch,
  emptyDedupCatalog,
  keyFingerprintForChunkKey,
  openDedupCatalogReader,
  openDedupCatalogWriter,
  readDedupCatalog,
  removeDedupCatalog,
  resolveDedupCatalogPath,
  resolveLegacyDedupCatalogPath,
  sweepStaleDedupCatalogTemps,
  writeDedupCatalog,
  type DedupCatalog,
  type DedupCatalogFileEntry,
  type DedupCatalogHeader,
} from './catalog';
import { compareUtf8 } from './utf8-order';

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
const ID_B = 'b'.repeat(64);
const CHUNK_MAX = 512 * 1024;

const META = {
  size: 5,
  mtime: '1700000000.123456789',
  ctime: '1700000000.123456789',
  ino: '42',
  mode: 0o644,
  uid: 1000,
  gid: 1000,
  uname: '',
  gname: '',
};

function fileEntry(chunks: DedupCatalogFileEntry['chunks']): DedupCatalogFileEntry {
  return { ...META, chunks };
}

function sampleCatalog(overrides: Partial<DedupCatalog> = {}): DedupCatalog {
  return {
    version: DEDUP_CATALOG_VERSION,
    algorithm: DEDUP_CATALOG_ALGORITHM,
    refMode: 'id',
    sourceKind: 'local',
    sourceServerId: null,
    sourcePath: '/srv/data',
    excludePatterns: ['*.log', 'cache'],
    rootName: 'tree',
    destinationKey: 'local:/backups/tree',
    keyFingerprint: 'plain',
    files: {
      'dir/file.txt': fileEntry([{ id: ID_A, rawSize: 512, plainSha256: ID_A }]),
    },
    ...overrides,
  };
}

function headerFor(catalog: DedupCatalog): DedupCatalogHeader {
  const { files: _files, ...rest } = catalog;
  void _files;
  return { format: DEDUP_CATALOG_FORMAT, ...rest };
}

/** Decompressed lines of a written catalog. */
async function catalogLines(catalogDir: string, configId: string): Promise<string[]> {
  const raw = gunzipSync(await fs.readFile(resolveDedupCatalogPath(configId, { catalogDir })!));
  const text = raw.toString('utf8');
  expect(text.endsWith('\n')).toBe(true);
  return text.slice(0, -1).split('\n');
}

async function writeRawCatalog(catalogDir: string, configId: string, lines: string[]): Promise<void> {
  await fs.writeFile(
    resolveDedupCatalogPath(configId, { catalogDir })!,
    gzipSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'))
  );
}

function refsBase64(count: number, recordBytes = 36, rawSize = 100): string {
  const buf = Buffer.alloc(count * recordBytes);
  for (let i = 0; i < count; i += 1) {
    buf.writeUInt32LE(rawSize, i * recordBytes);
    buf.writeUInt32BE(i, i * recordBytes + 4);
  }
  return buf.toString('base64');
}

function fileLine(relPath: string, refs = 1, data = refsBase64(refs)): string {
  return JSON.stringify({ path: relPath, ...META, refs, data });
}

function headerLine(): string {
  return JSON.stringify(headerFor(sampleCatalog({ files: {} })));
}

async function expectCorrupt(catalogDir: string, configId: string, pattern: RegExp): Promise<void> {
  const read = await readDedupCatalog(configId, { catalogDir });
  expect(read.status).toBe('corrupt');
  if (read.status === 'corrupt') expect(read.reason).toMatch(pattern);
}

describe('dedup catalog v3', () => {
  test('round trip in both ref modes, 0600, atomic', async () => {
    const catalogDir = await tempDir();
    const plain = sampleCatalog({
      files: {
        'dir/file.txt': fileEntry([
          { id: ID_A, rawSize: 512, plainSha256: ID_A },
          { id: ID_B, rawSize: CHUNK_MAX, plainSha256: ID_B },
        ]),
        'z.bin': fileEntry([{ id: ID_B, rawSize: 1, plainSha256: ID_B }]),
      },
    });
    expect(await writeDedupCatalog('cfg-1', plain, { catalogDir })).toBe(true);
    const catalogPath = resolveDedupCatalogPath('cfg-1', { catalogDir })!;
    expect(catalogPath.endsWith('cfg-1.ndjson.gz')).toBe(true);
    expect((await fs.stat(catalogPath)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(catalogDir)).toEqual(['cfg-1.ndjson.gz']);
    const read = await readDedupCatalog('cfg-1', { catalogDir });
    expect(read.status).toBe('ok');
    expect(read.status === 'ok' && read.catalog).toEqual(plain);
    const lines = await catalogLines(catalogDir, 'cfg-1');
    expect(lines).toHaveLength(4);
    expect(JSON.parse(lines[0]!).refMode).toBe('id');
    // 36-byte records: 2 refs = 72 bytes = 96 base64 chars.
    expect(JSON.parse(lines[1]!).data).toHaveLength(96);
    expect(JSON.parse(lines[3]!)).toEqual({ end: true, files: 2, refs: 3 });

    const encrypted = sampleCatalog({
      refMode: 'id+sha256',
      keyFingerprint: 'c'.repeat(64),
      files: {
        'secret.txt': fileEntry([
          { id: ID_A, rawSize: 7, plainSha256: 'd'.repeat(64) },
          { id: ID_B, rawSize: 9, plainSha256: 'e'.repeat(64) },
        ]),
      },
    });
    expect(await writeDedupCatalog('cfg-enc', encrypted, { catalogDir })).toBe(true);
    const readEnc = await readDedupCatalog('cfg-enc', { catalogDir });
    expect(readEnc.status === 'ok' && readEnc.catalog).toEqual(encrypted);
    const encLines = await catalogLines(catalogDir, 'cfg-enc');
    // 68-byte records: 2 refs = 136 bytes = 184 base64 chars.
    expect(JSON.parse(encLines[1]!).data).toHaveLength(184);
  });

  test('refMode "id" refuses a plaintext digest that differs from the id', async () => {
    const catalogDir = await tempDir();
    await expect(
      writeDedupCatalog(
        'cfg-bad',
        sampleCatalog({ files: { a: fileEntry([{ id: ID_A, rawSize: 1, plainSha256: ID_B }]) } }),
        { catalogDir }
      )
    ).rejects.toThrow(/plainSha256/);
    expect(await fs.readdir(catalogDir)).toEqual([]);
  });

  test('file lines follow UTF-8 byte order (non-ASCII, surrogate pairs, integer-like names)', async () => {
    const catalogDir = await tempDir();
    const names = [
      '42',
      '7',
      '10',
      'a',
      'a-b',
      'a/b',
      'B',
      'é',
      'ñandú/x',
      '',
      '�',
      '\u{1F600}',
      '\u{10000}',
      'z\u{1F600}',
      'z￿',
      '日本',
    ];
    const files: Record<string, DedupCatalogFileEntry> = {};
    for (const name of names) files[name] = fileEntry([{ id: ID_A, rawSize: 1, plainSha256: ID_A }]);
    await writeDedupCatalog('cfg-order', sampleCatalog({ files }), { catalogDir });
    const lines = await catalogLines(catalogDir, 'cfg-order');
    const written = lines.slice(1, -1).map((line) => JSON.parse(line).path as string);
    const byBytes = [...names].sort((a, b) =>
      Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
    );
    expect(written).toEqual(byBytes);
    // Object key order would put "7", "10", "42" first: the catalog does not.
    expect(written.indexOf('10')).toBeLessThan(written.indexOf('42'));
    expect(written.indexOf('\u{1F600}')).toBeGreaterThan(written.indexOf('�'));
    const read = await readDedupCatalog('cfg-order', { catalogDir });
    expect(read.status === 'ok' && Object.keys(read.catalog.files).sort()).toEqual(
      [...names].sort()
    );
  });

  test('compareUtf8 matches Buffer.compare on random well-formed strings', () => {
    const alphabet = ['a', 'Z', '0', '/', '-', 'é', '߿', 'ࠀ', '퟿', '', '�', '￿', '\u{10000}', '\u{1F600}', '\u{10FFFF}'];
    const random = () => {
      const length = Math.floor(Math.random() * 5);
      let out = '';
      for (let i = 0; i < length; i += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
      return out;
    };
    for (let i = 0; i < 5000; i += 1) {
      const a = random();
      const b = random();
      expect(Math.sign(compareUtf8(a, b))).toBe(
        Math.sign(Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')))
      );
    }
  });

  test('a file with more than 65,536 refs is split into continuation lines', async () => {
    const catalogDir = await tempDir();
    const count = DEDUP_CATALOG_REFS_PER_LINE * 2 + 5;
    const chunks: DedupCatalogFileEntry['chunks'] = [];
    for (let i = 0; i < count; i += 1) {
      const id = i.toString(16).padStart(64, '0');
      chunks.push({ id, rawSize: (i % 1000) + 1, plainSha256: id });
    }
    const catalog = sampleCatalog({
      files: { 'big.bin': fileEntry(chunks), 'small.txt': fileEntry([chunks[0]!]) },
    });
    await writeDedupCatalog('cfg-big', catalog, { catalogDir });
    const lines = await catalogLines(catalogDir, 'cfg-big');
    // header, file, 2 continuations, small file, trailer
    expect(lines).toHaveLength(6);
    expect(Object.keys(JSON.parse(lines[2]!))).toEqual(['more']);
    expect(Object.keys(JSON.parse(lines[3]!))).toEqual(['more']);
    expect(JSON.parse(lines[1]!).refs).toBe(count);
    const read = await readDedupCatalog('cfg-big', { catalogDir });
    expect(read.status).toBe('ok');
    if (read.status === 'ok') {
      expect(read.catalog.files['big.bin']!.chunks).toEqual(chunks);
      expect(read.catalog.files['small.txt']!.chunks).toEqual([chunks[0]!]);
    }

    // Streaming reader: skipping refs of the big file still validates them.
    const opened = await openDedupCatalogReader('cfg-big', { catalogDir });
    expect(opened.status).toBe('ok');
    if (opened.status !== 'ok') return;
    const heads: string[] = [];
    for (;;) {
      const head = await opened.reader.nextFile();
      if (!head) break;
      heads.push(head.relPath);
    }
    await opened.reader.close();
    expect(heads).toEqual(['big.bin', 'small.txt']);
  });

  test('corrupt files are reported with a reason', async () => {
    const catalogDir = await tempDir();
    await writeDedupCatalog('cfg-ok', sampleCatalog(), { catalogDir });
    const valid = await fs.readFile(resolveDedupCatalogPath('cfg-ok', { catalogDir })!);

    // Truncated gzip.
    await fs.writeFile(
      resolveDedupCatalogPath('trunc', { catalogDir })!,
      valid.subarray(0, valid.byteLength - 12)
    );
    await expectCorrupt(catalogDir, 'trunc', /unexpected end|trailer|truncated|newline/i);

    // Not gzip at all.
    await fs.writeFile(resolveDedupCatalogPath('notgz', { catalogDir })!, 'not gzip');
    await expectCorrupt(catalogDir, 'notgz', /gzip|header|incorrect/i);

    // Bad header.
    await writeRawCatalog(catalogDir, 'badhead', [JSON.stringify({ nope: true })]);
    await expectCorrupt(catalogDir, 'badhead', /header/);

    // Out of order (byte order: "b" < "é").
    await writeRawCatalog(catalogDir, 'order', [
      headerLine(),
      fileLine('é'),
      fileLine('b'),
      JSON.stringify({ end: true, files: 2, refs: 2 }),
    ]);
    await expectCorrupt(catalogDir, 'order', /out of order/);

    // Duplicate path.
    await writeRawCatalog(catalogDir, 'dup', [
      headerLine(),
      fileLine('a'),
      fileLine('a'),
      JSON.stringify({ end: true, files: 2, refs: 2 }),
    ]);
    await expectCorrupt(catalogDir, 'dup', /out of order/);

    // Trailer counts.
    await writeRawCatalog(catalogDir, 'trailer', [
      headerLine(),
      fileLine('a', 2),
      JSON.stringify({ end: true, files: 1, refs: 3 }),
    ]);
    await expectCorrupt(catalogDir, 'trailer', /trailer does not match/);

    // Missing trailer.
    await writeRawCatalog(catalogDir, 'notrailer', [headerLine(), fileLine('a')]);
    await expectCorrupt(catalogDir, 'notrailer', /no trailer/);

    // Data after the trailer.
    await writeRawCatalog(catalogDir, 'after', [
      headerLine(),
      fileLine('a'),
      JSON.stringify({ end: true, files: 1, refs: 1 }),
      fileLine('b'),
    ]);
    await expectCorrupt(catalogDir, 'after', /after the trailer/);

    // Over-long line.
    await writeRawCatalog(catalogDir, 'long', [
      headerLine(),
      fileLine('x'.repeat(MAX_DEDUP_CATALOG_LINE_BYTES)),
      JSON.stringify({ end: true, files: 1, refs: 1 }),
    ]);
    await expectCorrupt(catalogDir, 'long', /exceeds/);

    // Bad base64 length (one record short / extra bytes).
    await writeRawCatalog(catalogDir, 'b64', [
      headerLine(),
      fileLine('a', 2, refsBase64(1)),
      JSON.stringify({ end: true, files: 1, refs: 2 }),
    ]);
    await expectCorrupt(catalogDir, 'b64', /base64 length/);
    await writeRawCatalog(catalogDir, 'b64chars', [
      headerLine(),
      fileLine('a', 1, `${refsBase64(1).slice(0, -4)}!!!!`),
      JSON.stringify({ end: true, files: 1, refs: 1 }),
    ]);
    await expectCorrupt(catalogDir, 'b64chars', /base64 length/);

    // Missing continuation line.
    await writeRawCatalog(catalogDir, 'cont', [
      headerLine(),
      fileLine('a', DEDUP_CATALOG_REFS_PER_LINE + 1, refsBase64(DEDUP_CATALOG_REFS_PER_LINE)),
      JSON.stringify({ end: true, files: 1, refs: DEDUP_CATALOG_REFS_PER_LINE + 1 }),
    ]);
    await expectCorrupt(catalogDir, 'cont', /continuation/);

    // Invalid chunk size.
    await writeRawCatalog(catalogDir, 'size0', [
      headerLine(),
      fileLine('a', 1, refsBase64(1, 36, 0)),
      JSON.stringify({ end: true, files: 1, refs: 1 }),
    ]);
    await expectCorrupt(catalogDir, 'size0', /chunk size/);

    // Extra keys.
    await writeRawCatalog(catalogDir, 'extra', [
      headerLine(),
      JSON.stringify({ path: 'a', ...META, refs: 1, data: refsBase64(1), x: 1 }),
      JSON.stringify({ end: true, files: 1, refs: 1 }),
    ]);
    await expectCorrupt(catalogDir, 'extra', /expected a file line/);

    // Last line without newline.
    await fs.writeFile(
      resolveDedupCatalogPath('nonl', { catalogDir })!,
      gzipSync(`${headerLine()}\n${JSON.stringify({ end: true, files: 0, refs: 0 })}`)
    );
    await expectCorrupt(catalogDir, 'nonl', /no newline/);
  });

  test('missing and disabled catalogs are reported without throwing', async () => {
    const catalogDir = await tempDir();
    expect((await readDedupCatalog('missing', { catalogDir })).status).toBe('missing');
    expect((await readDedupCatalog('disabled', { catalogDir: null })).status).toBe('disabled');
  });

  test('a legacy v2 file resets and the first v3 write removes it', async () => {
    const catalogDir = await tempDir();
    const legacyPath = resolveLegacyDedupCatalogPath('cfg-old', { catalogDir })!;
    expect(legacyPath.endsWith('cfg-old.json.gz')).toBe(true);
    await fs.writeFile(legacyPath, gzipSync(JSON.stringify({ version: 2, files: {} })));
    const read = await readDedupCatalog('cfg-old', { catalogDir });
    expect(read.status).toBe('legacy');
    if (read.status === 'legacy') expect(read.reason).toMatch(/v2/);
    await writeDedupCatalog('cfg-old', sampleCatalog(), { catalogDir });
    expect(await fs.readdir(catalogDir)).toEqual(['cfg-old.ndjson.gz']);
    expect((await readDedupCatalog('cfg-old', { catalogDir })).status).toBe('ok');
  });

  test('writer refuses out-of-order paths and abort leaves nothing behind', async () => {
    const catalogDir = await tempDir();
    const writer = await openDedupCatalogWriter(
      'cfg-w',
      headerFor(sampleCatalog({ files: {} })),
      { catalogDir }
    );
    expect(writer).not.toBeNull();
    const record = Buffer.alloc(36);
    record.writeUInt32LE(10, 0);
    await writer!.addFile('b', META, 1, [record]);
    await expect(writer!.addFile('a', META, 1, [record])).rejects.toThrow(/out of order/);
    await expect(writer!.addFile('c', META, 2, [record])).rejects.toThrow(/fewer refs/);
    await writer!.abort();
    await writer!.abort();
    expect(await fs.readdir(catalogDir)).toEqual([]);
    expect(await openDedupCatalogWriter('cfg-w', headerFor(sampleCatalog()), { catalogDir: null })).toBeNull();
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
    expect(dedupCatalogMismatch(catalog, { ...expected, sourceKind: 'server' })).toBe('source');
    expect(dedupCatalogMismatch(catalog, { ...expected, sourceServerId: 'srv-1' })).toBe(
      'source'
    );
    expect(dedupCatalogMismatch(catalog, { ...expected, sourcePath: '/srv/other' })).toBe(
      'source'
    );
    expect(dedupCatalogMismatch(catalog, { ...expected, excludePatterns: ['cache'] })).toBe(
      'exclude'
    );
    expect(
      dedupCatalogMismatch(
        { ...catalog, algorithm: 'other-algorithm' as typeof catalog.algorithm },
        expected
      )
    ).toBe('algorithm');
  });

  test('key fingerprint; remove deletes the current and the legacy file', async () => {
    expect(keyFingerprintForChunkKey(null)).toBe('plain');
    expect(keyFingerprintForChunkKey(Buffer.from('secret'))).toMatch(/^[0-9a-f]{64}$/);
    const catalogDir = await tempDir();
    await writeDedupCatalog(
      'cfg-rm',
      emptyDedupCatalog({
        rootName: 'tree',
        destinationKey: 'k',
        keyFingerprint: 'plain',
        sourceKind: 'local',
        sourceServerId: null,
        sourcePath: '/srv/data',
        excludePatterns: [],
      }),
      { catalogDir }
    );
    await fs.writeFile(resolveLegacyDedupCatalogPath('cfg-rm', { catalogDir })!, 'old');
    expect(await removeDedupCatalog('cfg-rm', { catalogDir })).toBe(true);
    expect(await fs.readdir(catalogDir)).toEqual([]);
    expect((await readDedupCatalog('cfg-rm', { catalogDir })).status).toBe('missing');
    expect(await removeDedupCatalog('cfg-rm', { catalogDir })).toBe(true);
    expect(await removeDedupCatalog('cfg-rm', { catalogDir: null })).toBe(false);
  });

  test('file names map back to config ids (current and legacy, temps ignored)', () => {
    expect(dedupCatalogConfigIdFromFileName('cfg.ndjson.gz')).toBe('cfg');
    expect(dedupCatalogConfigIdFromFileName('cfg.json.gz')).toBe('cfg');
    expect(dedupCatalogConfigIdFromFileName('.cfg.ndjson.gz.0123456789ab.tmp')).toBeNull();
    expect(dedupCatalogConfigIdFromFileName('notes.txt')).toBeNull();
    expect(dedupCatalogConfigIdFromFileName('.ndjson.gz')).toBeNull();
  });

  test('stale temp files are swept after an hour, fresh ones and other files kept', async () => {
    const catalogDir = await tempDir();
    const now = new Date();
    const stale = `.cfg-a.ndjson.gz.${randomBytes(6).toString('hex')}.tmp`;
    const fresh = `.cfg-b.ndjson.gz.${randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(path.join(catalogDir, stale), 'x');
    await fs.writeFile(path.join(catalogDir, fresh), 'x');
    await fs.writeFile(path.join(catalogDir, 'cfg-a.ndjson.gz'), 'x');
    await fs.writeFile(path.join(catalogDir, '.unrelated'), 'x');
    const old = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    await fs.utimes(path.join(catalogDir, stale), old, old);
    await fs.utimes(path.join(catalogDir, 'cfg-a.ndjson.gz'), old, old);
    await fs.utimes(path.join(catalogDir, '.unrelated'), old, old);
    expect(await sweepStaleDedupCatalogTemps(catalogDir, now)).toBe(1);
    expect((await fs.readdir(catalogDir)).sort()).toEqual(
      ['.unrelated', 'cfg-a.ndjson.gz', fresh].sort()
    );
    expect(await sweepStaleDedupCatalogTemps(path.join(catalogDir, 'missing'), now)).toBe(0);
    expect(await sweepStaleDedupCatalogTemps(null, now)).toBe(0);
  });
});
