import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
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
  await entry(path.join(storageRoot, 'srv', 'backup', '.db.tar.gz.deadbeef.partial'), oldTime, 'file');
  await entry(path.join(storageRoot, 'srv', 'backup', '.db.tar.gz.cafebabe.partial'), freshTime, 'file');
  await entry(path.join(storageRoot, 'srv', 'backup', 'db.tar.gz'), oldTime, 'file');
  // peers/ has its own sweep.
  await entry(path.join(storageRoot, 'peers', '.incoming.partial'), oldTime, 'file');
  // Too deep for the bounded walk.
  const deep = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].slice(0, PARTIAL_WALK_MAX_DEPTH + 2);
  await entry(
    path.join(storageRoot, ...deep, '.deep.partial'),
    oldTime,
    'file'
  );
  // A symlink named like a partial is skipped, and its target survives.
  const partialTarget = path.join(root, 'partial-target.bin');
  await fs.writeFile(partialTarget, 'keep');
  await fs.symlink(partialTarget, path.join(storageRoot, 'srv', '.link.partial'));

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
    expect(await exists(path.join(storageRoot, 'srv', 'backup', '.db.tar.gz.deadbeef.partial'))).toBe(
      false
    );
    expect(await exists(path.join(storageRoot, 'srv', 'backup', '.db.tar.gz.cafebabe.partial'))).toBe(
      true
    );
    expect(await exists(path.join(storageRoot, 'srv', 'backup', 'db.tar.gz'))).toBe(true);
    expect(await exists(path.join(storageRoot, 'peers', '.incoming.partial'))).toBe(true);
    const deep = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].slice(0, PARTIAL_WALK_MAX_DEPTH + 2);
    expect(await exists(path.join(storageRoot, ...deep, '.deep.partial'))).toBe(true);
    expect(await exists(path.join(storageRoot, 'srv', '.link.partial'))).toBe(true);
    expect(await exists(path.join(root, 'partial-target.bin'))).toBe(true);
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
