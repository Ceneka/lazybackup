import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  removeLocalVersionDirs,
  removeRemoteVersionDirs,
  sweepLocalDeletingVersions,
  sweepRemoteDeletingVersions,
  type RemoteShell,
} from './version-removal';

const OLD = '2026-01-01_00-00-00';
const MIDDLE = '2026-01-02_00-00-00';
const NEW = '2026-01-03_00-00-00';
/** Root ignores directory permissions, so the locked-folder cases prove nothing there. */
const isRoot = process.getuid?.() === 0;

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-version-removal-'));
});

afterEach(async () => {
  await unlock(root);
  await fs.rm(root, { recursive: true, force: true });
});

async function unlock(dir: string): Promise<void> {
  await fs.chmod(dir, 0o755);
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await unlock(path.join(dir, entry.name));
  }
}

/** An SSH session stand-in that runs the real commands in a local shell. */
const shell: RemoteShell = {
  execCommand: (command) =>
    new Promise((resolve, reject) => {
      const child = spawn('sh', ['-c', command]);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    }),
};

/** A version holding a read-only folder, like a Go module cache. */
async function makeVersion(name: string): Promise<string> {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, 'mod'), { recursive: true });
  await fs.writeFile(path.join(dir, 'mod', 'file.txt'), name);
  await fs.writeFile(path.join(dir, 'top.txt'), name);
  await fs.chmod(path.join(dir, 'mod'), 0o555);
  return dir;
}

const variants = [
  {
    where: 'local',
    remove: removeLocalVersionDirs,
    sweep: () => sweepLocalDeletingVersions(root),
  },
  {
    where: 'remote',
    remove: (base: string, names: readonly string[], hook?: (p: string) => Promise<void>) =>
      removeRemoteVersionDirs(shell, base, names, hook),
    sweep: async () => sweepRemoteDeletingVersions(shell, root, await fs.readdir(root)),
  },
];

for (const { where, remove, sweep } of variants) {
  describe(`${where} version removal`, () => {
    test('deletes a version with read-only folders', async () => {
      const dir = await makeVersion(OLD);
      const retired: string[] = [];
      const result = await remove(root, [OLD], async (versionPath) => {
        retired.push(versionPath);
      });
      expect(result).toEqual({ removed: [dir], failures: [] });
      expect(retired).toEqual([dir]);
      expect(await fs.readdir(root)).toEqual([]);
    });

    test('stops being a version before anything inside is deleted', async () => {
      await makeVersion(OLD);
      let seen: string[] = [];
      let content = '';
      await remove(root, [OLD], async () => {
        seen = await fs.readdir(root);
        content = await fs.readFile(path.join(root, seen[0]!, 'mod', 'file.txt'), 'utf8');
      });
      expect(seen).toEqual([`.deleting-${OLD}`]);
      expect(content).toBe(OLD);
    });

    test('a hard link shared with a kept version keeps its mode and content', async () => {
      const oldDir = await makeVersion(OLD);
      const kept = path.join(root, NEW);
      await fs.mkdir(kept);
      await fs.link(path.join(oldDir, 'mod', 'file.txt'), path.join(kept, 'file.txt'));
      await fs.chmod(path.join(kept, 'file.txt'), 0o400);
      expect((await remove(root, [OLD])).failures).toEqual([]);
      const stat = await fs.stat(path.join(kept, 'file.txt'));
      expect(stat.mode & 0o777).toBe(0o400);
      expect(await fs.readFile(path.join(kept, 'file.txt'), 'utf8')).toBe(OLD);
    });

    test('never follows symlinks out of the version', async () => {
      const outside = path.join(root, 'outside');
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, 'keep.txt'), 'keep');
      await fs.chmod(outside, 0o500);
      const dir = await makeVersion(OLD);
      await fs.symlink(outside, path.join(dir, 'link'));
      expect((await remove(root, [OLD])).failures).toEqual([]);
      expect(await fs.readdir(root)).toEqual(['outside']);
      expect((await fs.stat(outside)).mode & 0o777).toBe(0o500);
      expect(await fs.readdir(outside)).toEqual(['keep.txt']);
    });

    test('a later pass finishes a folder left half deleted', async () => {
      await makeVersion(`.deleting-${OLD}`);
      await fs.mkdir(path.join(root, '.deleting-something-else'));
      expect(await sweep()).toEqual([]);
      expect(await fs.readdir(root)).toEqual(['.deleting-something-else']);
    });

    test('does not nest into an unfinished folder of the same version', async () => {
      await makeVersion(`.deleting-${OLD}`);
      await makeVersion(OLD);
      expect((await remove(root, [OLD])).failures).toEqual([]);
      expect(await fs.readdir(root)).toEqual([`.deleting-${OLD}`]);
      expect((await fs.readdir(path.join(root, `.deleting-${OLD}`))).sort()).toEqual([
        'mod',
        'top.txt',
      ]);
    });

    test('one version that cannot be removed does not stop the others', async () => {
      const dirs = [await makeVersion(OLD), await makeVersion(MIDDLE)];
      const result = await remove(root, [OLD, MIDDLE], async (versionPath) => {
        if (versionPath === dirs[0]) throw new Error('database is locked');
      });
      expect(result.removed).toEqual(dirs);
      expect(result.failures).toEqual([
        `could not delete version ${OLD}: database is locked`,
      ]);
      expect(await fs.readdir(root)).toEqual([`.deleting-${OLD}`]);
    });

    test.skipIf(isRoot)('reports a version it is not allowed to rename', async () => {
      await makeVersion(OLD);
      await fs.chmod(root, 0o555);
      const retired: string[] = [];
      const result = await remove(root, [OLD], async (versionPath) => {
        retired.push(versionPath);
      });
      expect(result.removed).toEqual([]);
      expect(retired).toEqual([]);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toMatch(/could not delete version .*denied/i);
      expect(await fs.readFile(path.join(root, OLD, 'mod', 'file.txt'), 'utf8')).toBe(OLD);
    });
  });
}

test('a dropped SSH connection never counts as a removed version', async () => {
  const retired: string[] = [];
  const result = await removeRemoteVersionDirs(
    { execCommand: async () => ({ code: null, stdout: '', stderr: '' }) },
    '/srv/backups',
    [OLD],
    async (versionPath) => {
      retired.push(versionPath);
    }
  );
  expect(result.removed).toEqual([]);
  expect(retired).toEqual([]);
  expect(result.failures).toHaveLength(1);
});
