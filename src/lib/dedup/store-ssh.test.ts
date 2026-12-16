import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { pack } from 'tar-stream';
import { gzipSync, gunzipSync } from 'zlib';
import { landChunkedArtifact } from './land';
import { deriveRemoteManifestLocation } from './location';
import { materializeChunkedArtifact } from './materialize';
import {
  MAX_STORED_CHUNK_BYTES,
  chunkManifestName,
  parseChunkManifest,
} from './manifest';
import { ChunkMissingError } from './store';
import {
  createSshChunkStore,
  type ChunkSshCommandResult,
  type ChunkSshSession,
  type SshChunkStreamFile,
} from './store-ssh';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-ssh-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/** Minimal remote host fake: runs every command with `sh -c` in a temp HOME. */
function createFakeRemote(homeDir: string): {
  session: ChunkSshSession;
  streamFile: SshChunkStreamFile;
  commands: string[];
} {
  const commands: string[] = [];
  const env = { ...process.env, HOME: homeDir };

  const session: ChunkSshSession = {
    async execCommand(command, options): Promise<ChunkSshCommandResult> {
      commands.push(command);
      return new Promise((resolve, reject) => {
        const wantsStdin = options?.stdin !== undefined || options?.stdinPath !== undefined;
        const child = spawn('sh', ['-c', command], {
          env,
          stdio: [wantsStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
        child.stdin?.on('error', () => {});
        if (options?.stdinPath) {
          const input = createReadStream(options.stdinPath);
          input.on('error', (error) => child.kill('SIGTERM'));
          input.pipe(child.stdin!);
        } else if (options?.stdin !== undefined) {
          child.stdin?.end(options.stdin);
        }
        if (options?.signal) {
          if (options.signal.aborted) child.kill('SIGTERM');
          else
            options.signal.addEventListener('abort', () => child.kill('SIGTERM'), {
              once: true,
            });
        }
        child.on('error', reject);
        child.on('close', (code, signal) => {
          resolve({
            code,
            signal,
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8'),
          });
        });
      });
    },
  };

  const streamFile: SshChunkStreamFile = async ({ remoteCommand, outputPath, signal }) => {
    commands.push(remoteCommand);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const child = spawn('sh', ['-c', remoteCommand], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderr: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    const exited = new Promise<{ code: number | null; signal: string | null }>(
      (resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code, sig) => resolve({ code, signal: sig }));
      }
    );
    const onAbort = () => child.kill('SIGTERM');
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await pipeline(child.stdout, createWriteStream(outputPath));
      const result = await exited;
      if (result.code !== 0) {
        const detail = Buffer.concat(stderr).toString('utf8').trim();
        await fs.rm(outputPath, { force: true }).catch(() => {});
        throw new Error(
          `SSH command failed: exited with code ${result.code ?? result.signal}${detail ? `: ${detail}` : ''}`
        );
      }
      const stat = await fs.stat(outputPath);
      return { bytes: stat.size, stderr: Buffer.concat(stderr).toString('utf8') };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  };

  return { session, streamFile, commands };
}

const TARGET = {
  username: 'backup',
  host: 'example.test',
  port: 22,
  identityKeyPath: '/tmp/fake-identity',
};

function chunkName(index: number): { name: string; id: string } {
  const id = createHash('sha256').update(`ssh-test-chunk-${index}`).digest('hex');
  return { name: `${id.slice(0, 2)}/${id}.gz`, id };
}

async function countStagedFiles(root: string): Promise<number> {
  let total = 0;
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) total += await countStagedFiles(full);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

async function writeTarEntries(
  filePath: string,
  entries: Array<{ name: string; type?: string; body?: Buffer }>
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const archive = pack();
    const output = createWriteStream(filePath);
    output.on('finish', () => resolve());
    output.on('error', reject);
    archive.on('error', reject);
    archive.pipe(output);
    for (const entry of entries) {
      const type = entry.type ?? 'file';
      const body = entry.body ?? Buffer.alloc(0);
      archive.entry(
        {
          name: entry.name,
          type,
          size: type === 'file' ? body.length : 0,
        },
        body,
        (error) => {
          if (error) reject(error);
        }
      );
    }
    archive.finalize();
  });
}

