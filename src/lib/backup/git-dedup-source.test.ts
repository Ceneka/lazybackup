import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'child_process';
import fs from 'fs/promises';
import { appendFileSync, createReadStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { readDedupCatalog } from '@/lib/dedup/catalog';
import { CHUNKER_TAR_MEMBER_V1 } from '@/lib/dedup/chunker';
import { landChunkedArtifact, type MemberItem } from '@/lib/dedup/land';
import { chunkManifestName, parseChunkManifest } from '@/lib/dedup/manifest';
import { materializeChunkedArtifact } from '@/lib/dedup/materialize';
import { createLocalChunkStore, type LocalChunkStore } from '@/lib/dedup/store';
import { gitMirrorCacheKey, type ParsedGitUrl } from '@/lib/git/mirror';
import { withoutRepoGitEnv } from '@/lib/git/ssh-env';
import { scanPathRestoreArchive } from './path-stream-restore';
import type { DedupLandingMembersFactory } from './dedup-landing';
import { landGitMirrorDedup, type GitDedupLandInput } from './git-dedup-source';
import { createIncrementalPathProducer } from './incremental-dedup-path';
import { createLocalPathSourceAdapter } from './incremental-path-source';

// Real git processes: give loaded CI hosts room beyond the 5 s default.
setDefaultTimeout(60_000);

function localParseUrl(url: string): ParsedGitUrl {
  // parseGitUrl rejects local paths on purpose; local remotes exercise real git.
  return { scheme: 'https', host: 'local', port: 443, url };
}

function git(cwd: string | null, args: string[]): string {
  return execFileSync('git', args, {
    ...(cwd ? { cwd } : {}),
    // Never inherit GIT_DIR & co. (set inside git hooks such as pre-push).
    env: withoutRepoGitEnv(process.env),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function commit(work: string, name: string, content: string): void {
  writeFileSync(path.join(work, name), content);
  git(work, ['add', name]);
  git(work, ['commit', '--quiet', '-m', `update ${name}`]);
}

/** Bare upstream with several commits, fully packed, plus a work clone to push from. */
function makeUpstream(root: string): { work: string; bare: string } {
  const work = path.join(root, 'work');
  mkdirSync(work, { recursive: true });
  git(work, ['init', '--quiet', '-b', 'main']);
  git(work, ['config', 'user.email', 'test@example.com']);
  git(work, ['config', 'user.name', 'Test']);
  for (let i = 0; i < 5; i += 1) {
    commit(work, `file-${i}.txt`, `content ${i}\n`.repeat(200 + i * 50));
  }
  git(work, ['tag', 'v1']);
  git(work, ['branch', 'feature']);
  const bare = path.join(root, 'upstream.git');
  git(null, ['clone', '--quiet', '--bare', work, bare]);
  git(bare, ['repack', '-a', '-d', '-q']);
  git(work, ['remote', 'add', 'origin', bare]);
  return { work, bare };
}

function refs(gitDir: string): string {
  return git(null, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname) %(objectname)']);
}

function parseCounts(log: string): { fetched: number; reused: number; listed: number } {
  const match = /Incremental source: (\d+) entries listed, (\d+) files fetched \([^)]*\), (\d+) reused from catalog/.exec(log);
  if (!match) throw new Error(`no incremental summary in log:\n${log}`);
  return { listed: Number(match[1]), fetched: Number(match[2]), reused: Number(match[3]) };
}

type Env = {
  root: string;
  store: LocalChunkStore;
  cacheDir: string;
  catalogDir: string;
};

function makeEnv(): Env {
  const root = makeTempDir('lazybackup-git-dedup-test-');
  return {
    root,
    store: createLocalChunkStore({ baseDir: path.join(root, 'dest') }),
    cacheDir: path.join(root, 'mirror-cache'),
    catalogDir: path.join(root, 'catalog'),
  };
}

async function landMembers(store: LocalChunkStore, input: GitDedupLandInput) {
  if (input.kind !== 'members') throw new Error(`unexpected ${input.kind} input`);
  const member = input.members({ keyFingerprint: 'plain', encrypted: false });
  return landChunkedArtifact({
    input: { kind: 'members', produce: member.produce, extraLog: member.extraLog },
    archiveName: input.archiveName,
    store,
    manifestRelPath: chunkManifestName(input.archiveName),
    encryption: null,
  });
}

async function backup(
  env: Env,
  url: string,
  beforeLand?: (input: GitDedupLandInput) => Promise<void> | void
) {
  return landGitMirrorDedup({
    url,
    archiveBaseName: 'my-repo',
    configId: 'cfg-git',
    destinationKey: `local:${path.join(env.root, 'dest')}`,
    mirrorCacheDir: env.cacheDir,
    parseUrl: localParseUrl,
    catalog: { catalogDir: env.catalogDir },
    land: async (input) => {
      await beforeLand?.(input);
      return landMembers(env.store, input);
    },
  });
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      out.push(full);
      if (entry.isDirectory()) await walk(full);
    }
  };
  await walk(dir);
  return out;
}

describe('deduplicated Git mirror backups (tar members, no staged archive)', () => {
  test('lands, restores with the Git unpack steps, and reuses unchanged files on the next run', async () => {
    const env = makeEnv();
    const { work, bare } = makeUpstream(env.root);

    // Point os.tmpdir() at an empty dir to prove no archive is staged there.
    const tmpProbe = makeTempDir('lazybackup-git-dedup-tmp-');
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = tmpProbe;
    let first: Awaited<ReturnType<typeof backup>>;
    try {
      first = await backup(env, bare);
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
    }
    const leftovers = await listFilesRecursive(tmpProbe);
    expect(leftovers.filter((file) => /\.tar(\.gz)?$/.test(file))).toEqual([]);
    expect(leftovers.filter((file) => path.basename(file).startsWith('lazybackup-git-'))).toEqual([]);

    expect(first.incremental).toBe(true);
    expect(first.archiveName).toBe('my-repo.tar.gz');
    expect(first.logLines).toEqual([]);
    expect(first.refCount).toBeGreaterThanOrEqual(3);
    const manifest1 = parseChunkManifest(first.landed.manifestBytes);
    expect(manifest1.archive).toBe('my-repo.tar.gz');
    expect(manifest1.chunker.algorithm).toBe(CHUNKER_TAR_MEMBER_V1.algorithm);
    const counts1 = parseCounts(first.landed.log);
    expect(counts1.fetched).toBeGreaterThan(0);
    expect(counts1.reused).toBe(0);

    const catalog = await readDedupCatalog('cfg-git', { catalogDir: env.catalogDir });
    expect(catalog.status).toBe('ok');
    if (catalog.status === 'ok') {
      expect(catalog.catalog.sourceKind).toBe('git');
      expect(catalog.catalog.rootName).toBe('mirror.git');
      expect(catalog.catalog.sourcePath).toBe(
        path.join(env.cacheDir, gitMirrorCacheKey(bare), 'mirror.git')
      );
    }

    // Restore exactly like restoreGitRepoBackup: materialize → safe-tar check → tar -xzf.
    const restore = async (manifestBytes: Uint8Array, label: string): Promise<string> => {
      const manifest = parseChunkManifest(manifestBytes);
      const out = await materializeChunkedArtifact({
        store: env.store,
        manifestRelPath: chunkManifestName(manifest.archive),
        outputDir: path.join(env.root, `materialized-${label}`),
      });
      await scanPathRestoreArchive(createReadStream(out.localPath), { allowExternalSymlinks: false });
      const dest = path.join(env.root, `restored-${label}`);
      mkdirSync(dest, { recursive: true });
      execFileSync('tar', ['-xzf', out.localPath, '-C', dest]);
      const restored = path.join(dest, 'mirror.git');
      git(null, ['--git-dir', restored, 'fsck', '--full', '--no-progress']);
      return restored;
    };
    const restored1 = await restore(first.landed.manifestBytes, '1');
    expect(refs(restored1)).toBe(refs(bare));

    // One more commit upstream: most of the mirror (old pack) is reused.
    commit(work, 'next.txt', 'one more commit\n');
    git(work, ['push', '--quiet', 'origin', 'main']);
    const second = await backup(env, bare);
    expect(second.incremental).toBe(true);
    const counts2 = parseCounts(second.landed.log);
    expect(counts2.reused).toBeGreaterThan(counts2.fetched);
    expect(counts2.fetched).toBeGreaterThan(0);
    expect(second.mirrorLog).toContain('incremental fetch');
    const restored2 = await restore(second.landed.manifestBytes, '2');
    expect(refs(restored2)).toBe(refs(bare));
    expect(refs(restored2)).not.toBe(refs(restored1));
  });

  test('a mirror file that vanishes while the backup reads it fails the run', async () => {
    const env = makeEnv();
    const { bare } = makeUpstream(env.root);
    const mirrorDir = path.join(env.cacheDir, gitMirrorCacheKey(bare), 'mirror.git');
    await expect(
      backup(env, bare, async () => {
        // Listing already happened; remove a file before it is fetched.
        await fs.rm(path.join(mirrorDir, 'HEAD'));
      })
    ).rejects.toThrow(
      'Git mirror changed while it was being backed up: Source file vanished before it could be read: HEAD'
    );
    const catalog = await readDedupCatalog('cfg-git', { catalogDir: env.catalogDir });
    expect(catalog.status).toBe('missing');
  });
});

describe('strict incremental local source', () => {
  async function runStrict(
    root: string,
    mutate: { beforeFetch?: () => void; afterFirstChunk?: () => void }
  ) {
    const src = path.join(root, 'src');
    const adapter = createLocalPathSourceAdapter({ rootPath: src, strict: true });
    const listing = await adapter.list({ excludePatterns: [] });
    mutate.beforeFetch?.();
    const producer = createIncrementalPathProducer({
      configId: 'cfg-strict',
      rootName: 'src',
      destinationKey: 'local:/dest',
      adapter,
      listing,
      excludePatterns: [],
      sourceKind: 'git',
      sourcePath: src,
      catalog: { catalogDir: path.join(root, 'catalog') },
      strict: true,
    });
    const factory: DedupLandingMembersFactory = producer.factory;
    const member = factory({ keyFingerprint: 'plain', encrypted: false });
    let triggered = false;
    // Wrap each member's bytes so a mutation can happen mid-read.
    const produce = async function* (ctx: Parameters<typeof member.produce>[0]) {
      for await (const item of await member.produce(ctx)) {
        if (item.kind !== 'bytes' || !mutate.afterFirstChunk) {
          yield item;
          continue;
        }
        const inner = item.data;
        const wrapped: MemberItem = {
          ...item,
          data: (async function* () {
            let seen = 0;
            for await (const piece of inner) {
              seen += piece.length;
              yield piece;
              if (!triggered && seen > 300 * 1024) {
                triggered = true;
                mutate.afterFirstChunk!();
              }
            }
          })(),
        };
        yield wrapped;
      }
    };
    const store = createLocalChunkStore({ baseDir: path.join(root, 'dest') });
    await landChunkedArtifact({
      input: { kind: 'members', produce, extraLog: member.extraLog },
      archiveName: 'src.tar.gz',
      store,
      manifestRelPath: chunkManifestName('src.tar.gz'),
      encryption: null,
    });
    return producer.commitCatalog();
  }

  function seed(root: string): string {
    const src = path.join(root, 'src');
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, 'a.txt'), 'alpha');
    writeFileSync(path.join(src, 'big.bin'), Buffer.alloc(1024 * 1024, 7));
    return src;
  }

  test('a file that grows while being read fails instead of being truncated', async () => {
    const root = makeTempDir('lazybackup-strict-');
    const src = seed(root);
    await expect(
      runStrict(root, {
        afterFirstChunk: () => appendFileSync(path.join(src, 'big.bin'), Buffer.alloc(10, 1)),
      })
    ).rejects.toThrow('Source file changed while being read: big.bin');
  });

  test('a file that shrinks while being read fails instead of being zero-padded', async () => {
    const root = makeTempDir('lazybackup-strict-');
    const src = seed(root);
    await expect(
      runStrict(root, {
        afterFirstChunk: () => execFileSync('truncate', ['-s', '1000', path.join(src, 'big.bin')]),
      })
    ).rejects.toThrow('Source file changed while being read: big.bin');
  });

  test('a same-size in-place rewrite during the read fails', async () => {
    const root = makeTempDir('lazybackup-strict-');
    const src = seed(root);
    await expect(
      runStrict(root, {
        afterFirstChunk: () => writeFileSync(path.join(src, 'big.bin'), Buffer.alloc(1024 * 1024, 9)),
      })
    ).rejects.toThrow('Source file changed while being read: big.bin');
  });

  test('a file changed or removed after listing fails', async () => {
    const changedRoot = makeTempDir('lazybackup-strict-');
    const changedSrc = seed(changedRoot);
    await expect(
      runStrict(changedRoot, {
        beforeFetch: () => writeFileSync(path.join(changedSrc, 'a.txt'), 'alpha-changed'),
      })
    ).rejects.toThrow('Incremental source (strict): a.txt changed after it was listed');

    const goneRoot = makeTempDir('lazybackup-strict-');
    const goneSrc = seed(goneRoot);
    await expect(
      runStrict(goneRoot, { beforeFetch: () => rmSync(path.join(goneSrc, 'a.txt')) })
    ).rejects.toThrow('Source file vanished before it could be read: a.txt');
  });

  test('an unchanged source lands normally in strict mode', async () => {
    const root = makeTempDir('lazybackup-strict-');
    seed(root);
    expect(await runStrict(root, {})).toBeNull();
  });
});
