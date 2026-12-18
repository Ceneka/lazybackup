import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { createLocalChunkStore } from './store';
import { landChunkedArtifact } from './land';
import { chunkManifestName, parseChunkManifest } from './manifest';
import { TAR_END_OF_ARCHIVE_BYTES, tarMemberBytes, type TarEntry } from './tar-writer';

const tempDirs: string[] = [];
const hasBash = Boolean(Bun.which('bash'));
const hasJq = Boolean(Bun.which('jq'));

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-recovery-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/**
 * Pull a documented recipe verbatim out of docs/dedup.md so the test can never
 * drift from the manual recovery instructions. Keep the marker/name in sync
 * with the `recovery-<name>` blocks in that document.
 */
async function documentedRecipe(name: 'plain' | 'encrypted'): Promise<string> {
  const docPath = path.resolve(import.meta.dir, '../../../docs/dedup.md');
  const doc = await fs.readFile(docPath, 'utf8');
  const pattern = new RegExp(
    `<!-- recovery-${name}:start -->\\s*\\n\`\`\`bash\\n([\\s\\S]*?)\`\`\`\\s*\\n<!-- recovery-${name}:end -->`
  );
  const match = pattern.exec(doc);
  if (!match) {
    throw new Error(`Documented ${name} recovery recipe not found in ${docPath}`);
  }
  return match[1]!;
}

function makeMixedData(size: number, seed: number): Buffer {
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
      const len = Math.min(size - pos, 1024 + next() * 4);
      for (let i = 0; i < len; i += 1) out[pos++] = next();
    } else if (mode === 1) {
      const len = Math.min(size - pos, 2048 + next() * 2);
      out.fill(0, pos, pos + len);
      pos += len;
    } else {
      const len = Math.min(size - pos, 512 + next());
      for (let i = 0; i < len; i += 1) out[pos++] = (pos * 13 + seed) & 0xff;
    }
  }
  return out;
}

function runGzipDc(filePath: string): Buffer {
  const result = Bun.spawnSync(['gzip', '-dc', filePath], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(`gzip -dc ${filePath} failed: ${result.stderr.toString()}`);
  }
  return Buffer.from(result.stdout);
}

test.skipIf(!hasBash || !hasJq)(
  'documented plain recovery recipe rebuilds a multi-pack archive byte for byte',
  async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const data = makeMixedData(700 * 1024, 31);
    const gzPath = path.join(dir, 'web.sql.gz');
    await fs.writeFile(gzPath, gzipSync(data, { level: 6 }));

    const landed = await landChunkedArtifact({
      localFilePath: gzPath,
      archiveName: 'web.sql.gz',
      store,
      manifestRelPath: chunkManifestName('web.sql.gz'),
      encryption: null,
      packTargetBytes: 512,
    });
    expect(landed.stats.packsWritten).toBeGreaterThan(1);
    expect(landed.stats.chunks).toBeGreaterThan(2);

    const scriptPath = path.join(baseDir, 'recover.sh');
    await fs.writeFile(scriptPath, await documentedRecipe('plain'), { mode: 0o700 });
    const result = Bun.spawnSync(['bash', scriptPath], {
      cwd: baseDir,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `documented plain recipe failed (${result.exitCode}): ${result.stderr.toString()} ${result.stdout.toString()}`
      );
    }
    const restoredPath = path.join(baseDir, 'restored.gz');
    const restoredRaw = runGzipDc(restoredPath);
    const originalRaw = runGzipDc(gzPath);
    expect(restoredRaw.equals(originalRaw)).toBe(true);
    expect(restoredRaw.equals(data)).toBe(true);
    expect(
      createHash('sha256').update(restoredRaw).digest('hex')
    ).toBe(createHash('sha256').update(data).digest('hex'));
  }
);

test.skipIf(!hasBash || !hasJq)(
  'documented plain recovery recipe reassembles and verifies a tar-member-fastcdc-v1 archive',
  async () => {
    const dir = await tempDir();
    const baseDir = path.join(dir, 'dest');
    const store = createLocalChunkStore({ baseDir });
    const fileData = makeMixedData(400 * 1024, 47);
    const rootEntry: TarEntry = {
      relPath: '',
      type: 'd',
      size: 0,
      mtime: '1700000000.5',
      mode: 0o755,
      uid: 1000,
      gid: 1000,
      uname: 'alice',
      gname: 'staff',
    };
    const fileEntry: TarEntry = {
      relPath: 'data.bin',
      type: 'f',
      size: fileData.length,
      mtime: '1700000000.5',
      mode: 0o644,
      uid: 1000,
      gid: 1000,
      uname: 'alice',
      gname: 'staff',
    };
    const tarParts: Buffer[] = [];
    for await (const chunk of tarMemberBytes(rootEntry, 'tree')) tarParts.push(chunk);
    for await (const chunk of tarMemberBytes(
      fileEntry,
      'tree',
      (async function* () {
        yield fileData;
      })()
    )) {
      tarParts.push(chunk);
    }
    tarParts.push(Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES));
    const tarBytes = Buffer.concat(tarParts);

    const landed = await landChunkedArtifact({
      input: {
        kind: 'members',
        produce: async function* () {
          yield {
            kind: 'bytes',
            data: (async function* () {
              yield tarBytes;
            })(),
          };
        },
      },
      archiveName: 'web.sql.gz',
      store,
      manifestRelPath: chunkManifestName('web.sql.gz'),
      encryption: null,
      packTargetBytes: 512,
    });
    expect(parseChunkManifest(landed.manifestBytes).chunker.algorithm).toBe(
      'tar-member-fastcdc-v1'
    );
    expect(landed.stats.chunks).toBeGreaterThan(1);

    const scriptPath = path.join(baseDir, 'recover.sh');
    await fs.writeFile(scriptPath, await documentedRecipe('plain'), { mode: 0o700 });
    const result = Bun.spawnSync(['bash', scriptPath], {
      cwd: baseDir,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `documented plain recipe failed (${result.exitCode}): ${result.stderr.toString()} ${result.stdout.toString()}`
      );
    }
    const restoredPath = path.join(baseDir, 'restored.gz');
    const restoredRaw = runGzipDc(restoredPath);
    expect(restoredRaw.equals(tarBytes)).toBe(true);
  }
);
