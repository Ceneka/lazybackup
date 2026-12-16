import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import {
  GIT_MIRROR_REPACK_PACK_THRESHOLD,
  gitMirrorCacheKey,
  normalizeGitMirrorUrl,
  packGitMirror,
  removeGitMirrorCache,
  withGitMirrorLock,
  type ParsedGitUrl,
} from './mirror';
import { withoutRepoGitEnv } from './ssh-env';

// Real git processes: give loaded CI hosts room beyond the 5 s default.
setDefaultTimeout(30_000);

function localParseUrl(url: string): ParsedGitUrl {
  // Test seam: parseGitUrl rejects local paths on purpose; local remotes let
  // us exercise real git clone/fetch without network access.
  return { scheme: 'https', host: 'local', port: 443, url };
}

function runGit(cwd: string | null, args: string[]): string {
  return execFileSync('git', args, {
    ...(cwd ? { cwd } : {}),
    // Never inherit GIT_DIR & co. (set inside git hooks such as pre-push):
    // they would point init/commit/config at the real repository.
    env: withoutRepoGitEnv(process.env),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initUpstream(dir: string, initial: string): { url: string; sha: string } {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '--quiet']);
  runGit(dir, ['config', 'user.email', 'test@example.com']);
  runGit(dir, ['config', 'user.name', 'Test']);
  writeFileSync(path.join(dir, 'README.md'), initial);
  runGit(dir, ['add', 'README.md']);
  runGit(dir, ['commit', '--quiet', '-m', 'initial']);
  return { url: dir, sha: runGit(dir, ['rev-parse', 'HEAD']) };
}

function commitFile(repoDir: string, name: string, content: string): string {
  writeFileSync(path.join(repoDir, name), content);
  runGit(repoDir, ['add', name]);
  runGit(repoDir, ['commit', '--quiet', '-m', `update ${name}`]);
  return runGit(repoDir, ['rev-parse', 'HEAD']);
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const packOptions = (url: string, cacheDir: string | null, archiveBaseName = 'repo') => ({
  url,
  archiveBaseName,
  mirrorCacheDir: cacheDir,
  parseUrl: localParseUrl,
});

function mirrorDirFor(cacheDir: string, url: string): string {
  return path.join(cacheDir, gitMirrorCacheKey(url), 'mirror.git');
}

describe('git mirror cache key', () => {
  test('normalizes URL casing/trailing slash and hashes to a stable key', () => {
    expect(normalizeGitMirrorUrl('  https://GitHub.com/Org/Repo.git/ ')).toBe(
      'https://github.com/Org/Repo.git'
    );
    expect(gitMirrorCacheKey('https://github.com/Org/Repo.git')).toBe(
      gitMirrorCacheKey('https://github.com/Org/Repo.git/')
    );
    expect(gitMirrorCacheKey('https://github.com/Org/Repo.git')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('persistent Git mirror', () => {
  test('an inherited GIT_DIR (git hooks export it) never redirects git to another repo', async () => {
    const root = makeTempDir('lb-git-envleak-');
    const decoy = path.join(root, 'decoy.git');
    runGit(null, ['init', '--quiet', '--bare', decoy]);
    const decoyConfigBefore = readFileSync(path.join(decoy, 'config'), 'utf8');
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = decoy;
    try {
      const upstream = initUpstream(path.join(root, 'upstream'), 'leak\n');
      const cacheDir = path.join(root, 'cache');
      const packed = await packGitMirror(packOptions(upstream.url, cacheDir));
      expect(packed.refCount).toBe(1);
      expect(
        runGit(null, ['--git-dir', mirrorDirFor(cacheDir, upstream.url), 'rev-parse', 'HEAD'])
      ).toBe(upstream.sha);
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
    expect(readFileSync(path.join(decoy, 'config'), 'utf8')).toBe(decoyConfigBefore);
    expect(runGit(null, ['--git-dir', decoy, 'for-each-ref'])).toBe('');
  });

  test('first run clones, next run fetches incrementally and sees new commits', async () => {
    const root = makeTempDir('lb-git-cache-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'hello\n');
    const cacheDir = path.join(root, 'cache');

    const first = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(first.mirrorReused).toBe(false);
    expect(first.mirrorLog).toContain('fresh clone');
    expect(first.refCount).toBe(1);
    expect(first.mirrorLog).toContain('first run');
    const mirrorDir = mirrorDirFor(cacheDir, upstream.url);
    expect(existsSync(path.join(mirrorDir, 'HEAD'))).toBe(true);
    expect(runGit(null, ['--git-dir', mirrorDir, 'rev-parse', 'HEAD'])).toBe(upstream.sha);
    const entries = execFileSync('tar', ['-tzf', first.localPath], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    expect(entries[0]?.startsWith('mirror.git/')).toBe(true);

    const newSha = commitFile(upstream.url, 'new.txt', 'new content\n');
    const second = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(second.mirrorReused).toBe(true);
    expect(second.mirrorLog).toBe('Git mirror: incremental fetch (cache hit)');
    expect(runGit(null, ['--git-dir', mirrorDir, 'rev-parse', 'HEAD'])).toBe(newSha);

    const extractDir = path.join(root, 'extracted');
    mkdirSync(extractDir);
    execFileSync('tar', ['-xzf', second.localPath, '-C', extractDir]);
    expect(
      runGit(null, [
        '--git-dir',
        path.join(extractDir, 'mirror.git'),
        'rev-parse',
        'HEAD',
      ])
    ).toBe(newSha);
  });

  test('a mirror cached under the wrong remote URL is re-cloned', async () => {
    const root = makeTempDir('lb-git-url-');
    const repoA = initUpstream(path.join(root, 'a'), 'A\n');
    const repoB = initUpstream(path.join(root, 'b'), 'B\n');
    const cacheDir = path.join(root, 'cache');

    const mirrorB = mirrorDirFor(cacheDir, repoB.url);
    mkdirSync(path.dirname(mirrorB), { recursive: true });
    runGit(null, ['clone', '--mirror', '--quiet', repoA.url, mirrorB]);
    expect(runGit(null, ['--git-dir', mirrorB, 'rev-parse', 'HEAD'])).toBe(repoA.sha);

    const packed = await packGitMirror(packOptions(repoB.url, cacheDir));
    expect(packed.mirrorReused).toBe(false);
    expect(packed.mirrorLog).toContain('URL changed');
    expect(runGit(null, ['--git-dir', mirrorB, 'rev-parse', 'HEAD'])).toBe(repoB.sha);
    expect(
      runGit(null, ['--git-dir', mirrorB, 'config', '--get', 'remote.origin.url'])
    ).toBe(repoB.url);
  });

  test('a corrupt mirror (missing HEAD or objects) is re-cloned', async () => {
    const root = makeTempDir('lb-git-corrupt-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'one\n');
    const cacheDir = path.join(root, 'cache');
    const mirrorDir = mirrorDirFor(cacheDir, upstream.url);

    await packGitMirror(packOptions(upstream.url, cacheDir));
    unlinkSync(path.join(mirrorDir, 'HEAD'));
    const newSha = commitFile(upstream.url, 'two.txt', 'two\n');

    const afterHead = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(afterHead.mirrorReused).toBe(false);
    expect(afterHead.mirrorLog).toContain('mirror invalid');
    expect(runGit(null, ['--git-dir', mirrorDir, 'rev-parse', 'HEAD'])).toBe(newSha);

    rmSync(path.join(mirrorDir, 'objects'), { recursive: true, force: true });
    const afterObjects = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(afterObjects.mirrorReused).toBe(false);
    expect(afterObjects.mirrorLog).toContain('mirror invalid');
    expect(runGit(null, ['--git-dir', mirrorDir, 'rev-parse', 'HEAD'])).toBe(newSha);
  });

  test('an interrupted marker or stale clone temp is detected and cleaned up', async () => {
    const root = makeTempDir('lb-git-dirty-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'one\n');
    const cacheDir = path.join(root, 'cache');
    await packGitMirror(packOptions(upstream.url, cacheDir));

    const keyDir = path.join(cacheDir, gitMirrorCacheKey(upstream.url));
    const marker = path.join(keyDir, '.incomplete');
    const staleTemp = path.join(keyDir, 'mirror.git.tmp-stale');
    writeFileSync(marker, 'incomplete\n');
    mkdirSync(staleTemp);
    const newSha = commitFile(upstream.url, 'two.txt', 'two\n');

    const packed = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(packed.mirrorReused).toBe(false);
    expect(packed.mirrorLog).toContain('previous run interrupted');
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(staleTemp)).toBe(false);
    expect(
      runGit(null, ['--git-dir', mirrorDirFor(cacheDir, upstream.url), 'rev-parse', 'HEAD'])
    ).toBe(newSha);
  });

  test('an already-aborted run leaves the mirror usable for the next run', async () => {
    const root = makeTempDir('lb-git-abort-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'one\n');
    const cacheDir = path.join(root, 'cache');
    const mirrorDir = mirrorDirFor(cacheDir, upstream.url);

    const abortedBefore = new AbortController();
    abortedBefore.abort();
    await expect(
      packGitMirror({ ...packOptions(upstream.url, cacheDir), signal: abortedBefore.signal })
    ).rejects.toThrow();

    const first = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(first.mirrorReused).toBe(false);
    expect(existsSync(path.join(mirrorDir, 'HEAD'))).toBe(true);

    const abortedSecond = new AbortController();
    abortedSecond.abort();
    await expect(
      packGitMirror({ ...packOptions(upstream.url, cacheDir), signal: abortedSecond.signal })
    ).rejects.toThrow();

    const newSha = commitFile(upstream.url, 'two.txt', 'two\n');
    const next = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(next.mirrorReused).toBe(true);
    expect(runGit(null, ['--git-dir', mirrorDir, 'rev-parse', 'HEAD'])).toBe(newSha);
  });

  test('serializes concurrent lock holders and concurrent packs of one repo', async () => {
    expect(GIT_MIRROR_REPACK_PACK_THRESHOLD).toBe(16);

    let active = 0;
    let maxActive = 0;
    const order: number[] = [];
    const task = (id: number) =>
      withGitMirrorLock('shared-key', async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(id);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return id;
      });
    const locked = await Promise.all([task(1), task(2), task(3)]);
    expect(locked).toEqual([1, 2, 3]);
    expect(order).toEqual([1, 2, 3]);
    expect(maxActive).toBe(1);

    const root = makeTempDir('lb-git-concurrent-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'one\n');
    const cacheDir = path.join(root, 'cache');
    const [a, b] = await Promise.all([
      packGitMirror(packOptions(upstream.url, cacheDir)),
      packGitMirror(packOptions(upstream.url, cacheDir)),
    ]);
    expect(a.refCount).toBe(1);
    expect(b.refCount).toBe(1);
    expect([a.mirrorReused, b.mirrorReused].sort()).toEqual([false, true]);
    expect(existsSync(path.join(mirrorDirFor(cacheDir, upstream.url), 'HEAD'))).toBe(true);
  });

  test('a failed incremental fetch reports both the fetch and clean-clone errors', async () => {
    const root = makeTempDir('lb-git-failed-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'one\n');
    const cacheDir = path.join(root, 'cache');
    const mirrorDir = mirrorDirFor(cacheDir, upstream.url);
    await packGitMirror(packOptions(upstream.url, cacheDir));

    rmSync(upstream.url, { recursive: true, force: true });
    let message = '';
    try {
      await packGitMirror(packOptions(upstream.url, cacheDir));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('Git mirror update failed:');
    expect(message).toContain('fresh clone also failed:');
    // The previous mirror survives an unreachable remote (dedup baseline kept).
    expect(existsSync(mirrorDir)).toBe(true);

    // Once the remote is reachable again the kept mirror catches up incrementally
    // (mirror refspecs force-update rewritten refs).
    const restored = initUpstream(upstream.url, 'back\n');
    const packed = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(packed.mirrorReused).toBe(true);
    expect(packed.mirrorLog).toContain('incremental fetch');
    expect(runGit(null, ['--git-dir', mirrorDir, 'rev-parse', 'HEAD'])).toBe(restored.sha);
  });

  test('removing the cached mirror forces a fresh clone; no cache falls back to temp', async () => {
    const root = makeTempDir('lb-git-remove-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'one\n');
    const cacheDir = path.join(root, 'cache');
    await packGitMirror(packOptions(upstream.url, cacheDir));
    const keyDir = path.join(cacheDir, gitMirrorCacheKey(upstream.url));
    expect(existsSync(keyDir)).toBe(true);

    expect(await removeGitMirrorCache(upstream.url, { mirrorCacheDir: cacheDir })).toBe(true);
    expect(existsSync(keyDir)).toBe(false);
    const afterRemove = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(afterRemove.mirrorReused).toBe(false);
    expect(afterRemove.mirrorLog).toContain('first run');

    const tempOnly = await packGitMirror(packOptions(upstream.url, null));
    expect(tempOnly.mirrorReused).toBe(false);
    expect(tempOnly.mirrorLog).toContain('no persistent cache');
    const extractDir = path.join(root, 'extracted');
    mkdirSync(extractDir);
    execFileSync('tar', ['-xzf', tempOnly.localPath, '-C', extractDir]);
    expect(
      runGit(null, [
        '--git-dir',
        path.join(extractDir, 'mirror.git'),
        'rev-parse',
        'HEAD',
      ])
    ).toBe(upstream.sha);
  });
});
