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

  /** Run with the process dying at the n-th rename/unlink; returns whether it got there. */
  async function crashAt(dbPath: string, step: number): Promise<boolean> {
    let left = step;
    const real = { rename: fs.rename, unlink: fs.unlink };
    const guard = <A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
      (async (...args: A) => {
        if (left-- <= 0) throw new Error('killed');
        return fn(...args);
      }) as never;
    fs.rename = guard(real.rename);
    fs.unlink = guard(real.unlink);
    try {
      await applyPendingInstanceRestore(dbPath);
      return false;
    } catch {
      return true;
    } finally {
      fs.rename = real.rename;
      fs.unlink = real.unlink;
    }
  }

  test('a crash at any step loses neither the staged WAL nor the previous database', async () => {
    for (let step = 0; ; step += 1) {
      const { dir, dbPath } = await tempDb();
      try {
        const { marker, pending } = pendingRestorePaths(dbPath);
        for (const suffix of ['', '-wal', '-shm']) {
          await fs.writeFile(`${dbPath}${suffix}`, `live${suffix}`);
          await fs.writeFile(`${pending}${suffix}`, `restored${suffix}`);
        }
        await fs.writeFile(
          marker,
          JSON.stringify({ stagedAt: '2026-01-01T00:00:00.000Z', fromPeerId: 'peer-1', objectKey: 'k' })
        );
        const crashed = await crashAt(dbPath, step);
        if (crashed) {
          // A second crash right after, then a clean start.
          await crashAt(dbPath, 1);
          await applyPendingInstanceRestore(dbPath);
        }
        const names = await fs.readdir(dir);
        for (const suffix of ['', '-wal', '-shm']) {
          expect(await fs.readFile(`${dbPath}${suffix}`, 'utf8')).toBe(`restored${suffix}`);
          const kept = names.filter((name) => /\.pre-restore-[^-]+-\d\d-\d\dT[\d-]+Z(?:-wal|-shm)?$/.test(name));
          expect(kept).toHaveLength(3);
        }
        const base = names.find((name) => /\.pre-restore-.*Z$/.test(name))!;
        for (const suffix of ['', '-wal', '-shm']) {
          expect(await fs.readFile(path.join(dir, `${base}${suffix}`), 'utf8')).toBe(`live${suffix}`);
        }
        expect(names.filter((name) => name.includes('restore-pending') && !name.endsWith('.tmp'))).toEqual([]);
        expect(names).toContain('data.db.recovered');
        if (!crashed) {
          expect(step).toBeGreaterThan(8);
          return;
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  test('finishes a swap an older version left after installing the main file', async () => {
    const { dir, dbPath } = await tempDb();
    try {
      const { marker, pending } = pendingRestorePaths(dbPath);
      await fs.writeFile(dbPath, 'restored');
      await fs.writeFile(`${pending}-wal`, 'restored-wal');
      await fs.writeFile(
        marker,
        JSON.stringify({ stagedAt: '2026-01-01T00:00:00.000Z', fromPeerId: 'peer-1', objectKey: 'k' })
      );
      expect((await applyPendingInstanceRestore(dbPath)).applied).toBe(true);
      expect(await fs.readFile(dbPath, 'utf8')).toBe('restored');
      expect(await fs.readFile(`${dbPath}-wal`, 'utf8')).toBe('restored-wal');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
