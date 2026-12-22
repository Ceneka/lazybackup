import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { gzipSync, gunzipSync } from 'zlib';
import { landChunkedArtifact } from './land';
import { deriveRemoteManifestLocation } from './location';
import { materializeChunkedArtifact } from './materialize';
import {
  MAX_INDEX_BYTES,
  MAX_PACK_BYTES,
  indexFileName,
  packFileName,
} from './pack-index';
import { chunkManifestName, parseChunkManifest } from './manifest';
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

function sha256(input: Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/** Minimal remote host fake: runs every command with `sh -c` in a temp HOME. */
function createFakeRemote(homeDir: string): {
  session: ChunkSshSession;
  streamFile: SshChunkStreamFile;
  commands: string[];
  streamCalls: Array<{ remoteCommand: string; maxBytes?: number; stdin?: string | Buffer }>;
} {
  const commands: string[] = [];
  const streamCalls: Array<{
    remoteCommand: string;
    maxBytes?: number;
    stdin?: string | Buffer;
  }> = [];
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
          input.on('error', () => child.kill('SIGTERM'));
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

  const streamFile: SshChunkStreamFile = async ({
    remoteCommand,
    outputPath,
    signal,
    maxBytes,
    stdin,
  }) => {
    commands.push(remoteCommand);
    streamCalls.push({ remoteCommand, maxBytes, stdin });
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const wantsStdin = stdin !== undefined;
    const child = spawn('sh', ['-c', remoteCommand], {
      env,
      stdio: [wantsStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const stderr: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.stdin?.on('error', () => {});
    if (wantsStdin) child.stdin?.end(stdin);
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
      if (maxBytes !== undefined && stat.size > maxBytes) {
        await fs.rm(outputPath, { force: true }).catch(() => {});
        throw new Error(`remote output exceeds maximum size of ${maxBytes} bytes`);
      }
      return { bytes: stat.size, stderr: Buffer.concat(stderr).toString('utf8') };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  };

  return { session, streamFile, commands, streamCalls };
}

const TARGET = {
  username: 'backup',
  host: 'example.test',
  port: 22,
  identityKeyPath: '/tmp/fake-identity',
};

function makePack(index: number, size = 64): { bytes: Buffer; packId: string } {
  const bytes = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 37 + index * 13) & 0xff;
  return { bytes, packId: sha256(bytes) };
}

async function writePackSource(dir: string, name: string, bytes: Buffer): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, bytes, { mode: 0o600 });
  return filePath;
}

async function listTmpFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir).catch(() => []);
  return entries.filter((name) => name.startsWith('.tmp-'));
}