describe('SshChunkStore with a real sh/tar fake remote', () => {
  test('list, atomic flush, read, delete, manifests and incoming sweep', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const { session, streamFile, commands } = createFakeRemote(homeDir);
    const store = createSshChunkStore({
      session,
      basePath: '~/backups dir',
      commandTarget: TARGET,
      streamFile,
    });
    expect(store.label).toBe('ssh backup@example.test:~/backups dir');
    expect(await store.listChunks()).toEqual(new Map());

    const chunkA = chunkName(0);
    const chunkB = chunkName(1);
    const chunkC = chunkName(2);
    const bytesA = Buffer.from('bytes-a');
    const bytesB = Buffer.from('bytes-b');
    const bytesC = Buffer.from('bytes-c');

    await store.putChunk(chunkA.name, bytesA);
    await store.putChunk(chunkB.name, bytesB);
    await store.putChunk(chunkC.name, bytesC);
    // Nothing is visible at the destination until flush commits the batch.
    await expect(fs.stat(path.join(homeDir, 'backups dir'))).rejects.toThrow();

    await store.flush();
    const baseDir = path.join(homeDir, 'backups dir');
    const storeDir = path.join(baseDir, '.lazybackup-chunks');
    for (const [name, bytes] of [
      [chunkA.name, bytesA],
      [chunkB.name, bytesB],
      [chunkC.name, bytesC],
    ] as const) {
      const stat = await fs.stat(path.join(storeDir, name));
      expect(stat.size).toBe(bytes.length);
    }
    expect((await fs.readdir(storeDir)).filter((name) => name.startsWith('.incoming-'))).toEqual(
      []
    );

    const listed = await store.listChunks();
    expect([...listed.keys()].sort()).toEqual([chunkA.name, chunkB.name, chunkC.name].sort());
    expect(listed.get(chunkA.name)?.size).toBe(bytesA.length);
    expect(listed.get(chunkA.name)?.mtimeMs).toBeGreaterThan(0);

    expect(Buffer.from(await store.readChunk(chunkB.name)).equals(bytesB)).toBe(true);
    const batch = await store.readChunks([chunkC.name, chunkA.name, chunkC.name]);
    expect(Buffer.from(batch.get(chunkA.name)!).equals(bytesA)).toBe(true);
    expect(Buffer.from(batch.get(chunkC.name)!).equals(bytesC)).toBe(true);

    const missing = await store.readChunk(chunkName(99).name).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(ChunkMissingError);
    expect((missing as ChunkMissingError).chunkName).toBe(chunkName(99).name);

    const manifestBytes = Buffer.from('{"format":"lazybackup-chunks"}\n');
    await store.putManifest(chunkManifestName('db.sql.gz'), manifestBytes);
    await store.putManifest(
      `2026-12-16_03-00-00/${chunkManifestName('db.sql.gz')}`,
      Buffer.from('{"versioned":true}')
    );
    expect((await store.listManifests()).sort()).toEqual(
      ['2026-12-16_03-00-00/db.sql.gz.chunks.json', 'db.sql.gz.chunks.json'].sort()
    );
    expect(
      Buffer.from(await store.readManifest('db.sql.gz.chunks.json')).equals(manifestBytes)
    ).toBe(true);
    const missingManifest = await store
      .readManifest('missing.chunks.json')
      .catch((error: unknown) => error);
    expect((missingManifest as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect((missingManifest as Error).message).toContain('missing.chunks.json');

    await store.deleteChunks([chunkA.name]);
    const afterDelete = await store.listChunks();
    expect(afterDelete.has(chunkA.name)).toBe(false);
    expect(afterDelete.has(chunkB.name)).toBe(true);

    // Second batch after a flush still works.
    const chunkD = chunkName(3);
    const bytesD = Buffer.from('bytes-d');
    await store.putChunk(chunkD.name, bytesD);
    await store.flush();
    expect((await store.listChunks()).has(chunkD.name)).toBe(true);
    expect(Buffer.from(await store.readChunk(chunkD.name)).equals(bytesD)).toBe(true);

    // Incoming staging sweep: old dir removed, fresh dir kept.
    const oldIncoming = path.join(storeDir, '.incoming-old');
    const freshIncoming = path.join(storeDir, '.incoming-fresh');
    await fs.mkdir(oldIncoming, { recursive: true });
    await fs.mkdir(freshIncoming, { recursive: true });
    await fs.writeFile(path.join(oldIncoming, 'partial'), 'partial');
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(oldIncoming, oldTime, oldTime);
    await store.sweepIncoming(60 * 60 * 1000);
    await expect(fs.stat(oldIncoming)).rejects.toThrow();
    await expect(fs.stat(freshIncoming)).resolves.toBeTruthy();
    expect(commands.length).toBeGreaterThan(0);
  });

  test('readChunks splits requests into <=32-file tar batches', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const { session, streamFile } = createFakeRemote(homeDir);
    const store = createSshChunkStore({
      session,
      basePath: path.join(homeDir, 'backups'),
      streamFile,
    });
    const names: string[] = [];
    for (let i = 0; i < 35; i += 1) {
      const { name } = chunkName(i);
      names.push(name);
      await store.putChunk(name, Buffer.from(`chunk-value-${i}`));
    }
    await store.flush();
    const loaded = await store.readChunks(names);
    expect(loaded.size).toBe(35);
    for (let i = 0; i < 35; i += 1) {
      expect(Buffer.from(loaded.get(names[i]!)!).toString('utf8')).toBe(`chunk-value-${i}`);
    }
  });

  test('land + materialize round-trip and missing chunk error over SSH', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const { session, streamFile } = createFakeRemote(homeDir);
    const store = createSshChunkStore({
      session,
      basePath: '~/backups',
      commandTarget: TARGET,
      streamFile,
    });

    const data = Buffer.from(
      Array.from({ length: 12000 }, (_, i) => `ssh dedup roundtrip line ${i} payload\n`).join('')
    );
    const inputPath = path.join(dir, 'vol.tar.gz');
    await fs.writeFile(inputPath, gzipSync(data, { level: 6 }));

    const landed = await landChunkedArtifact({
      localFilePath: inputPath,
      archiveName: 'vol.tar.gz',
      store,
      manifestRelPath: chunkManifestName('vol.tar.gz'),
      encryption: null,
    });
    const manifest = parseChunkManifest(landed.manifestBytes);
    expect(manifest.store).toBe('.lazybackup-chunks');
    expect(landed.stats.chunks).toBeGreaterThan(1);

    const baseDir = path.join(homeDir, 'backups');
    const outDir = path.join(dir, 'out');
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'vol.tar.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      outputDir: outDir,
    });
    expect(gunzipSync(await fs.readFile(materialized.localPath)).equals(data)).toBe(true);

    const firstId = manifest.chunks[0]!;
    const firstChunkPath = path.join(
      baseDir,
      '.lazybackup-chunks',
      firstId.slice(0, 2),
      `${firstId}.gz`
    );
    await fs.rm(firstChunkPath);
    const error = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'vol.tar.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      outputDir: path.join(dir, 'out-missing'),
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      `Chunk ${firstId} referenced by vol.tar.gz.chunks.json is missing from ${store.label}`
    );
  });

  test(
    'flushes >= 3000 small chunks with constant-size remote commands',
    async () => {
      const dir = await tempDir();
      const homeDir = path.join(dir, 'home');
      await fs.mkdir(homeDir, { recursive: true });
      const { session, streamFile, commands } = createFakeRemote(homeDir);
      const store = createSshChunkStore({
        session,
        basePath: path.join(homeDir, 'many'),
        streamFile,
        stagingRoot: path.join(dir, 'staging'),
        // Keep all 3000 chunks in one flush (the old per-chunk `mv` script
        // exceeded Linux's 128 KiB single-argument limit here).
        autoFlushChunks: 10_000,
        autoFlushBytes: 1024 * 1024 * 1024,
      });
      const count = 3000;
      const names: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const { name } = chunkName(10_000 + i);
        names.push(name);
        await store.putChunk(name, Buffer.from(`stress-${i}`));
      }
      await store.flush();
      const maxCommandBytes = Math.max(
        ...commands.map((command) => Buffer.byteLength(command, 'utf8'))
      );
      expect(maxCommandBytes).toBeLessThan(100 * 1024);
      const listed = await store.listChunks();
      expect(listed.size).toBe(count);
      for (const index of [0, 1234, count - 1]) {
        const loaded = await store.readChunk(names[index]!);
        expect(Buffer.from(loaded).toString('utf8')).toBe(`stress-${index}`);
      }
      const storeDir = path.join(homeDir, 'many', '.lazybackup-chunks');
      expect((await fs.readdir(storeDir)).filter((name) => name.startsWith('.incoming-'))).toEqual(
        []
      );
    },
    30_000
  );

  test('auto-flush threshold uploads batches and keeps local staging bounded', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const { session, streamFile, commands } = createFakeRemote(homeDir);
    const stagingRoot = path.join(dir, 'staging');
    const store = createSshChunkStore({
      session,
      basePath: path.join(homeDir, 'auto'),
      streamFile,
      stagingRoot,
      autoFlushChunks: 4,
      autoFlushBytes: 1024 * 1024,
    });
    let maxStaged = 0;
    for (let i = 0; i < 12; i += 1) {
      const { name } = chunkName(20_000 + i);
      await store.putChunk(name, Buffer.from(`auto-${i}`));
      maxStaged = Math.max(maxStaged, await countStagedFiles(stagingRoot));
      if (i === 7) {
        // Two full batches have already been uploaded without an explicit flush.
        expect((await store.listChunks()).size).toBe(8);
      }
    }
    expect(maxStaged).toBeLessThanOrEqual(4);
    expect((await store.listChunks()).size).toBe(12);
    expect(await countStagedFiles(stagingRoot)).toBe(0);
    expect(commands.filter((command) => command.includes('.incoming-')).length).toBeGreaterThanOrEqual(
      3
    );
  });

  test('a failed auto-flush propagates and leaves no chunk at its final name', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const { session, streamFile } = createFakeRemote(homeDir);
    const stagingRoot = path.join(dir, 'staging');
    const baseDir = path.join(homeDir, 'fail');
    const storeDir = path.join(baseDir, '.lazybackup-chunks');
    await fs.mkdir(storeDir, { recursive: true });
    // A regular file where the shard directory must be created makes the
    // remote move loop fail after extraction, before any chunk is moved.
    await fs.writeFile(path.join(storeDir, 'ab'), 'blocker');
    const store = createSshChunkStore({
      session,
      basePath: baseDir,
      streamFile,
      stagingRoot,
      autoFlushChunks: 2,
      autoFlushBytes: 1024 * 1024,
    });
    const nameA = `ab/ab${'0'.repeat(62)}.gz`;
    const nameB = `ab/ab${'1'.repeat(62)}.gz`;
    await store.putChunk(nameA, Buffer.from('first'));
    await expect(store.putChunk(nameB, Buffer.from('second'))).rejects.toThrow(
      /Failed to upload chunk batch/
    );
    await expect(store.putChunk(nameA, Buffer.from('again'))).rejects.toThrow(
      /Failed to upload chunk batch/
    );
    await expect(store.flush()).rejects.toThrow(/Failed to upload chunk batch/);
    await expect(fs.stat(path.join(storeDir, nameA))).rejects.toThrow();
    await expect(fs.stat(path.join(storeDir, nameB))).rejects.toThrow();
    expect((await fs.readdir(storeDir)).filter((name) => name.startsWith('.incoming-'))).toEqual(
      []
    );
    expect(await countStagedFiles(stagingRoot)).toBe(0);
  });

  test('A2 SSH reads reject oversized chunks and cap batch stream bytes', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    const baseDir = path.join(homeDir, 'backups');
    await fs.mkdir(baseDir, { recursive: true });
    const { name } = chunkName(40_001);
    const chunkPath = path.join(baseDir, '.lazybackup-chunks', name);
    await fs.mkdir(path.dirname(chunkPath), { recursive: true });
    await fs.writeFile(chunkPath, '');
    await fs.truncate(chunkPath, MAX_STORED_CHUNK_BYTES + 1);
    const raw = createFakeRemote(homeDir);
    let observedMaxBytes: number | undefined;
    const streamFile: SshChunkStreamFile = async (options) => {
      observedMaxBytes = options.maxBytes;
      return raw.streamFile(options);
    };
    const store = createSshChunkStore({
      session: raw.session,
      basePath: baseDir,
      streamFile,
    });
    await expect(store.readChunk(name)).rejects.toThrow(/too large/i);
    expect(observedMaxBytes).toBeGreaterThanOrEqual(MAX_STORED_CHUNK_BYTES);

    const expectedName = chunkName(40_002).name;
    const extraStore = createSshChunkStore({
      session: raw.session,
      basePath: baseDir,
      streamFile: async ({ outputPath }) => {
        await writeTarEntries(outputPath, [
          { name: expectedName, body: Buffer.from('expected') },
          { name: chunkName(40_003).name, body: Buffer.from('extra') },
        ]);
        return { bytes: (await fs.stat(outputPath)).size };
      },
    });
    await expect(extraStore.readChunks([expectedName])).rejects.toThrow(
      /Unexpected tar entry/
    );

    const directoryStore = createSshChunkStore({
      session: raw.session,
      basePath: baseDir,
      streamFile: async ({ outputPath }) => {
        await writeTarEntries(outputPath, [
          { name: expectedName, type: 'directory' },
        ]);
        return { bytes: (await fs.stat(outputPath)).size };
      },
    });
    await expect(directoryStore.readChunks([expectedName])).rejects.toThrow(
      /Unexpected tar entry type/
    );
  });

  test('A5 SSH staging tar is 0600 in a 0700 dir and remote writes use umask 077', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const raw = createFakeRemote(homeDir);
    let tarMode: number | undefined;
    let tarDirMode: number | undefined;
    const session: ChunkSshSession = {
      execCommand: async (command, options) => {
        if (options?.stdinPath) {
          tarMode = (await fs.stat(options.stdinPath)).mode & 0o777;
          tarDirMode = (await fs.stat(path.dirname(options.stdinPath))).mode & 0o777;
        }
        return raw.session.execCommand(command, options);
      },
    };
    const store = createSshChunkStore({
      session,
      basePath: path.join(homeDir, 'backups'),
      streamFile: raw.streamFile,
    });
    const { name } = chunkName(40_010);
    await store.putChunk(name, Buffer.from('private-chunk'));
    await store.flush();
    expect(tarMode).toBe(0o600);
    expect(tarDirMode).toBe(0o700);
    expect(
      raw.commands.some(
        (command) => command.includes('umask 077') && command.includes('.incoming-')
      )
    ).toBe(true);
    const manifestName = chunkManifestName('private.sql.gz');
    await store.putManifest(manifestName, Buffer.from('{"manifest":true}'));
    expect(
      raw.commands.some(
        (command) => command.includes('umask 077') && command.includes('cat > "$tmp"')
      )
    ).toBe(true);
    const chunkStat = await fs.stat(
      path.join(homeDir, 'backups', '.lazybackup-chunks', name)
    );
    expect(chunkStat.mode & 0o777).toBe(0o600);
    const manifestStat = await fs.stat(path.join(homeDir, 'backups', manifestName));
    expect(manifestStat.mode & 0o777).toBe(0o600);
  });

  test('A3 land→materialize round-trip for base and version manifests via string derivation', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const { session, streamFile } = createFakeRemote(homeDir);
    const basePath = '~/backups';
    const baseStore = createSshChunkStore({
      session,
      basePath,
      commandTarget: TARGET,
      streamFile,
    });
    const data = Buffer.from(
      Array.from({ length: 9000 }, (_, i) => `ssh derive line ${i}\n`).join('')
    );
    const input = path.join(dir, 'vol.tar.gz');
    await fs.writeFile(input, gzipSync(data, { level: 6 }));
    const landed = await landChunkedArtifact({
      localFilePath: input,
      archiveName: 'vol.tar.gz',
      store: baseStore,
      manifestRelPath: chunkManifestName('vol.tar.gz'),
      encryption: null,
    });
    const manifest = parseChunkManifest(landed.manifestBytes);
    const artifactPath = `${basePath}/${chunkManifestName('vol.tar.gz')}`;
    const location = deriveRemoteManifestLocation(artifactPath, manifest.store);
    expect(location).toEqual({
      base: basePath,
      manifestRelPath: 'vol.tar.gz.chunks.json',
    });
    const readStore = createSshChunkStore({
      session,
      basePath: location!.base,
      commandTarget: TARGET,
      streamFile,
    });
    const out = await materializeChunkedArtifact({
      store: readStore,
      manifestRelPath: location!.manifestRelPath,
      expectedManifestSha256: landed.manifestSha256,
      manifestBytes: landed.manifestBytes,
      outputDir: path.join(dir, 'out-base'),
    });
    expect(gunzipSync(await fs.readFile(out.localPath)).equals(data)).toBe(true);

    const version = '2026-12-16_03-00-00';
    const versionRel = `${version}/${chunkManifestName('vol.tar.gz')}`;
    const versionData = Buffer.concat([data, Buffer.from('tail\n')]);
    const versionInput = path.join(dir, 'vol-version.tar.gz');
    await fs.writeFile(versionInput, gzipSync(versionData, { level: 6 }));
    const landedVersion = await landChunkedArtifact({
      localFilePath: versionInput,
      archiveName: 'vol.tar.gz',
      store: baseStore,
      manifestRelPath: versionRel,
      encryption: null,
    });
    const versionManifest = parseChunkManifest(landedVersion.manifestBytes);
    expect(versionManifest.store).toBe('../.lazybackup-chunks');
    const versionLocation = deriveRemoteManifestLocation(
      `${basePath}/${versionRel}`,
      versionManifest.store
    );
    expect(versionLocation).toEqual({
      base: basePath,
      manifestRelPath: versionRel,
    });
    const versionReadStore = createSshChunkStore({
      session,
      basePath: versionLocation!.base,
      commandTarget: TARGET,
      streamFile,
    });
    const versionOut = await materializeChunkedArtifact({
      store: versionReadStore,
      manifestRelPath: versionLocation!.manifestRelPath,
      expectedManifestSha256: landedVersion.manifestSha256,
      manifestBytes: landedVersion.manifestBytes,
      outputDir: path.join(dir, 'out-version'),
    });
    expect(
      gunzipSync(await fs.readFile(versionOut.localPath)).equals(versionData)
    ).toBe(true);
  });

  test('B5 SSH store dispose removes its staging dir and active batch', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const stagingRoot = path.join(dir, 'staging');
    const { session, streamFile } = createFakeRemote(homeDir);
    const store = createSshChunkStore({
      session,
      basePath: path.join(homeDir, 'backups'),
      streamFile,
      stagingRoot,
    });
    const { name } = chunkName(40_020);
    await store.putChunk(name, Buffer.from('staged-bytes'));
    expect((await fs.readdir(stagingRoot)).length).toBeGreaterThan(0);
    await store.dispose();
    expect(await fs.readdir(stagingRoot)).toEqual([]);
  });

  test('concurrent putChunks serialize flushes and apply backpressure', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const raw = createFakeRemote(homeDir);
    let activeFlushes = 0;
    let maxActiveFlushes = 0;
    const session: ChunkSshSession = {
      async execCommand(command, options) {
        const isFlush = command.includes('.incoming-');
        if (isFlush) {
          activeFlushes += 1;
          maxActiveFlushes = Math.max(maxActiveFlushes, activeFlushes);
        }
        try {
          return await raw.session.execCommand(command, options);
        } finally {
          if (isFlush) activeFlushes -= 1;
        }
      },
    };
    const stagingRoot = path.join(dir, 'staging');
    const store = createSshChunkStore({
      session,
      basePath: path.join(homeDir, 'concurrent'),
      streamFile: raw.streamFile,
      stagingRoot,
      autoFlushChunks: 4,
      autoFlushBytes: 1024 * 1024,
    });
    await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const { name } = chunkName(30_000 + i);
        await store.putChunk(name, Buffer.from(`concurrent-${i}`));
      })
    );
    await store.flush();
    expect(maxActiveFlushes).toBe(1);
    expect((await store.listChunks()).size).toBe(20);
    expect(await countStagedFiles(stagingRoot)).toBe(0);
  });
});
