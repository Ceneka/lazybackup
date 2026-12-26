import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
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
import {
  assertMirrorConnected,
  FULL_MIRROR_CHECK_INTERVAL_MS,
  fullMirrorCheck,
  MirrorDamagedError,
} from './mirror-health';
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

describe('mirror health', () => {
  const cachedMirror = async () => {
    const root = makeTempDir('lb-git-health-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'first\n');
    // Incompressible, so the middle of the pack is inside this old content.
    commitFile(upstream.url, 'data.txt', randomBytes(200_000).toString('base64'));
    const cacheDir = path.join(root, 'cache');
    await packGitMirror(packOptions(upstream.url, cacheDir));
    return { root, upstream, cacheDir, mirror: mirrorDirFor(cacheDir, upstream.url) };
  };
  const packFiles = (mirror: string) =>
    readdirSync(path.join(mirror, 'objects/pack'))
      .filter((name) => name.endsWith('.pack'))
      .map((name) => path.join(mirror, 'objects/pack', name));
  /** One pack holding everything, whatever way git copied the local remote. */
  const packAll = (repo: string) => runGit(null, ['--git-dir', repo, 'repack', '-adq']);
  const flipByte = (file: string) => {
    chmodSync(file, 0o644);
    const bytes = readFileSync(file);
    bytes[Math.floor(bytes.length / 2)]! ^= 0xff;
    writeFileSync(file, bytes);
  };
  const blobPath = (repo: string, spec: string) => {
    const id = runGit(null, ['--git-dir', repo, 'rev-parse', spec]);
    return path.join(repo, 'objects', id.slice(0, 2), id.slice(2));
  };
  const fsck = (mirror: string) => runGit(null, ['--git-dir', mirror, 'fsck', '--full']);

  test('a rotten pack is found on the next run and replaced by a fresh clone', async () => {
    const { upstream, cacheDir, mirror } = await cachedMirror();
    packAll(mirror);
    expect(packFiles(mirror)).toHaveLength(1);
    flipByte(packFiles(mirror)[0]!);
    const packed = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(packed.mirrorReused).toBe(false);
    expect(packed.mirrorLog).toContain('the cached mirror was damaged');
    fsck(mirror);
  });

  test('a missing old object is found although the fetch succeeds', async () => {
    const { upstream, cacheDir, mirror } = await cachedMirror();
    const pack = packFiles(mirror);
    if (pack.length > 0) {
      // Loose objects, so exactly one file content can go missing.
      const loose = makeTempDir('lb-git-loose-');
      for (const file of pack) {
        const moved = path.join(loose, path.basename(file));
        renameSync(file, moved);
        rmSync(file.replace(/pack$/, 'idx'));
        execFileSync('git', ['--git-dir', mirror, 'unpack-objects', '-q'], {
          input: readFileSync(moved),
          env: withoutRepoGitEnv(process.env),
        });
      }
    }
    rmSync(blobPath(mirror, 'HEAD:data.txt'), { force: true });
    commitFile(upstream.url, 'new.txt', 'new');
    const packed = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(packed.mirrorLog).toContain('the cached mirror was damaged');
    fsck(mirror);
  });

  test('a damaged remote is reported instead of being backed up', async () => {
    const root = makeTempDir('lb-git-badremote-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'first\n');
    commitFile(upstream.url, 'data.txt', 'lost');
    rmSync(blobPath(path.join(upstream.url, '.git'), 'HEAD:data.txt'), { force: true });
    await expect(
      packGitMirror(packOptions(upstream.url, path.join(root, 'cache')))
    ).rejects.toThrow();
  });

  test('the full check runs weekly and after an interrupted update', async () => {
    const { upstream, cacheDir, mirror } = await cachedMirror();
    const again = async () => (await packGitMirror(packOptions(upstream.url, cacheDir))).mirrorLog;
    const keyDir = path.dirname(mirror);
    expect(await again()).not.toContain('full integrity check');
    writeFileSync(path.join(keyDir, '.updating'), 'x');
    expect(await again()).toContain('full integrity check ok');
    expect(await again()).not.toContain('full integrity check');
    writeFileSync(
      path.join(keyDir, '.last-full-check'),
      String(Date.now() - FULL_MIRROR_CHECK_INTERVAL_MS - 1000)
    );
    expect(await again()).toContain('full integrity check ok');
  });

  test('odd but intact old objects are not damage', async () => {
    const gitError = (stderr: string) => async () => {
      throw Object.assign(new Error('fsck'), { code: 4, stderr, stdout: '' });
    };
    const id = 'a'.repeat(40);
    expect(
      await fullMirrorCheck(gitError(`error in commit ${id}: badTimezone: invalid author\n`))
    ).toBeNull();
    await expect(fullMirrorCheck(gitError(`missing blob ${id}\n`))).rejects.toThrow(
      MirrorDamagedError
    );
  });

  test('a check that runs out of time warns instead of failing the run', async () => {
    const slow = async () => {
      throw Object.assign(new Error('timed out'), { gitTimedOut: true });
    };
    expect(await fullMirrorCheck(slow)).toContain('WARNING');
    expect(await assertMirrorConnected(slow)).toContain('WARNING');
  });
});

describe('what a mirror contains', () => {
  test('LFS and submodules are called out in the log', async () => {
    const root = makeTempDir('lb-git-lfs-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'x\n');
    const cacheDir = path.join(root, 'cache');
    const log = async (cache: string | null) =>
      (await packGitMirror(packOptions(upstream.url, cache))).mirrorLog;
    commitFile(upstream.url, '.gitattributes', '# *.bin filter=lfs\n*.txt text\n');
    expect(await log(cacheDir)).not.toContain('WARNING');
    mkdirSync(path.join(upstream.url, 'media'));
    commitFile(upstream.url, 'media/.gitattributes', '*.bin filter=lfs diff=lfs -text\n');
    commitFile(upstream.url, '.gitmodules', '[submodule "s"]\n\tpath = s\n\turl = ../s\n');
    for (const cache of [cacheDir, null]) {
      const text = await log(cache);
      expect(text).toContain('Git LFS');
      expect(text).toContain('submodules');
    }
  });

  test('HEAD follows a renamed default branch', async () => {
    const root = makeTempDir('lb-git-head-');
    const upstream = initUpstream(path.join(root, 'upstream'), 'x\n');
    const cacheDir = path.join(root, 'cache');
    await packGitMirror(packOptions(upstream.url, cacheDir));
    runGit(upstream.url, ['branch', '-m', 'renamed']);
    const packed = await packGitMirror(packOptions(upstream.url, cacheDir));
    expect(packed.mirrorLog).toContain('Default branch is now renamed');
    const mirror = mirrorDirFor(cacheDir, upstream.url);
    expect(runGit(null, ['--git-dir', mirror, 'symbolic-ref', 'HEAD'])).toBe('refs/heads/renamed');
  });

  test('an empty or emptied remote fails with a clear message', async () => {
    const root = makeTempDir('lb-git-empty-');
    const empty = path.join(root, 'empty');
    runGit(null, ['init', '--quiet', empty]);
    for (const cacheDir of [path.join(root, 'cache'), null]) {
      await expect(packGitMirror(packOptions(empty, cacheDir))).rejects.toThrow(/has no refs/);
    }
    const upstream = initUpstream(path.join(root, 'upstream'), 'x\n');
    await packGitMirror(packOptions(upstream.url, path.join(root, 'cache')));
    runGit(upstream.url, ['update-ref', '-d', 'HEAD']);
    await expect(
      packGitMirror(packOptions(upstream.url, path.join(root, 'cache')))
    ).rejects.toThrow(/has no refs/);
  });
});
