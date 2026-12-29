import { afterAll, afterEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs/promises';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { withoutRepoGitEnv } from '@/lib/git/ssh-env';
import { removeLocalRestoreTemps } from './path-stream-restore';
import { buildRemoteGitMirrorRestoreCommands, GIT_MIRROR_TEMP_PREFIX } from './git-mirror-restore';

setDefaultTimeout(60_000);
process.env.NEXT_RUNTIME = 'nodejs';

type Row = Record<string, unknown> | null;
let historyFixture: Row = null;

mock.module('@/lib/db', () => ({
  db: {
    query: {
      backupHistory: {
        findFirst: async () => historyFixture,
        findMany: async () => [],
      },
      peerDeletes: { findFirst: async () => null },
      servers: { findFirst: async () => null },
      s3Profiles: { findFirst: async () => null },
      peers: { findFirst: async () => null },
    },
  },
}));

const indexModule = await import(`./index.ts?real=${Date.now()}`);
const { restoreGitRepoBackup, restoreTransportDeps } = indexModule;

afterAll(async () => {
  mock.restore();
  const freshDb = await import(`../db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
});

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(args: string[], cwd?: string): string {
  return execFileSync('git', args, {
    ...(cwd ? { cwd } : {}),
    env: withoutRepoGitEnv(process.env),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function refs(gitDir: string): string {
  return git(['--git-dir', gitDir, 'for-each-ref', '--format=%(refname) %(objectname)'])
    .split('\n')
    .filter(Boolean)
    .sort()
    .join('\n');
}

function fsck(gitDir: string): void {
  git(['--git-dir', gitDir, 'fsck', '--no-progress', '--strict']);
}

function archiveMirror(mirrorDir: string, archivePath: string): void {
  execFileSync('tar', ['-czf', archivePath, '-C', path.dirname(mirrorDir), path.basename(mirrorDir)], {
    env: withoutRepoGitEnv(process.env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitHistory(artifactPath: string, extra: Record<string, unknown> = {}): Row {
  return {
    id: 'h-git-replace',
    status: 'success',
    artifactPath,
    ...extra,
    backupConfig: {
      sourceType: 'git_repo',
      sourceKind: 'git',
      sourcePath: 'https://example.com/repo.git',
      destinationKind: 'local',
      ...(extra.backupConfig as Record<string, unknown> | undefined),
    },
  };
}

type GitFixture = {
  bare: string;
  work: string;
  mirrors: string[];
  archives: string[];
  refs: string[];
};

/**
 * Upstream bare repository plus two mirror archives: run1 has main only
 * (packed refs); run2 adds a branch and an annotated tag as loose refs, which
 * would survive an extract-over-existing restore.
 */
async function makeTwoRunFixture(root: string): Promise<GitFixture> {
  const work = path.join(root, 'work');
  mkdirSync(work, { recursive: true });
  git(['init', '--quiet', '-b', 'main'], work);
  git(['config', 'user.email', 'test@example.com'], work);
  git(['config', 'user.name', 'Test'], work);
  writeFileSync(path.join(work, 'a.txt'), 'one\n');
  git(['add', 'a.txt'], work);
  git(['commit', '--quiet', '-m', 'first'], work);
  const bare = path.join(root, 'upstream.git');
  git(['init', '--quiet', '--bare', '-b', 'main', bare]);
  git(['remote', 'add', 'origin', bare], work);
  git(['push', '--quiet', 'origin', 'main'], work);

  const mirror1 = path.join(root, 'run1', 'mirror.git');
  mkdirSync(path.dirname(mirror1), { recursive: true });
  git(['clone', '--quiet', '--mirror', bare, mirror1]);
  git(['--git-dir', mirror1, 'pack-refs', '--all']);
  // Make sure run1 stores its ref only in packed-refs.
  rmSync(path.join(mirror1, 'refs', 'heads', 'main'), { force: true });
  const archive1 = path.join(root, 'run1.tar.gz');
  archiveMirror(mirror1, archive1);
  const refs1 = refs(mirror1);

  writeFileSync(path.join(work, 'b.txt'), 'two\n');
  git(['add', 'b.txt'], work);
  git(['commit', '--quiet', '-m', 'second'], work);
  git(['checkout', '--quiet', '-b', 'extra'], work);
  writeFileSync(path.join(work, 'e.txt'), 'extra\n');
  git(['add', 'e.txt'], work);
  git(['commit', '--quiet', '-m', 'extra'], work);
  git(['tag', '-a', 'v2', '-m', 'v2'], work);
  git(['checkout', '--quiet', 'main'], work);
  git(['push', '--quiet', 'origin', 'main', 'extra'], work);
  git(['push', '--quiet', 'origin', '--tags'], work);

  const mirror2 = path.join(root, 'run2', 'mirror.git');
  mkdirSync(path.dirname(mirror2), { recursive: true });
  git(['clone', '--quiet', '--mirror', bare, mirror2]);
  const extra2 = git(['rev-parse', 'refs/heads/extra'], bare);
  const tag2 = git(['rev-parse', 'refs/tags/v2'], bare);
  // Force run2's extra refs/tag to be loose (leftovers if extracted over run1).
  for (const [ref, sha] of [
    ['refs/heads/extra', extra2],
    ['refs/tags/v2', tag2],
  ] as const) {
    const refFile = path.join(mirror2, ref);
    mkdirSync(path.dirname(refFile), { recursive: true });
    writeFileSync(refFile, `${sha}\n`);
  }
  const archive2 = path.join(root, 'run2.tar.gz');
  archiveMirror(mirror2, archive2);
  const refs2 = refs(mirror2);

  return {
    bare,
    work,
    mirrors: [mirror1, mirror2],
    archives: [archive1, archive2],
    refs: [refs1, refs2],
  };
}

async function restoreLocal(archivePath: string, target: string): Promise<{ log: string; targetPath: string }> {
  historyFixture = gitHistory(archivePath);
  return restoreGitRepoBackup('h-git-replace', { confirm: true, targetPath: target });
}

async function landDedupGitArchive(archive: string, destDir: string) {
  const { landChunkedArtifact, createLocalChunkStore, chunkManifestName } = await import('@/lib/dedup');
  const landed = await landChunkedArtifact({
    localFilePath: archive,
    archiveName: 'mirror.tar.gz',
    store: createLocalChunkStore({ baseDir: destDir }),
    manifestRelPath: chunkManifestName('mirror.tar.gz'),
    encryption: null,
  });
  return {
    artifactPath: path.join(destDir, landed.manifestRelPath),
    artifactSha256: landed.manifestSha256,
  };
}

async function withStaging<T>(value: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.DEDUP_ARCHIVE_STAGING;
  process.env.DEDUP_ARCHIVE_STAGING = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.DEDUP_ARCHIVE_STAGING;
    else process.env.DEDUP_ARCHIVE_STAGING = previous;
  }
}

async function tempEntries(target: string): Promise<string[]> {
  return (await fs.readdir(target)).filter((name) => name.startsWith(GIT_MIRROR_TEMP_PREFIX));
}

describe('local Git mirror restore replaces safely', () => {
  test('restoring run2 then run1 gives run1 refs, drops extra refs/tags, keeps sibling files', async () => {
    const root = makeTempDir('lbtest-git-replace-local-');
    const fixture = await makeTwoRunFixture(root);
    const target = path.join(root, "restore with 'quote'");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'keep.txt'), 'untouched\n');
    await fs.mkdir(path.join(target, '.hidden'));
    await fs.writeFile(path.join(target, '.hidden', 'nested.txt'), 'still here\n');

    const first = await restoreLocal(fixture.archives[1]!, target);
    expect(first.log).not.toContain('Replaced existing Git mirror');
    expect(refs(path.join(target, 'mirror.git'))).toBe(fixture.refs[1]);
    fsck(path.join(target, 'mirror.git'));

    const second = await restoreLocal(fixture.archives[0]!, target);
    expect(second.log).toContain(`Replaced existing Git mirror at ${path.join(target, 'mirror.git')}`);
    expect(second.log.split('\n').filter((line) => line.includes('Replaced existing Git mirror'))).toHaveLength(1);
    expect(refs(path.join(target, 'mirror.git'))).toBe(fixture.refs[0]);
    expect(refs(path.join(target, 'mirror.git'))).not.toContain('refs/heads/extra');
    expect(refs(path.join(target, 'mirror.git'))).not.toContain('refs/tags/v2');
    fsck(path.join(target, 'mirror.git'));
    expect(await fs.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('untouched\n');
    expect(await fs.readFile(path.join(target, '.hidden', 'nested.txt'), 'utf8')).toBe('still here\n');
    expect(await tempEntries(target)).toEqual([]);
  });

  test('a failure mid-extraction leaves the previous mirror intact, cleans temp and says unchanged', async () => {
    const root = makeTempDir('lbtest-git-replace-fail-');
    const fixture = await makeTwoRunFixture(root);
    const target = path.join(root, 'dest');
    await restoreLocal(fixture.archives[1]!, target);
    const before = refs(path.join(target, 'mirror.git'));
    expect(before).toBe(fixture.refs[1]);
    const store = path.join(root, 'store');
    const landed = await landDedupGitArchive(fixture.archives[0]!, store);
    historyFixture = gitHistory(landed.artifactPath, {
      artifactSha256: landed.artifactSha256,
      backupConfig: { destinationPath: store, enableDedup: true },
    });

    const original = restoreTransportDeps.streamFileToCommandInput;
    restoreTransportDeps.streamFileToCommandInput = async () => {
      throw new Error('disk full while extracting');
    };
    try {
      let message = '';
      await withStaging('stream', async () => {
        try {
          await restoreGitRepoBackup('h-git-replace', { confirm: true, targetPath: target });
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
      });
      expect(message).toContain('unchanged');
      expect(message).not.toContain('partially restored');
      expect(message).toContain('disk full while extracting');
    } finally {
      restoreTransportDeps.streamFileToCommandInput = original;
    }
    expect(refs(path.join(target, 'mirror.git'))).toBe(before);
    fsck(path.join(target, 'mirror.git'));
    expect(await tempEntries(target)).toEqual([]);
  });

  test('refuses a non-bare directory, symlink or file at mirror.git before writing; accepts an empty dir', async () => {
    const root = makeTempDir('lbtest-git-replace-refuse-');
    const fixture = await makeTwoRunFixture(root);

    // Non-bare non-empty directory.
    const nonBare = path.join(root, 'non-bare');
    await fs.mkdir(path.join(nonBare, 'mirror.git'), { recursive: true });
    await fs.writeFile(path.join(nonBare, 'mirror.git', 'notes.txt'), 'keep me\n');
    await fs.writeFile(path.join(nonBare, 'sibling.txt'), 'sibling\n');
    await expect(restoreLocal(fixture.archives[0]!, nonBare)).rejects.toThrow(
      /Refusing to restore Git mirror .*does not look like a bare Git repository/
    );
    expect(await fs.readFile(path.join(nonBare, 'mirror.git', 'notes.txt'), 'utf8')).toBe('keep me\n');
    expect((await fs.readdir(nonBare)).sort()).toEqual(['mirror.git', 'sibling.txt']);

    // Symlink at mirror.git.
    const linkTarget = path.join(root, 'linked-repo');
    await fs.mkdir(linkTarget, { recursive: true });
    await fs.writeFile(path.join(linkTarget, 'sentinel.txt'), 'pointed to\n');
    const withLink = path.join(root, 'with-link');
    await fs.mkdir(withLink, { recursive: true });
    await fs.symlink(linkTarget, path.join(withLink, 'mirror.git'));
    await expect(restoreLocal(fixture.archives[0]!, withLink)).rejects.toThrow(
      /Refusing to restore Git mirror .*symbolic link/
    );
    expect((await fs.lstat(path.join(withLink, 'mirror.git'))).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(linkTarget, 'sentinel.txt'), 'utf8')).toBe('pointed to\n');

    // File at mirror.git.
    const withFile = path.join(root, 'with-file');
    await fs.mkdir(withFile, { recursive: true });
    await fs.writeFile(path.join(withFile, 'mirror.git'), 'not a dir\n');
    await expect(restoreLocal(fixture.archives[0]!, withFile)).rejects.toThrow(
      /Refusing to restore Git mirror .*exists and is not a directory/
    );
    expect(await fs.readFile(path.join(withFile, 'mirror.git'), 'utf8')).toBe('not a dir\n');
    expect(await fs.readdir(withFile)).toEqual(['mirror.git']);

    // Empty directory is accepted and replaced.
    const emptyDir = path.join(root, 'empty-dir');
    await fs.mkdir(path.join(emptyDir, 'mirror.git'), { recursive: true });
    const result = await restoreLocal(fixture.archives[0]!, emptyDir);
    expect(result.log).toContain('Replaced existing Git mirror at');
    expect(refs(path.join(emptyDir, 'mirror.git'))).toBe(fixture.refs[0]);
    fsck(path.join(emptyDir, 'mirror.git'));
    expect(await tempEntries(emptyDir)).toEqual([]);
  });

  test('removeLocalRestoreTemps removes orphan git temp dirs inside the target and nothing else', async () => {
    const root = makeTempDir('lbtest-git-temp-sweep-');
    const target = path.join(root, 'site');
    await fs.mkdir(path.join(target, 'mirror.git'), { recursive: true });
    await fs.writeFile(path.join(target, 'keep.txt'), 'keep\n');
    const orphan = path.join(target, `${GIT_MIRROR_TEMP_PREFIX}Ab12Cd`);
    await fs.mkdir(path.join(orphan, 'mirror.git'), { recursive: true });
    const unrelated = path.join(target, '.other.lazybackup-restore-Ab12Cd');
    await fs.mkdir(unrelated);
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    const link = path.join(target, `${GIT_MIRROR_TEMP_PREFIX}Zz99Zz`);
    await fs.symlink(outside, link);
    const notSuffix = path.join(target, `${GIT_MIRROR_TEMP_PREFIX}notours`);
    await fs.mkdir(notSuffix);

    const removed = await removeLocalRestoreTemps(target);
    expect(removed).toBe(1);
    expect(await fs.readdir(target)).toContain('keep.txt');
    expect(await fs.readdir(target)).toContain('mirror.git');
    expect(await fs.readdir(target)).toContain('.other.lazybackup-restore-Ab12Cd');
    expect(await fs.readdir(target)).toContain(`${GIT_MIRROR_TEMP_PREFIX}notours`);
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  test('cleanup after a kill between the two renames puts the old mirror back', async () => {
    const target = makeTempDir('lbtest-git-temp-killed-');
    const temp = path.join(target, `${GIT_MIRROR_TEMP_PREFIX}Ab12Cd`);
    await fs.mkdir(path.join(temp, 'mirror.git'), { recursive: true });
    await fs.mkdir(path.join(temp, '.previous', 'mirror.git'), { recursive: true });
    await fs.writeFile(path.join(temp, '.previous', 'mirror.git', 'HEAD'), 'old');

    expect(await removeLocalRestoreTemps(target)).toBe(1);
    expect(await fs.readdir(target)).toEqual(['mirror.git']);
    expect(await fs.readFile(path.join(target, 'mirror.git', 'HEAD'), 'utf8')).toBe('old');
  });
});

function sh(command: string, input?: Buffer) {
  const result = spawnSync('sh', ['-c', command], {
    input,
    env: withoutRepoGitEnv(process.env),
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout.toString('utf8'),
    stderr: result.stderr.toString('utf8'),
  };
}

function parseTmp(stdout: string): string {
  const match = /LB_TMP (.+)/.exec(stdout);
  if (!match) throw new Error(`no LB_TMP in: ${stdout}`);
  return match[1]!.trim();
}

describe('remote Git mirror restore script with real POSIX sh', () => {
  test('commands stay inside the destination (no /tmp) and quote paths', () => {
    const commands = buildRemoteGitMirrorRestoreCommands("/srv/restore with 'q'", 'mirror.git');
    for (const command of [
      commands.prepare,
      commands.extract('/srv/restore with \'q\'/.mirror.git.lazybackup-restore-AbC123'),
      commands.commit('/srv/restore with \'q\'/.mirror.git.lazybackup-restore-AbC123'),
      commands.cleanup('/srv/restore with \'q\'/.mirror.git.lazybackup-restore-AbC123'),
    ]) {
      expect(command).not.toContain('/tmp');
    }
    expect(commands.prepare).toContain("mktemp -d '/srv/restore with '\\''q'\\'''/'.mirror.git.lazybackup-restore-XXXXXX'");
  });

  test('extracts to a temp dir in the destination, swaps run1 over run2, drops stale refs and preserves siblings', async () => {
    const root = makeTempDir('lbtest-git-remote-sh-');
    const fixture = await makeTwoRunFixture(root);
    const target = path.join(root, "remote dest 'q' space");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'sibling.txt'), 'keep sibling\n');
    const commands = buildRemoteGitMirrorRestoreCommands(target, 'mirror.git');

    const prepare1 = sh(commands.prepare);
    expect(prepare1.status, prepare1.stderr).toBe(0);
    const tmp1 = parseTmp(prepare1.stdout);
    expect(path.dirname(tmp1)).toBe(target);
    expect(path.basename(tmp1)).toMatch(/^\.mirror\.git\.lazybackup-restore-[A-Za-z0-9]{6}$/);
    const extract1 = sh(commands.extract(tmp1), await fs.readFile(fixture.archives[1]!));
    expect(extract1.status, extract1.stderr).toBe(0);
    const commit1 = sh(commands.commit(tmp1));
    expect(commit1.status, commit1.stderr).toBe(0);
    expect(commit1.stdout).not.toContain('LB_REPLACED');
    expect(refs(path.join(target, 'mirror.git'))).toBe(fixture.refs[1]);
    fsck(path.join(target, 'mirror.git'));
    expect(await fs.lstat(tmp1).catch(() => null)).toBeNull();

    const prepare2 = sh(commands.prepare);
    expect(prepare2.status, prepare2.stderr).toBe(0);
    const tmp2 = parseTmp(prepare2.stdout);
    const extract2 = sh(commands.extract(tmp2), await fs.readFile(fixture.archives[0]!));
    expect(extract2.status, extract2.stderr).toBe(0);
    const commit2 = sh(commands.commit(tmp2));
    expect(commit2.status, commit2.stderr).toBe(0);
    expect(commit2.stdout).toContain('LB_REPLACED');
    expect(refs(path.join(target, 'mirror.git'))).toBe(fixture.refs[0]);
    expect(refs(path.join(target, 'mirror.git'))).not.toContain('refs/heads/extra');
    expect(refs(path.join(target, 'mirror.git'))).not.toContain('refs/tags/v2');
    fsck(path.join(target, 'mirror.git'));
    expect(await fs.readFile(path.join(target, 'sibling.txt'), 'utf8')).toBe('keep sibling\n');
    expect(await tempEntries(target)).toEqual([]);
  });

  test('a failed second rename puts the previous mirror back', async () => {
    const root = makeTempDir('lbtest-git-remote-rollback-');
    const fixture = await makeTwoRunFixture(root);
    const target = path.join(root, 'dest');
    await fs.mkdir(target, { recursive: true });
    // Seed the destination with run2's mirror.
    const seed = path.join(root, 'seed');
    await fs.mkdir(seed);
    const seedArchive = fixture.archives[1]!;
    const commandsSeed = buildRemoteGitMirrorRestoreCommands(seed, 'mirror.git');
    const prepareSeed = sh(commandsSeed.prepare);
    const tmpSeed = parseTmp(prepareSeed.stdout);
    expect(sh(commandsSeed.extract(tmpSeed), await fs.readFile(seedArchive)).status).toBe(0);
    expect(sh(commandsSeed.commit(tmpSeed)).status).toBe(0);
    await fs.rename(path.join(seed, 'mirror.git'), path.join(target, 'mirror.git'));
    await fs.rm(seed, { recursive: true, force: true });

    const commands = buildRemoteGitMirrorRestoreCommands(target, 'mirror.git');
    const prepare = sh(commands.prepare);
    expect(prepare.status, prepare.stderr).toBe(0);
    const tmp = parseTmp(prepare.stdout);
    // Do not extract mirror.git: the second rename must fail and roll back.
    const commit = sh(commands.commit(tmp));
    expect(commit.status).toBe(5);
    expect(commit.stdout).toContain('LB_COMMIT_ROLLED_BACK');
    expect(refs(path.join(target, 'mirror.git'))).toBe(fixture.refs[1]);
    fsck(path.join(target, 'mirror.git'));
    expect(await tempEntries(target)).toEqual([]);
  });

  test('prepare refuses a symlink, file or non-bare mirror and accepts an empty dir', async () => {
    const root = makeTempDir('lbtest-git-remote-refuse-');
    const fixture = await makeTwoRunFixture(root);
    const commandsFor = (target: string) => buildRemoteGitMirrorRestoreCommands(target, 'mirror.git');

    const linked = path.join(root, 'linked');
    await fs.mkdir(path.join(linked, 'mirror.git'), { recursive: true });
    const withLink = path.join(root, 'with-link');
    await fs.mkdir(withLink, { recursive: true });
    await fs.symlink(path.join(linked, 'mirror.git'), path.join(withLink, 'mirror.git'));
    const linkPrep = sh(commandsFor(withLink).prepare);
    expect(linkPrep.status).toBe(0);
    expect(linkPrep.stdout).toContain('LB_MIRROR_SYMLINK');
    expect(await tempEntries(withLink)).toEqual([]);
    expect((await fs.lstat(path.join(withLink, 'mirror.git'))).isSymbolicLink()).toBe(true);

    const withFile = path.join(root, 'with-file');
    await fs.mkdir(withFile, { recursive: true });
    await fs.writeFile(path.join(withFile, 'mirror.git'), 'x');
    const filePrep = sh(commandsFor(withFile).prepare);
    expect(filePrep.status).toBe(0);
    expect(filePrep.stdout).toContain('LB_MIRROR_NOT_DIR');
    expect(await tempEntries(withFile)).toEqual([]);

    const nonBare = path.join(root, 'non-bare');
    await fs.mkdir(path.join(nonBare, 'mirror.git'), { recursive: true });
    await fs.writeFile(path.join(nonBare, 'mirror.git', 'notes'), 'n');
    const barePrep = sh(commandsFor(nonBare).prepare);
    expect(barePrep.status).toBe(0);
    expect(barePrep.stdout).toContain('LB_MIRROR_NOT_BARE');
    expect(await tempEntries(nonBare)).toEqual([]);

    const empty = path.join(root, 'empty');
    await fs.mkdir(path.join(empty, 'mirror.git'), { recursive: true });
    const emptyCommands = commandsFor(empty);
    const emptyPrep = sh(emptyCommands.prepare);
    expect(emptyPrep.status).toBe(0);
    const tmp = parseTmp(emptyPrep.stdout);
    expect(path.dirname(tmp)).toBe(empty);
    expect(sh(emptyCommands.extract(tmp), await fs.readFile(fixture.archives[0]!)).status).toBe(0);
    const commit = sh(emptyCommands.commit(tmp));
    expect(commit.status, commit.stderr).toBe(0);
    expect(commit.stdout).toContain('LB_REPLACED');
    expect(refs(path.join(empty, 'mirror.git'))).toBe(fixture.refs[0]);
    expect(await tempEntries(empty)).toEqual([]);

    // cleanup removes a prepared temp dir (error/cancel path).
    const cancelTarget = path.join(root, 'cancel');
    await fs.mkdir(cancelTarget);
    const cancelCommands = commandsFor(cancelTarget);
    const prep = sh(cancelCommands.prepare);
    const cancelTmp = parseTmp(prep.stdout);
    await fs.writeFile(path.join(cancelTmp, 'partial'), 'x');
    expect(sh(cancelCommands.cleanup(cancelTmp)).status).toBe(0);
    expect(await fs.lstat(cancelTmp).catch(() => null)).toBeNull();
    expect(await tempEntries(cancelTarget)).toEqual([]);
  });
});
