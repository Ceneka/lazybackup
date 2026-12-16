import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync, gunzipSync } from 'zlib';
import { gcChunkStore } from './gc';
import { landChunkedArtifact } from './land';
import { materializeChunkedArtifact } from './materialize';
import { CHUNK_STORE_DIR, chunkManifestName } from './manifest';
import { createLocalChunkStore } from './store';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-budget-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeData(seed: number, size = 2 * 1024 * 1024): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 0xff;
  };
  let pos = 0;
  while (pos < size) {
    const mode = next() % 3;
    if (mode === 0) {
      const len = Math.min(size - pos, 2048 + next() * 4);
      for (let i = 0; i < len; i += 1) out[pos++] = next();
    } else if (mode === 1) {
      const len = Math.min(size - pos, 1024 + next() * 2);
      out.fill(0, pos, pos + len);
      pos += len;
    } else {
      const len = Math.min(size - pos, 512 + next());
      for (let i = 0; i < len; i += 1) out[pos++] = (pos * 17 + seed) & 0xff;
    }
  }
  return out;
}

async function countEntries(root: string): Promise<number> {
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      total += 1;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name));
    }
  };
  await walk(root);
  return total;
}

describe('dedup object budget', () => {
  test(
    '30 daily runs of a slowly changing ~2 MiB archive with version retention 7 + GC stay small',
    async () => {
      const dir = await tempDir();
      const baseDir = path.join(dir, 'dest');
      const store = createLocalChunkStore({ baseDir });
      const baseData = makeData(11, 2 * 1024 * 1024);
      const versions: string[] = [];
      const liveData = new Map<string, Buffer>();

      for (let day = 0; day < 30; day += 1) {
        const data = Buffer.from(baseData);
        // Slowly changing: only the last 2 KiB differs each day.
        data.fill(day + 1, data.length - 2048);
        const version = `v${String(day).padStart(2, '0')}`;
        versions.push(version);
        const input = path.join(dir, `${version}.sql.gz`);
        await fs.writeFile(input, gzipSync(data, { level: 6 }));
        const manifestRelPath = `${version}/${chunkManifestName('archive.sql.gz')}`;
        const landed = await landChunkedArtifact({
          localFilePath: input,
          archiveName: 'archive.sql.gz',
          store,
          manifestRelPath,
          encryption: null,
        });
        expect(landed.stats.newChunks).toBeGreaterThan(0);
        if (day > 0) {
          expect(landed.stats.newChunks).toBeLessThanOrEqual(4);
        }
        expect(landed.stats.packsWritten).toBeLessThanOrEqual(1);
        liveData.set(manifestRelPath, data);

        // Version retention 7: delete version folders older than the newest 7.
        if (versions.length > 7) {
          const oldest = versions.shift()!;
          await fs.rm(path.join(baseDir, oldest), { recursive: true, force: true });
          for (const key of [...liveData.keys()]) {
            if (key.startsWith(`${oldest}/`)) liveData.delete(key);
          }
        }
        const gc = await gcChunkStore({ store, minAgeMs: 0 });
        expect(gc.skipped).toBe(false);
      }

      expect(liveData.size).toBe(7);
      const manifests = await store.listManifests();
      expect(manifests.sort()).toEqual([...liveData.keys()].sort());

      const storeDir = path.join(baseDir, CHUNK_STORE_DIR);
      const entries = await countEntries(storeDir);
      expect(entries).toBeLessThan(200);

      for (const [relPath, data] of liveData) {
        const outDir = path.join(dir, 'out', relPath.replace(/\//g, '-'));
        const materialized = await materializeChunkedArtifact({
          store,
          manifestRelPath: relPath,
          expectedManifestSha256: createHash('sha256')
            .update(await store.readManifest(relPath))
            .digest('hex'),
          outputDir: outDir,
        });
        expect(gunzipSync(await fs.readFile(materialized.localPath)).equals(data)).toBe(true);
      }
    },
    60_000
  );
});
