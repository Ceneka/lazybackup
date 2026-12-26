import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { prepareDirectLocalArtifact } from '@/lib/backup/land-file';
import {
  PARTIAL_ARCHIVE_RE,
  PARTIAL_WALK_MAX_DEPTH,
  isLazybackupTempName,
  sweepStaleAppTemps,
} from './temp-sweep';

const HOUR = 60 * 60 * 1000;
const now = Date.now();
const oldTime = new Date(now - 2 * HOUR);
const freshTime = new Date(now - 10 * 60 * 1000);

let root: string;
let tmpDir: string;
let storageRoot: string;

async function entry(fullPath: string, mtime: Date, kind: 'dir' | 'file' = 'dir') {
  if (kind === 'dir') await fs.mkdir(fullPath, { recursive: true });
  else {
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, 'x');
  }
  await fs.utimes(fullPath, mtime, mtime);
}

/** Names other programs use; the storage root also holds mirrors of user folders. */
const USER_PARTIAL_FILES = [
  '.movie.mkv.partial',
  '.dataset.tar.gz.partial',
  '.export.tar.gz.deadbeef.partial',
  '.photo.jpg.deadbeefdeadbeef.partial',
  '.notes.age.deadbeefdeadbeef.partial',
  'db.sql.gz.age.deadbeefdeadbeef.partial',
];

const exists = (p: string) =>
  fs
    .lstat(p)
    .then(() => true)
    .catch(() => false);

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-temp-sweep-'));
  tmpDir = path.join(root, 'tmp');
  storageRoot = path.join(root, 'backups');
  await fs.mkdir(tmpDir, { recursive: true });
  await fs.mkdir(storageRoot, { recursive: true });

  // Stale app temp dirs (every prefix) are removed.
  await entry(path.join(tmpDir, 'lazybackup-db-abc123'), oldTime);
  await entry(path.join(tmpDir, 'lbcm-abc123'), oldTime);
  await entry(path.join(tmpDir, 'lb-recall-abc123'), oldTime);
  await entry(path.join(tmpDir, 'lb-peer-upload-abc123'), oldTime);
  // Fresh work in progress and the persistent SSH dir survive.
  await entry(path.join(tmpDir, 'lazybackup-db-fresh'), freshTime);
  await entry(path.join(tmpDir, 'lazybackup-ssh'), oldTime);
  // Unrelated temp entries are never touched.
  await entry(path.join(tmpDir, 'mytool-cache'), oldTime);

  // Symlinks are reported and never followed (target survives).
  const target = path.join(root, 'symlink-target');
  await fs.mkdir(target, { recursive: true });
  await fs.symlink(target, path.join(tmpDir, 'lazybackup-link'));

  // Partial archives under the storage root.
  await entry(path.join(storageRoot, 'srv', 'backup', '.db.tar.gz.deadbeefdeadbeef.partial'), oldTime, 'file');
  await entry(path.join(storageRoot, 'srv', 'backup', '.db.tar.gz.cafebabecafebabe.partial'), freshTime, 'file');
  await entry(path.join(storageRoot, 'srv', 'backup', '.db.sql.gz.age.deadbeefdeadbeef.partial'), oldTime, 'file');
  await entry(path.join(storageRoot, 'srv', 'backup', 'db.tar.gz'), oldTime, 'file');
  // Files of the user's own tree, mirrored under the storage root.
  for (const name of USER_PARTIAL_FILES) {
    await entry(path.join(storageRoot, 'srv', 'mirror', name), oldTime, 'file');
  }
  // peers/ has its own sweep.
  await entry(path.join(storageRoot, 'peers', '.incoming.tar.gz.deadbeefdeadbeef.partial'), oldTime, 'file');
  // Too deep for the bounded walk.
  const deep = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].slice(0, PARTIAL_WALK_MAX_DEPTH + 2);
  await entry(
    path.join(storageRoot, ...deep, '.deep.tar.gz.deadbeefdeadbeef.partial'),
    oldTime,
    'file'
  );
  // A symlink named like a partial is skipped, and its target survives.
  const partialTarget = path.join(root, 'partial-target.bin');
  await fs.writeFile(partialTarget, 'keep');
  await fs.symlink(partialTarget, path.join(storageRoot, 'srv', '.link.tar.gz.deadbeefdeadbeef.partial'));

  await sweepStaleAppTemps({
    tmpDir,
    storageRoot,
    maxAgeMs: HOUR,
    nowMs: now,
  });
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('isLazybackupTempName', () => {
  test('matches only LazyBackup prefixes', () => {
    expect(isLazybackupTempName('lazybackup-db-123')).toBe(true);
    expect(isLazybackupTempName('lbcm-123')).toBe(true);
    expect(isLazybackupTempName('lb-recall-123')).toBe(true);
    expect(isLazybackupTempName('lb-peer-upload-123')).toBe(true);
    expect(isLazybackupTempName('lazybackup-ssh')).toBe(false);
    expect(isLazybackupTempName('mytool-cache')).toBe(false);
  });
});