describe('SshChunkStore with a real sh fake remote', () => {
  test('putPack/putIndex atomic, listings, range reads, deletes, manifests and sweepTemp', async () => {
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
    expect(await store.listPacks()).toEqual([]);
    expect(await store.listIndexes()).toEqual([]);

    const packA = makePack(1, 40);
    const packB = makePack(2, 52);
    const indexAName = indexFileName(packA.packId, false);
    const indexBName = indexFileName(packB.packId, true);
    const indexABytes = Buffer.from('{"format":"lazybackup-chunk-index"}');
    const indexBBytes = Buffer.from('{"format":"lazybackup-chunk-index","enc":true}');

    await store.putPack(packA.packId, await writePackSource(dir, 'a.tmp', packA.bytes));
    await store.putPack(packB.packId, await writePackSource(dir, 'b.tmp', packB.bytes));
    await store.putIndex(indexAName, indexABytes);
    await store.putIndex(indexBName, indexBBytes);

    const baseDir = path.join(homeDir, 'backups dir');
    const storeDir = path.join(baseDir, '.lazybackup-chunks');
    const packsDir = path.join(storeDir, 'packs');
    const indexDir = path.join(storeDir, 'index');
    await expect(fs.stat(path.join(packsDir, packFileName(packA.packId)))).resolves.toBeTruthy();
    await expect(fs.stat(path.join(indexDir, indexAName))).resolves.toBeTruthy();
    expect(await listTmpFiles(packsDir)).toEqual([]);
    expect(await listTmpFiles(indexDir)).toEqual([]);

    const listedPacks = await store.listPacks();
    expect(listedPacks.map((p) => p.name).sort()).toEqual(
      [packA.packId, packB.packId].sort()
    );
    expect(listedPacks.find((p) => p.name === packA.packId)?.size).toBe(packA.bytes.length);
    expect(listedPacks.find((p) => p.name === packA.packId)?.mtimeMs).toBeGreaterThan(0);
    const listedIndexes = await store.listIndexes();
    expect(listedIndexes.map((i) => i.name).sort()).toEqual([indexAName, indexBName].sort());

    expect(Buffer.from(await store.readIndex(indexAName)).equals(indexABytes)).toBe(true);
    const slices = await store.readPackRanges(packA.packId, [
      { offset: 0, length: 4 },
      { offset: 10, length: 6 },
    ]);
    expect(Buffer.from(slices[0]!).equals(packA.bytes.subarray(0, 4))).toBe(true);
    expect(Buffer.from(slices[1]!).equals(packA.bytes.subarray(10, 16))).toBe(true);
    const rangeCommand = commands[commands.length - 1]!;
    expect(rangeCommand).toContain('while read -r p o l');
    expect(rangeCommand).toContain('tail -c +$((o+1)) "packs/$p.pack" | head -c "$l"');
    expect(rangeCommand.length).toBeLessThan(2000);

    const missingPack = await store
      .readPackRanges('f'.repeat(64), [{ offset: 0, length: 1 }])
      .catch((error: unknown) => error);
    expect(missingPack).toBeInstanceOf(ChunkMissingError);
    const freshStore = createSshChunkStore({
      session,
      basePath: path.join(dir, 'never-created'),
      commandTarget: TARGET,
      streamFile,
    });
    const freshMissing = await freshStore
      .readPackRanges('f'.repeat(64), [{ offset: 0, length: 1 }])
      .catch((error: unknown) => error);
    expect(freshMissing).toBeInstanceOf(ChunkMissingError);
    expect((freshMissing as ChunkMissingError).kind).toBe('pack');
    expect((missingPack as ChunkMissingError).kind).toBe('pack');
    expect((missingPack as Error).message).toContain(`${'f'.repeat(64)}.pack`);

    const missingIndex = await store
      .readIndex(indexFileName('e'.repeat(64), false))
      .catch((error: unknown) => error);
    expect(missingIndex).toBeInstanceOf(ChunkMissingError);
    expect((missingIndex as ChunkMissingError).kind).toBe('index');

    const manifestBytes = Buffer.from('{"format":"lazybackup-chunks"}\n');
    await store.putManifest(chunkManifestName('db.sql.gz'), manifestBytes);
    await store.putManifest(`2026-12-16_03-00-00/${chunkManifestName('db.sql.gz')}`, Buffer.from('{"versioned":true}'));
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

    await store.deleteIndexes([indexAName]);
    expect((await store.listIndexes()).map((i) => i.name)).toEqual([indexBName]);
    await store.deletePacks([packA.packId]);
    expect((await store.listPacks()).map((p) => p.name)).toEqual([packB.packId]);

    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const oldPackTmp = path.join(packsDir, '.tmp-old-pack');
    const freshPackTmp = path.join(packsDir, '.tmp-fresh-pack');
    const oldIndexTmp = path.join(indexDir, '.tmp-old-index');
    const freshIndexTmp = path.join(indexDir, '.tmp-fresh-index');
    await fs.writeFile(oldPackTmp, 'old');
    await fs.utimes(oldPackTmp, oldTime, oldTime);
    await fs.writeFile(freshPackTmp, 'fresh');
    await fs.writeFile(oldIndexTmp, 'old');
    await fs.utimes(oldIndexTmp, oldTime, oldTime);
    await fs.writeFile(freshIndexTmp, 'fresh');
    await fs.writeFile(path.join(packsDir, 'unrelated.tmp'), 'keep');
    expect(await store.sweepTemp(60 * 60 * 1000)).toBe(2);
    await expect(fs.stat(oldPackTmp)).rejects.toThrow();
    await expect(fs.stat(oldIndexTmp)).rejects.toThrow();
    await expect(fs.stat(freshPackTmp)).resolves.toBeTruthy();
    await expect(fs.stat(freshIndexTmp)).resolves.toBeTruthy();
    await expect(fs.stat(path.join(packsDir, 'unrelated.tmp'))).resolves.toBeTruthy();
  });

  test('listings fail loudly when remote output was truncated', async () => {
    const truncatedSession: ChunkSshSession = {
      async execCommand() {
        return {
          code: 0,
          stdout: './abc\n…(output truncated)',
          stderr: '',
        };
      },
    };
    const store = createSshChunkStore({
      session: truncatedSession,
      basePath: '~/dest',
      commandTarget: TARGET,
      streamFile: async () => ({ bytes: 0 }),
    });
    await expect(store.listPacks()).rejects.toThrow(/listing output was truncated/);
    await expect(store.listManifests()).rejects.toThrow(/listing output was truncated/);
  });

  test('falls back to wc -c sizes when the remote has no stat -c', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const fake = createFakeRemote(homeDir);
    const store = createSshChunkStore({
      session: fake.session,
      basePath: '~/dest',
      commandTarget: TARGET,
      streamFile: fake.streamFile,
    });
    const pack = makePack(21, 96);
    await store.putPack(pack.packId, await writePackSource(dir, 'wc.tmp', pack.bytes));
    const indexName = indexFileName(pack.packId, false);
    const indexBytes = Buffer.from('{"wc":true}');
    await store.putIndex(indexName, indexBytes);

    const noStatSession: ChunkSshSession = {
      async execCommand(command, options) {
        if (command.includes('stat -c')) {
          return { code: 1, stdout: '', stderr: 'stat: invalid option' };
        }
        return fake.session.execCommand(command, options);
      },
    };
    const fallbackStore = createSshChunkStore({
      session: noStatSession,
      basePath: '~/dest',
      commandTarget: TARGET,
      streamFile: fake.streamFile,
    });
    const packs = await fallbackStore.listPacks();
    expect(packs).toEqual([
      expect.objectContaining({ name: pack.packId, size: pack.bytes.length }),
    ]);
    const indexes = await fallbackStore.listIndexes();
    expect(indexes).toEqual([
      expect.objectContaining({ name: indexName, size: indexBytes.length }),
    ]);
  });

  test('putPack overwrites an existing orphan pack with the same id', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const { session, streamFile } = createFakeRemote(homeDir);
    const store = createSshChunkStore({
      session,
      basePath: '~/dest',
      commandTarget: TARGET,
      streamFile,
    });
    const good = makePack(31, 48);
    const packsDir = path.join(homeDir, 'dest', '.lazybackup-chunks', 'packs');
    await fs.mkdir(packsDir, { recursive: true });
    await fs.writeFile(
      path.join(packsDir, packFileName(good.packId)),
      Buffer.from('corrupt old pack bytes')
    );
    await store.putPack(
      good.packId,
      await writePackSource(dir, 'overwrite.tmp', good.bytes)
    );
    expect(
      (await fs.readFile(path.join(packsDir, packFileName(good.packId)))).equals(good.bytes)
    ).toBe(true);
    expect((await store.listPacks()).find((pack) => pack.name === good.packId)?.size).toBe(
      good.bytes.length
    );
  });

  test('putPack rejects a truncated remote upload before the atomic rename', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const fake = createFakeRemote(homeDir);
    const truncatedSession: ChunkSshSession = {
      async execCommand(command, options) {
        if (command.includes('cat > "$tmp"') && options?.stdinPath) {
          const full = await fs.readFile(options.stdinPath);
          const truncatedPath = path.join(dir, 'truncated.bin');
          await fs.writeFile(truncatedPath, full.subarray(0, Math.max(0, full.length - 3)));
          return fake.session.execCommand(command, { ...options, stdinPath: truncatedPath });
        }
        return fake.session.execCommand(command, options);
      },
    };
    const store = createSshChunkStore({
      session: truncatedSession,
      basePath: '~/dest',
      commandTarget: TARGET,
      streamFile: fake.streamFile,
    });
    const pack = makePack(7, 128);
    await expect(
      store.putPack(pack.packId, await writePackSource(dir, 'p.tmp', pack.bytes))
    ).rejects.toThrow(/uploaded size mismatch/);
    const packsDir = path.join(homeDir, 'dest', '.lazybackup-chunks', 'packs');
    expect(await fs.readdir(packsDir).catch(() => [])).toEqual([]);
  });

  test.skipIf(!Bun.which('sha256sum') && !Bun.which('shasum'))(
    'putIndex rejects a remote upload whose bytes changed before the rename',
    async () => {
      const dir = await tempDir();
      const homeDir = path.join(dir, 'home');
      await fs.mkdir(homeDir, { recursive: true });
      const fake = createFakeRemote(homeDir);
      const corruptedSession: ChunkSshSession = {
        async execCommand(command, options) {
          if (command.includes('cat > "$tmp"') && options?.stdin !== undefined) {
            const bytes = Buffer.from(options.stdin as Uint8Array);
            bytes[0] ^= 0x01;
            return fake.session.execCommand(command, { ...options, stdin: bytes });
          }
          return fake.session.execCommand(command, options);
        },
      };
      const store = createSshChunkStore({
        session: corruptedSession,
        basePath: '~/dest',
        commandTarget: TARGET,
        streamFile: fake.streamFile,
      });
      const name = indexFileName('a'.repeat(64), false);
      await expect(store.putIndex(name, Buffer.from('{"index":true}'))).rejects.toThrow(
        /uploaded sha256 mismatch/
      );
      const indexDir = path.join(homeDir, 'dest', '.lazybackup-chunks', 'index');
      expect(await fs.readdir(indexDir).catch(() => [])).toEqual([]);
    }
  );

  test('readPackRanges batches constant-size scripts with stdin lines; caps and integrity errors', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const raw = createFakeRemote(homeDir);
    const observed: Array<{ maxBytes?: number; stdin?: string | Buffer }> = [];
    const streamFile: SshChunkStreamFile = async (options) => {
      observed.push({ maxBytes: options.maxBytes, stdin: options.stdin });
      return raw.streamFile(options);
    };
    const store = createSshChunkStore({
      session: raw.session,
      basePath: path.join(homeDir, 'backups'),
      streamFile,
    });
    const packBytes = Buffer.allocUnsafe(300);
    for (let i = 0; i < packBytes.length; i += 1) packBytes[i] = i & 0xff;
    const packId = sha256(packBytes);
    await store.putPack(packId, await writePackSource(dir, 'many.tmp', packBytes));
    const callsBefore = raw.commands.length;
    const ranges = Array.from({ length: 300 }, (_, i) => ({ offset: i, length: 1 }));
    const slices = await store.readPackRanges(packId, ranges);
    expect(slices).toHaveLength(300);
    expect(slices[0]![0]).toBe(0);
    expect(slices[299]![0]).toBe(299 & 0xff);
    // 300 ranges are split into batches of up to 128, one command per batch.
    expect(raw.commands.length - callsBefore).toBe(3);
    expect(observed.map((entry) => entry.maxBytes)).toEqual([128, 128, 44]);
    expect(
      observed.map((entry) => String(entry.stdin).trim().split('\n').length)
    ).toEqual([128, 128, 44]);
    for (const command of raw.commands.slice(-3)) {
      expect(command.length).toBeLessThan(1000);
      expect(command).toContain('while read -r p o l');
    }

    await expect(
      store.readPackRanges(packId, [{ offset: 290, length: 20 }])
    ).rejects.toThrow(/integrity/i);
    await expect(
      store.readPackRanges(packId, [{ offset: 0, length: MAX_PACK_BYTES + 1 }])
    ).rejects.toThrow(/exceeds maximum/);
    await expect(
      store.readPackRanges(packId, [
        { offset: 0, length: MAX_PACK_BYTES / 2 + 1 },
        { offset: 0, length: MAX_PACK_BYTES / 2 + 1 },
      ])
    ).rejects.toThrow(/batch exceeds maximum/);

    const extraStore = createSshChunkStore({
      session: raw.session,
      basePath: path.join(homeDir, 'backups'),
      streamFile: async ({ outputPath }) => {
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        await fs.writeFile(outputPath, Buffer.alloc(10, 1));
        return { bytes: 10 };
      },
    });
    await expect(
      extraStore.readPackRanges(packId, [{ offset: 0, length: 5 }])
    ).rejects.toThrow(/integrity|exceeds/i);
  });

  test('readIndex/manifest reads are capped, name validation rejects unsafe values, failed writes leave no temp', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const raw = createFakeRemote(homeDir);
    const observed: Array<{ maxBytes?: number }> = [];
    const streamFile: SshChunkStreamFile = async (options) => {
      observed.push({ maxBytes: options.maxBytes });
      return raw.streamFile(options);
    };
    const basePath = path.join(homeDir, 'caps');
    const store = createSshChunkStore({
      session: raw.session,
      basePath,
      streamFile,
    });
    const indexName = indexFileName('a'.repeat(64), false);
    await store.putIndex(indexName, Buffer.from('{}'));
    const indexPath = path.join(basePath, '.lazybackup-chunks', 'index', indexName);
    await fs.truncate(indexPath, MAX_INDEX_BYTES + 1);
    await expect(store.readIndex(indexName)).rejects.toThrow(/exceed/i);
    expect(observed[observed.length - 1]!.maxBytes).toBe(MAX_INDEX_BYTES);

    const commandsBefore = raw.commands.length;
    await expect(store.putPack('bad', path.join(dir, 'nope'))).rejects.toThrow(
      /Invalid pack id/
    );
    await expect(store.putIndex('../evil.idx', Buffer.from('x'))).rejects.toThrow(
      /Invalid chunk index name/
    );
    await expect(store.readIndex('../evil.idx')).rejects.toThrow(
      /Invalid chunk index name/
    );
    await expect(
      store.readPackRanges('bad', [{ offset: 0, length: 1 }])
    ).rejects.toThrow(/Invalid pack id/);
    await expect(store.deletePacks(['bad'])).rejects.toThrow(/Invalid pack id/);
    await expect(store.deleteIndexes(['bad.idx'])).rejects.toThrow(
      /Invalid chunk index name/
    );
    expect(raw.commands.length).toBe(commandsBefore);

    // Failed putPack: a regular file blocks creating the packs directory.
    const failBase = path.join(homeDir, 'fail-pack');
    const failStoreDir = path.join(failBase, '.lazybackup-chunks');
    await fs.mkdir(failStoreDir, { recursive: true });
    await fs.writeFile(path.join(failStoreDir, 'packs'), 'blocker');
    const failPackStore = createSshChunkStore({
      session: raw.session,
      basePath: failBase,
      streamFile,
    });
    const packBytes = Buffer.from('will-fail');
    const packId = sha256(packBytes);
    await expect(
      failPackStore.putPack(packId, await writePackSource(dir, 'fail.tmp', packBytes))
    ).rejects.toThrow(/Failed to upload pack/);
    await expect(
      fs.stat(path.join(failStoreDir, 'packs', packFileName(packId)))
    ).rejects.toThrow();
    const failEntries = await fs.readdir(failStoreDir).catch(() => []);
    expect(failEntries.filter((name) => name.startsWith('.tmp-'))).toEqual([]);

    // Failed putIndex: a regular file blocks creating the index directory.
    const failIndexBase = path.join(homeDir, 'fail-index');
    const failIndexStoreDir = path.join(failIndexBase, '.lazybackup-chunks');
    await fs.mkdir(failIndexStoreDir, { recursive: true });
    await fs.writeFile(path.join(failIndexStoreDir, 'index'), 'blocker');
    const failIndexStore = createSshChunkStore({
      session: raw.session,
      basePath: failIndexBase,
      streamFile,
    });
    await expect(
      failIndexStore.putIndex(indexName, Buffer.from('{}'))
    ).rejects.toThrow(/Failed to write chunk index/);
  });

  test('remote writes use umask 077 and 0600 modes for packs/indexes/manifests', async () => {
    const dir = await tempDir();
    const homeDir = path.join(dir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    const raw = createFakeRemote(homeDir);
    const store = createSshChunkStore({
      session: raw.session,
      basePath: path.join(homeDir, 'modes'),
      streamFile: raw.streamFile,
    });
    const packBytes = Buffer.from('private-pack');
    const packId = sha256(packBytes);
    await store.putPack(packId, await writePackSource(dir, 'private.tmp', packBytes));
    const indexName = indexFileName(packId, false);
    await store.putIndex(indexName, Buffer.from('{"private":true}'));
    const manifestName = chunkManifestName('private.sql.gz');
    await store.putManifest(manifestName, Buffer.from('{"manifest":true}'));

    expect(
      raw.commands.some(
        (command) => command.includes('umask 077') && command.includes('packs/.tmp-')
      )
    ).toBe(true);
    expect(
      raw.commands.some(
        (command) => command.includes('umask 077') && command.includes('index/.tmp-')
      )
    ).toBe(true);
    expect(
      raw.commands.some(
        (command) => command.includes('umask 077') && command.includes('cat > "$tmp"')
      )
    ).toBe(true);

    const baseDir = path.join(homeDir, 'modes');
    const storeDir = path.join(baseDir, '.lazybackup-chunks');
    expect(
      (await fs.stat(path.join(storeDir, 'packs', packFileName(packId)))).mode & 0o777
    ).toBe(0o600);
    expect((await fs.stat(path.join(storeDir, 'index', indexName))).mode & 0o777).toBe(
      0o600
    );
    expect((await fs.stat(path.join(baseDir, manifestName))).mode & 0o777).toBe(0o600);
    await store.dispose();
    await store.dispose();
  });

  test('land + materialize round-trip and missing pack error over SSH', async () => {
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
    expect(landed.stats.packsWritten).toBeGreaterThan(0);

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
    const indexDir = path.join(baseDir, '.lazybackup-chunks', 'index');
    const indexFiles = (await fs.readdir(indexDir)).filter((name) => name.endsWith('.idx'));
    let firstPackId: string | null = null;
    for (const name of indexFiles) {
      const index = JSON.parse(await fs.readFile(path.join(indexDir, name), 'utf8'));
      if (index.chunks.some((entry: [string, number, number]) => entry[0] === firstId)) {
        firstPackId = index.pack as string;
        break;
      }
    }
    expect(firstPackId).not.toBeNull();
    await fs.rm(
      path.join(baseDir, '.lazybackup-chunks', 'packs', packFileName(firstPackId!))
    );
    const error = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'vol.tar.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      outputDir: path.join(dir, 'out-missing'),
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      `Chunk ${firstId} referenced by vol.tar.gz.chunks.json is missing from ${store.label}`
    );
    expect((error as Error).message).toMatch(/unreadable chunk index/i);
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
});
