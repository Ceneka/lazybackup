/**
 * Two protections of a deduplicated destination:
 * - a manifest is never written when a pack or index it needs has disappeared
 *   while the run was going (a second run's garbage collection, a cleanup);
 * - `lost+found` at the root of a disk does not stop garbage collection, while
 *   any other unreadable folder still does.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { gcChunkStore } from './gc';
import { landChunkedArtifact } from './land';
import { CHUNK_STORE_DIR, chunkManifestName } from './manifest';
import { createLocalChunkStore, type ChunkStore } from './store';
import { createSshChunkStore, type ChunkSshSession } from './store-ssh';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.chmod(path.join(dir, 'dest', 'lost+found'), 0o755).catch(() => {});
    await fs.chmod(path.join(dir, 'dest', 'private'), 0o755).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function noise(seed: number, size: number): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-pack-guard-'));
  tempDirs.push(dir);
  const baseDir = path.join(dir, 'dest');
  const store = createLocalChunkStore({ baseDir });
  const localFilePath = path.join(dir, 'a.gz');
  await fs.writeFile(localFilePath, gzipSync(noise(7, 1024 * 1024), { level: 1 }));
  const land = (target: ChunkStore, version: string) =>
    landChunkedArtifact({
      archiveName: 'a.gz',
      store: target,
      manifestRelPath: `${version}/${chunkManifestName('a.gz')}`,
      encryption: null,
      localFilePath,
      packTargetBytes: 400_000,
    });
  return { baseDir, store, land };
}

/** The store, with `folder` losing one file just before the final check. */
function losingStore(inner: ChunkStore, baseDir: string, folder: 'packs' | 'index') {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'readIndex') {
        // Landing has read every index: everything after is "hours later".
        return async (name: string, signal?: AbortSignal) => {
          const bytes = await target.readIndex(name, signal);
          const root = path.join(baseDir, CHUNK_STORE_DIR, folder);
          const [first] = (await fs.readdir(root)).sort();
          if (first && name.startsWith(first.slice(0, 64))) {
            await fs.rm(path.join(root, first));
          }
          return bytes;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('packs are checked again before the manifest', () => {
  for (const folder of ['packs', 'index'] as const) {
    test(`a reused pack whose ${folder} file disappeared fails the run without a manifest`, async () => {
      const { baseDir, store, land } = await fixture();
      await land(store, 'v1');
      // The second run plans to reuse every pack of the first.
      await expect(land(losingStore(store, baseDir, folder), 'v2')).rejects.toThrow(
        /disappeared from .* while it was running/
      );
      expect(await store.listManifests()).toEqual([`v1/${chunkManifestName('a.gz')}`]);
    });
  }

  test('an untouched store lands as before', async () => {
    const { store, land } = await fixture();
    await land(store, 'v1');
    expect((await land(store, 'v2')).stats.newChunks).toBe(0);
  });
});

/** Runs the store's remote commands in a local shell. */
const localShell: ChunkSshSession = {
  execCommand: (command) =>
    new Promise((resolve, reject) => {
      const child = spawn('sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    }),
};

// Root reads any folder, so permissions prove nothing there.
const asUser = process.getuid?.() === 0 ? test.skip : test;

describe('lost+found at the destination root', () => {
  asUser('does not stop garbage collection', async () => {
    const { baseDir, store, land } = await fixture();
    await land(store, 'v1');
    await fs.mkdir(path.join(baseDir, 'lost+found'), { mode: 0o000 });
    expect((await gcChunkStore({ store })).skipped).toBeFalsy();

    const ssh = createSshChunkStore({ session: localShell, basePath: baseDir });
    const manifest = `v1/${chunkManifestName('a.gz')}`;
    expect(await ssh.listManifests()).toEqual([manifest]);
    expect((await ssh.listManifestInfos()).map((info) => info.name)).toEqual([manifest]);
  });

  asUser('any other unreadable folder still stops it', async () => {
    const { baseDir, store, land } = await fixture();
    await land(store, 'v1');
    await fs.mkdir(path.join(baseDir, 'private'), { mode: 0o000 });
    const result = await gcChunkStore({ store });
    expect(result.skipped).toBe(true);

    const ssh = createSshChunkStore({ session: localShell, basePath: baseDir });
    await expect(ssh.listManifests()).rejects.toThrow(/list chunk manifests/);
  });

  test('is skipped by exact name only', async () => {
    const { baseDir, store } = await fixture();
    const name = chunkManifestName('a.gz');
    for (const folder of ['lost+found', 'lost+found-2', 'Lost+Found']) {
      await fs.mkdir(path.join(baseDir, folder), { recursive: true });
      await fs.writeFile(path.join(baseDir, folder, name), '{}');
    }
    const expected = [`Lost+Found/${name}`, `lost+found-2/${name}`].sort();
    expect((await store.listManifests()).slice().sort()).toEqual(expected);
    const ssh = createSshChunkStore({ session: localShell, basePath: baseDir });
    expect((await ssh.listManifests()).slice().sort()).toEqual(expected);
  });
});