describe('sweepStaleAppTemps', () => {
  test('removes stale app temp dirs of every prefix', async () => {
    expect(await exists(path.join(tmpDir, 'lazybackup-db-abc123'))).toBe(false);
    expect(await exists(path.join(tmpDir, 'lbcm-abc123'))).toBe(false);
    expect(await exists(path.join(tmpDir, 'lb-recall-abc123'))).toBe(false);
    expect(await exists(path.join(tmpDir, 'lb-peer-upload-abc123'))).toBe(false);
  });

  test('keeps fresh dirs, the persistent SSH dir and unrelated entries', async () => {
    expect(await exists(path.join(tmpDir, 'lazybackup-db-fresh'))).toBe(true);
    expect(await exists(path.join(tmpDir, 'lazybackup-ssh'))).toBe(true);
    expect(await exists(path.join(tmpDir, 'mytool-cache'))).toBe(true);
  });

  test('never follows temp-dir symlinks', async () => {
    expect(await exists(path.join(tmpDir, 'lazybackup-link'))).toBe(true);
    expect(await exists(path.join(root, 'symlink-target'))).toBe(true);
  });

  test('removes only old .partial files and skips peers/, depth and symlinks', async () => {
    expect(await exists(path.join(storageRoot, 'srv', 'backup', '.db.tar.gz.deadbeefdeadbeef.partial'))).toBe(
      false
    );
    // Encrypted archives land under the same kind of temporary name.
    expect(await exists(path.join(storageRoot, 'srv', 'backup', '.db.sql.gz.age.deadbeefdeadbeef.partial'))).toBe(false);
    expect(await exists(path.join(storageRoot, 'srv', 'backup', '.db.tar.gz.cafebabecafebabe.partial'))).toBe(
      true
    );
    expect(await exists(path.join(storageRoot, 'srv', 'backup', 'db.tar.gz'))).toBe(true);
    expect(await exists(path.join(storageRoot, 'peers', '.incoming.tar.gz.deadbeefdeadbeef.partial'))).toBe(true);
    const deep = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].slice(0, PARTIAL_WALK_MAX_DEPTH + 2);
    expect(await exists(path.join(storageRoot, ...deep, '.deep.tar.gz.deadbeefdeadbeef.partial'))).toBe(true);
    expect(await exists(path.join(storageRoot, 'srv', '.link.tar.gz.deadbeefdeadbeef.partial'))).toBe(true);
    expect(await exists(path.join(root, 'partial-target.bin'))).toBe(true);
  });

  test('keeps .partial files LazyBackup did not write', async () => {
    for (const name of USER_PARTIAL_FILES) {
      expect(await exists(path.join(storageRoot, 'srv', 'mirror', name))).toBe(true);
    }
  });

  test('matches the name of every archive written in place', async () => {
    for (const fileName of ['vol.tar.gz', 'app.sql.gz', 'app db.sqlite.gz']) {
      const direct = await prepareDirectLocalArtifact({
        localDestination: path.join(root, 'direct'),
        archiveName: fileName,
      });
      expect(PARTIAL_ARCHIVE_RE.test(path.basename(direct.outputPath))).toBe(true);
    }
  });

  test('reports counts', async () => {
    const result = await sweepStaleAppTemps({
      tmpDir,
      storageRoot,
      maxAgeMs: HOUR,
      nowMs: now,
    });
    // Second pass: first-pass removals are gone, so only counts zero remain.
    expect(result.tempDirsRemoved).toBe(0);
    expect(result.partialFilesRemoved).toBe(0);
  });
});

test('keeps files this process may still be using, however old their mtime', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-temp-sweep-live-'));
  try {
    const liveSinceMs = Date.now() - 1000;
    const tmp = path.join(dir, 'tmp');
    const store = path.join(dir, 'store');
    const staged = path.join(tmp, 'lazybackup-db-live');
    const partial = path.join(store, '.db.tar.gz.deadbeefdeadbeef.partial');
    await entry(staged, oldTime);
    await entry(partial, oldTime, 'file');

    const options = { tmpDir: tmp, storageRoot: store };
    await sweepStaleAppTemps({ ...options, liveSinceMs });
    expect([await exists(staged), await exists(partial)]).toEqual([true, true]);

    // The next process sweeps them.
    await sweepStaleAppTemps({ ...options, liveSinceMs: Date.now() + 1000 });
    expect([await exists(staged), await exists(partial)]).toEqual([false, false]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
