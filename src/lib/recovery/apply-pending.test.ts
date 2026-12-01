import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { applyPendingInstanceRestore, pendingRestorePaths } from './apply-pending';

async function tempDb() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-apply-restore-'));
  return { dir, dbPath: path.join(dir, 'data.db') };
}

describe('applyPendingInstanceRestore', () => {
  test('no marker is a no-op and leaves files alone', async () => {
    const { dir, dbPath } = await tempDb();
    try {
      await fs.writeFile(dbPath, 'live');
      const result = await applyPendingInstanceRestore(dbPath);
      expect(result.applied).toBe(false);
      expect(await fs.readFile(dbPath, 'utf8')).toBe('live');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('swaps the staged database in and keeps the previous files', async () => {
    const { dir, dbPath } = await tempDb();
    try {
      const { marker, pending } = pendingRestorePaths(dbPath);
      await fs.writeFile(dbPath, 'live-db');
      await fs.writeFile(`${dbPath}-wal`, 'live-wal');
      await fs.writeFile(pending, 'restored-db');
      await fs.writeFile(
        marker,
        JSON.stringify({ stagedAt: '2026-01-01T00:00:00.000Z', fromPeerId: 'peer-1', objectKey: 'a/b.tar.gz.age' })
      );

      const now = new Date('2026-02-03T04:05:06.007Z');
      const result = await applyPendingInstanceRestore(dbPath, now);

      expect(result.applied).toBe(true);
      if (!result.applied) throw new Error('unreachable');
      expect(result.marker.fromPeerId).toBe('peer-1');
      expect(await fs.readFile(dbPath, 'utf8')).toBe('restored-db');
      // The stale live WAL must not follow the restored database.
      await expect(fs.access(`${dbPath}-wal`)).rejects.toThrow();
      expect(await fs.readFile(result.preRestoreBase, 'utf8')).toBe('live-db');
      expect(await fs.readFile(`${result.preRestoreBase}-wal`, 'utf8')).toBe('live-wal');
      await expect(fs.access(marker)).rejects.toThrow();
      await expect(fs.access(pending)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('applies a staged WAL sidecar alongside the database', async () => {
    const { dir, dbPath } = await tempDb();
    try {
      const { marker, pending } = pendingRestorePaths(dbPath);
      await fs.writeFile(pending, 'restored-db');
      await fs.writeFile(`${pending}-wal`, 'restored-wal');
      await fs.writeFile(
        marker,
        JSON.stringify({ stagedAt: '2026-01-01T00:00:00.000Z', fromPeerId: 'peer-1', objectKey: 'k' })
      );

      const result = await applyPendingInstanceRestore(dbPath);
      expect(result.applied).toBe(true);
      expect(await fs.readFile(dbPath, 'utf8')).toBe('restored-db');
      expect(await fs.readFile(`${dbPath}-wal`, 'utf8')).toBe('restored-wal');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('a marker without a pending database is dropped and not applied', async () => {
    const { dir, dbPath } = await tempDb();
    try {
      const { marker } = pendingRestorePaths(dbPath);
      await fs.writeFile(dbPath, 'live-db');
      await fs.writeFile(
        marker,
        JSON.stringify({ stagedAt: '2026-01-01T00:00:00.000Z', fromPeerId: 'peer-1', objectKey: 'k' })
      );

      const result = await applyPendingInstanceRestore(dbPath);
      expect(result.applied).toBe(false);
      expect(await fs.readFile(dbPath, 'utf8')).toBe('live-db');
      await expect(fs.access(marker)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
