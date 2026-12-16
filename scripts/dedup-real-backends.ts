#!/usr/bin/env bun
/**
 * Real-backend integration checks for native content-defined chunk dedup.
 *
 * Spins up throw-away Docker containers:
 *  - a real S3-compatible server (SeaweedFS; the MinIO Docker Hub repository
 *    is gone and quay.io/minio/minio requires auth, so SeaweedFS is the real
 *    S3 endpoint used here), and
 *  - an Alpine container running OpenSSH (BusyBox sh/find/stat/tar).
 *
 * Exercises `createS3ChunkStore` / `createSshChunkStore` through land,
 * materialize, GC, sweepIncoming, plus full `executeBackup` + restore on both
 * destinations. Every container, anonymous volume and temp directory is
 * removed on exit (also on failure/signals).
 *
 * Run from the repository root:
 *   bun run scripts/dedup-real-backends.ts
 *
 * The same cases power `src/lib/dedup/backends.real.test.ts`, which is skipped
 * unless `LB_REAL_BACKENDS=1`.
 */
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  ListBucketsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { execFile, spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { createGunzip, gzipSync, gunzipSync } from 'zlib';

const execFileAsync = promisify(execFile);

const S3_IMAGE = process.env.LB_REAL_S3_IMAGE || 'chrislusf/seaweedfs:latest';
const SSH_IMAGE = process.env.LB_REAL_SSH_IMAGE || 'alpine:latest';
const TAG = randomBytes(4).toString('hex');

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  fn: () => Promise<T>,
  options: { timeoutMs?: number; intervalMs?: number; label: string }
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) {
        const detail =
          lastError instanceof Error ? lastError.message : String(lastError);
        throw new Error(`${options.label} timed out after ${timeoutMs}ms: ${detail}`);
      }
      await sleep(intervalMs);
    }
  }
}

type ProcessResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

function runProcess(
  command: string,
  args: readonly string[],
  options: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }, options.timeoutMs);
    }
    child.stdout?.on('data', (chunk: unknown) => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.stderr?.on('data', (chunk: unknown) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.once('error', (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function docker(
  args: readonly string[],
  options: { timeoutMs?: number } = {}
): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync('docker', [...args], {
      timeout: options.timeoutMs ?? 180_000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8',
    });
    return { stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failed = error as {
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const detail = [failed.stderr, failed.stdout]
      .filter(Boolean)
      .join('\n')
      .trim();
    throw new Error(
      `docker ${args.join(' ')} failed: ${detail || failed.message || String(error)}`
    );
  }
}

async function ensureDockerImage(image: string): Promise<void> {
  try {
    await docker(['image', 'inspect', image]);
    return;
  } catch {
    // Not cached: pull it.
  }
  await docker(['pull', image], { timeoutMs: 300_000 });
}

async function mappedPort(container: string, containerPort: number): Promise<number> {
  return waitFor(
    async () => {
      const { stdout } = await docker(['port', container, `${containerPort}/tcp`]);
      const first = stdout
        .split('\n')
        .map((line) => line.trim())
        .find(Boolean);
      if (!first) throw new Error('no published port');
      const match = /:(\d+)$/.exec(first);
      if (!match) throw new Error(`unexpected docker port output: ${first}`);
      return Number(match[1]);
    },
    { label: `docker port ${container}:${containerPort}`, timeoutMs: 15_000 }
  );
}

async function removeContainer(name: string | null): Promise<void> {
  if (!name) return;
  await docker(['rm', '-f', '-v', name]).catch(() => {});
}

async function makeTempRoot(): Promise<string> {
  const preferred = '/tmp/opencode';
  try {
    await fs.mkdir(preferred, { recursive: true });
    return await fs.mkdtemp(path.join(preferred, 'lazybackup-real-'));
  } catch {
    return fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-real-'));
  }
}

export type RealBackendsContext = {
  tmpRoot: string;
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    container: string;
    image: string;
  };
  ssh: {
    host: string;
    port: number;
    username: string;
    container: string;
    image: string;
    privateKey: string;
    privateKeyPath: string;
    publicKey: string;
  };
  stop: () => Promise<void>;
};

const ENV_KEYS = [
  'NEXT_RUNTIME',
  'ALLOW_PRIVATE_S3_ENDPOINTS',
  'DATABASE_URL',
  'BACKUP_STORAGE_PATH',
  'LAZYBACKUP_KNOWN_HOSTS',
  'SSH_KEYS_PATH',
] as const;

function snapshotEnv(): Partial<Record<(typeof ENV_KEYS)[number], string>> {
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
  for (const key of ENV_KEYS) {
    if (process.env[key] !== undefined) saved[key] = process.env[key];
  }
  return saved;
}

function restoreEnv(saved: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

async function startS3(tmpRoot: string): Promise<RealBackendsContext['s3']> {
  await ensureDockerImage(S3_IMAGE);
  const suffix = randomBytes(3).toString('hex');
  const container = `lb-real-s3-${process.pid}-${suffix}`;
  const configDir = path.join(tmpRoot, 's3-config');
  await fs.mkdir(configDir, { recursive: true });
  const accessKeyId = `lbaccess${suffix}`;
  const secretAccessKey = `lbsecret${suffix}${suffix}key`;
  const bucket = `lb-dedup-${suffix}`;
  const configPath = path.join(configDir, 's3.json');
  await fs.writeFile(
    configPath,
    JSON.stringify(
      {
        identities: [
          {
            name: 'lazybackup-real-test',
            credentials: [{ accessKey: accessKeyId, secretKey: secretAccessKey }],
            actions: ['Admin', 'Read', 'Write'],
          },
        ],
      },
      null,
      2
    ),
    { mode: 0o600 }
  );

  await docker([
    'run',
    '-d',
    '--name',
    container,
    '-p',
    '127.0.0.1::8333',
    '-v',
    `${configDir}:/config:ro`,
    S3_IMAGE,
    'server',
    '-dir=/data',
    '-s3',
    '-s3.port=8333',
    '-s3.config=/config/s3.json',
    '-master.port=9333',
    '-volume.port=8080',
    '-filer',
    '-filer.port=8888',
    '-master.volumeSizeLimitMB=128',
  ]);

  try {
    const port = await mappedPort(container, 8333);
    const endpoint = `http://127.0.0.1:${port}`;
    const setup = new S3Client({
      endpoint,
      region: 'us-east-1',
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      maxAttempts: 1,
    });
    try {
      await waitFor(
        async () => {
          await setup.send(new ListBucketsCommand({}));
        },
        { timeoutMs: 45_000, intervalMs: 400, label: 'SeaweedFS S3 ready' }
      );
      try {
        await setup.send(new CreateBucketCommand({ Bucket: bucket }));
      } catch (error) {
        const name = (error as { name?: string })?.name;
        if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') {
          throw error;
        }
      }
    } finally {
      setup.destroy();
    }
    return {
      endpoint,
      region: 'us-east-1',
      bucket,
      accessKeyId,
      secretAccessKey,
      container,
      image: S3_IMAGE,
    };
  } catch (error) {
    await removeContainer(container);
    const logs = await docker(['logs', '--tail', '40', container]).catch(() => ({
      stdout: '',
      stderr: '',
    }));
    const tail = `${logs.stderr}\n${logs.stdout}`.trim();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}${
        tail ? `\n--- ${container} logs ---\n${tail}` : ''
      }`
    );
  }
}

async function startSsh(
  tmpRoot: string
): Promise<RealBackendsContext['ssh']> {
  await ensureDockerImage(SSH_IMAGE);
  const suffix = randomBytes(3).toString('hex');
  const container = `lb-real-ssh-${process.pid}-${suffix}`;
  const sshDir = path.join(tmpRoot, 'ssh');
  await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });
  const privateKeyPath = path.join(sshDir, 'id_ed25519');
  await execFileAsync('ssh-keygen', [
    '-t',
    'ed25519',
    '-N',
    '',
    '-f',
    privateKeyPath,
    '-q',
  ]);
  await fs.chmod(privateKeyPath, 0o600);
  const privateKey = await fs.readFile(privateKeyPath, 'utf8');
  const publicKey = (await fs.readFile(`${privateKeyPath}.pub`, 'utf8')).trim();

  const sshdConfig = [
    'Port 22',
    'HostKey /etc/ssh/ssh_host_ed25519_key',
    'PermitRootLogin yes',
    'PubkeyAuthentication yes',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'AuthorizedKeysFile .ssh/authorized_keys',
    'PidFile /run/sshd.pid',
    'UseDNS no',
    'LogLevel ERROR',
  ].join('\n');
  const sshdConfigPath = path.join(sshDir, 'sshd_config');
  await fs.writeFile(sshdConfigPath, `${sshdConfig}\n`, { mode: 0o600 });
  const authorizedKeysPath = path.join(sshDir, 'authorized_keys');
  await fs.writeFile(authorizedKeysPath, `${publicKey}\n`, { mode: 0o600 });

  await docker([
    'run',
    '-d',
    '--name',
    container,
    '-p',
    '127.0.0.1::22',
    SSH_IMAGE,
    'sleep',
    'infinity',
  ]);

  try {
    await docker(
      [
        'exec',
        container,
        'sh',
        '-c',
        'apk add --no-cache openssh-server >/tmp/apk.log 2>&1 && mkdir -p /root/.ssh /run/sshd && chmod 700 /root/.ssh',
      ],
      { timeoutMs: 180_000 }
    );
    await docker(['cp', sshdConfigPath, `${container}:/etc/ssh/sshd_config`]);
    await docker(['cp', authorizedKeysPath, `${container}:/root/.ssh/authorized_keys`]);
    await docker([
      'exec',
      container,
      'sh',
      '-c',
      [
        'chown -R root:root /root/.ssh',
        'chmod 700 /root/.ssh',
        'chmod 600 /root/.ssh/authorized_keys /etc/ssh/sshd_config',
        'ssh-keygen -A >/dev/null 2>&1',
        '/usr/sbin/sshd -t',
      ].join(' && '),
    ]);
    await docker([
      'exec',
      '-d',
      container,
      'sh',
      '-c',
      '/usr/sbin/sshd -D -e >/tmp/sshd.log 2>&1',
    ]);

    const port = await mappedPort(container, 22);
    await waitFor(
      async () => {
        const result = await runProcess(
          'ssh',
          [
            '-p',
            String(port),
            '-i',
            privateKeyPath,
            '-F',
            '/dev/null',
            '-o',
            'StrictHostKeyChecking=no',
            '-o',
            'UserKnownHostsFile=/dev/null',
            '-o',
            'BatchMode=yes',
            '-o',
            'LogLevel=ERROR',
            '-o',
            'ConnectTimeout=2',
            'root@127.0.0.1',
            'true',
          ],
          { timeoutMs: 8_000 }
        );
        if (result.code !== 0) {
          throw new Error(result.stderr.trim() || `ssh exit ${result.code}`);
        }
      },
      { timeoutMs: 30_000, intervalMs: 400, label: 'Alpine sshd ready' }
    );

    return {
      host: '127.0.0.1',
      port,
      username: 'root',
      container,
      image: SSH_IMAGE,
      privateKey,
      privateKeyPath,
      publicKey,
    };
  } catch (error) {
    const sshdLog = await docker(['exec', container, 'cat', '/tmp/sshd.log']).catch(
      () => ({ stdout: '', stderr: '' })
    );
    await removeContainer(container);
    const detail = sshdLog.stdout.trim();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}${
        detail ? `\n--- sshd log ---\n${detail}` : ''
      }`
    );
  }
}

export async function startRealBackends(): Promise<RealBackendsContext> {
  const savedEnv = snapshotEnv();
  const tmpRoot = await makeTempRoot();
  let s3Container: string | null = null;
  let sshContainer: string | null = null;
  try {
    const s3 = await startS3(tmpRoot);
    s3Container = s3.container;
    const ssh = await startSsh(tmpRoot);
    sshContainer = ssh.container;

    const storageRoot = path.join(tmpRoot, 'backups');
    await fs.mkdir(storageRoot, { recursive: true });
    process.env.NEXT_RUNTIME = 'nodejs';
    process.env.ALLOW_PRIVATE_S3_ENDPOINTS = 'true';
    process.env.DATABASE_URL = `file:${path.join(tmpRoot, 'data.db')}`;
    process.env.BACKUP_STORAGE_PATH = storageRoot;
    process.env.LAZYBACKUP_KNOWN_HOSTS = path.join(tmpRoot, 'known_hosts');
    process.env.SSH_KEYS_PATH = path.join(tmpRoot, 'ssh-keys');

    const { runMigration } = await import('@/lib/db/migrate');
    await runMigration();

    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      await removeContainer(sshContainer);
      await removeContainer(s3Container);
      restoreEnv(savedEnv);
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    };

    return {
      tmpRoot,
      s3,
      ssh,
      stop,
    };
  } catch (error) {
    await removeContainer(sshContainer);
    await removeContainer(s3Container);
    restoreEnv(savedEnv);
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

async function gunzipFileDigest(
  filePath: string
): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(filePath).pipe(createGunzip())) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    hash.update(bytes);
    size += bytes.length;
  }
  return { sha256: hash.digest('hex'), size };
}

/**
 * Deterministic mixed data: every 64 KiB block starts with a unique marker and
 * `randomPerBlock` bytes of PRNG data, the rest is zeroes (gzip-compressible).
 * FastCDC sees cut points right after the 64 KiB minimum inside the random
 * region, so chunking is stable and chunks are distinct across blocks.
 */
function makeDeterministicData(
  size: number,
  seed: number,
  randomPerBlock: number,
  blockSize = 64 * 1024
): Buffer {
  const buf = Buffer.alloc(size);
  let state = (seed >>> 0) || 0x9e3779b9;
  const next = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  for (
    let blockStart = 0, blockIndex = 0;
    blockStart < size;
    blockStart += blockSize, blockIndex += 1
  ) {
    const end = Math.min(size, blockStart + blockSize);
    const marker = Buffer.from(`blk:${blockIndex}:${seed}\n`);
    const markerEnd = Math.min(end, blockStart + marker.length);
    marker.copy(buf, blockStart, 0, markerEnd - blockStart);
    let pos = markerEnd;
    const randomEnd = Math.min(end, blockStart + randomPerBlock);
    while (pos + 4 <= randomEnd) {
      buf.writeUInt32LE(next(), pos);
      pos += 4;
    }
    while (pos < randomEnd) {
      buf[pos] = next() & 0xff;
      pos += 1;
    }
  }
  return buf;
}

async function makeOpenSshStack(ctx: RealBackendsContext): Promise<{
  session: {
    execCommand: (
      command: string,
      options?: { stdin?: string | Buffer; stdinPath?: string; signal?: AbortSignal }
    ) => Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
    putFile?: (localPath: string, remotePath: string) => Promise<void>;
  };
  realSession: { disposeAsync(): Promise<void>; dispose(): void };
  identityPath: string;
  cleanupIdentity: () => Promise<void>;
  commands: string[];
}> {
  const { openSshSession } = await import('@/lib/ssh/session');
  const { writeTemporarySshIdentityFile } = await import('@/lib/ssh/identity');
  const realSession = await openSshSession({
    host: ctx.ssh.host,
    port: ctx.ssh.port,
    username: ctx.ssh.username,
    authType: 'key',
    privateKey: ctx.ssh.privateKey,
  });
  const identity = await writeTemporarySshIdentityFile(ctx.ssh.privateKey);
  const commands: string[] = [];
  const session = {
    execCommand: (
      command: string,
      options?: { stdin?: string | Buffer; stdinPath?: string; signal?: AbortSignal }
    ) => {
      commands.push(command);
      return realSession.execCommand(command, options);
    },
    putFile: (localPath: string, remotePath: string) =>
      realSession.putFile(localPath, remotePath),
  };
  return {
    session,
    realSession,
    identityPath: identity.path,
    cleanupIdentity: identity.cleanup,
    commands,
  };
}

function sshCommandTarget(
  ctx: RealBackendsContext,
  identityKeyPath: string
): {
  username: string;
  host: string;
  port: number;
  identityKeyPath: string;
} {
  return {
    username: ctx.ssh.username,
    host: ctx.ssh.host,
    port: ctx.ssh.port,
    identityKeyPath,
  };
}

function s3Profile(ctx: RealBackendsContext) {
  return {
    endpoint: ctx.s3.endpoint,
    region: ctx.s3.region,
    bucket: ctx.s3.bucket,
    accessKeyId: ctx.s3.accessKeyId,
    secretAccessKey: ctx.s3.secretAccessKey,
    forcePathStyle: true,
  };
}

function makeRecordingS3ClientFactory(
  createS3Client: (profile: ReturnType<typeof s3Profile>) => Promise<S3Client>,
  puts: Array<{ checksum?: string }>
) {
  return async (profile: ReturnType<typeof s3Profile>): Promise<S3Client> => {
    const client = await createS3Client(profile);
    const wrapper = {
      send: async (command: unknown, options?: unknown) => {
        if (command instanceof PutObjectCommand) {
          puts.push({ checksum: command.input.ChecksumSHA256 });
        }
        return (client as unknown as {
          send(command: unknown, options?: unknown): Promise<unknown>;
        }).send(command, options);
      },
      destroy: () => client.destroy(),
    };
    return wrapper as unknown as S3Client;
  };
}

// ---------------------------------------------------------------------------
// S3 cases
// ---------------------------------------------------------------------------

async function caseS3PlainDedup(ctx: RealBackendsContext): Promise<string> {
  const {
    createS3ChunkStore,
    landChunkedArtifact,
    materializeChunkedArtifact,
    parseChunkManifest,
  } = await import('@/lib/dedup/index');
  const { createS3Client } = await import('@/lib/s3/index');
  const dir = path.join(ctx.tmpRoot, 's3-plain');
  await fs.mkdir(dir, { recursive: true });

  const raw = makeDeterministicData(12 * 1024 * 1024, 101, 32 * 1024);
  const gz = gzipSync(raw, { level: 6 });
  assert(
    gz.length > 2 * 1024 * 1024,
    `expected a several-MB .gz artifact, got ${gz.length} bytes`
  );
  const gzPath = path.join(dir, 'db.sql.gz');
  await fs.writeFile(gzPath, gz);

  const puts: Array<{ checksum?: string }> = [];
  const store = createS3ChunkStore({
    profile: s3Profile(ctx),
    prefix: `plain-${TAG}`,
    createClient: makeRecordingS3ClientFactory(createS3Client, puts),
  });

  const first = await landChunkedArtifact({
    localFilePath: gzPath,
    archiveName: 'db.sql.gz',
    store,
    manifestRelPath: 'db.sql.gz.chunks.json',
    encryption: null,
  });
  const manifest1 = parseChunkManifest(first.manifestBytes);
  assert(manifest1.rawSize === raw.length, 'manifest rawSize matches');
  assert(manifest1.contentSha256 === sha256(raw), 'manifest contentSha256 matches');
  assert(
    manifest1.encryption === null,
    'unencrypted manifest has encryption null'
  );
  assert(
    manifest1.chunks.length > 10,
    `expected many chunks, got ${manifest1.chunks.length}`
  );
  assert(
    first.stats.chunks === manifest1.chunks.length,
    'stats.chunks matches manifest'
  );
  assert(
    first.stats.uniqueChunks === first.stats.newChunks &&
      first.stats.reusedChunks === 0,
    'first land stores every unique chunk'
  );
  assert(
    first.stats.newChunks === manifest1.chunks.length,
    'all chunks unique in generated data'
  );

  // Every PutObject carried ChecksumSHA256 and none was retried without it.
  assert(
    puts.length === first.stats.newChunks + 1,
    `expected ${first.stats.newChunks + 1} PutObject calls (chunks + manifest), got ${puts.length} — checksum retry likely happened`
  );
  assert(
    puts.every((entry) => typeof entry.checksum === 'string' && entry.checksum.length > 0),
    'every PutObject sent a ChecksumSHA256 header'
  );

  const listed1 = await store.listChunks();
  assert(
    listed1.size === manifest1.chunks.length,
    `S3 listChunks has ${listed1.size}, expected ${manifest1.chunks.length}`
  );
  for (const [name, info] of listed1) {
    assert(info.size > 0, `chunk ${name} has non-zero size`);
    assert(info.mtimeMs > 0, `chunk ${name} has LastModified timestamp`);
  }
  const readManifest = await store.readManifest('db.sql.gz.chunks.json');
  assert(
    Buffer.from(readManifest).equals(first.manifestBytes),
    'readManifest returns exact manifest bytes'
  );

  const out1 = path.join(dir, 'out1');
  const materialized1 = await materializeChunkedArtifact({
    store,
    manifestRelPath: 'db.sql.gz.chunks.json',
    expectedManifestSha256: first.manifestSha256,
    outputDir: out1,
  });
  assert(
    gunzipSync(await fs.readFile(materialized1.localPath)).equals(raw),
    'materialized gz decompresses to the original bytes'
  );

  // Second land with a small tail change: nearly all chunks reused.
  const raw2 = Buffer.from(raw);
  raw2.write('changed-tail-for-dedup-test', raw2.length - 4096);
  const gz2 = gzipSync(raw2, { level: 6 });
  const gz2Path = path.join(dir, 'db2.sql.gz');
  await fs.writeFile(gz2Path, gz2);
  const second = await landChunkedArtifact({
    localFilePath: gz2Path,
    archiveName: 'db.sql.gz',
    store,
    manifestRelPath: 'db.sql.gz.chunks.json',
    encryption: null,
  });
  const manifest2 = parseChunkManifest(second.manifestBytes);
  assert(
    second.stats.newChunks > 0,
    'small change creates at least one new chunk'
  );
  assert(
    second.stats.newChunks <= 4 && second.stats.newChunks < second.stats.chunks,
    `small change should add few chunks, got ${second.stats.newChunks}/${second.stats.chunks}`
  );
  assert(
    second.stats.reusedChunks > 0,
    'second land reuses existing chunks'
  );
  assert(
    puts.length === first.stats.newChunks + 1 + second.stats.newChunks + 1,
    'second land only uploaded new chunks + its manifest with checksums'
  );
  assert(
    puts.every((entry) => typeof entry.checksum === 'string' && entry.checksum.length > 0),
    'all second-land PutObjects sent ChecksumSHA256'
  );
  const { chunkFileName } = await import('@/lib/dedup/index');
  const names1 = new Set(
    manifest1.chunks.map((id: string) => chunkFileName(id, false))
  );
  const names2 = new Set(
    manifest2.chunks.map((id: string) => chunkFileName(id, false))
  );
  const listed2 = await store.listChunks();
  const expectedStored = new Set([...names1, ...names2]).size;
  assert(
    listed2.size === expectedStored,
    `listChunks after second land is ${listed2.size}, expected ${expectedStored} (union of both manifests)`
  );
  const out2 = path.join(dir, 'out2');
  const materialized2 = await materializeChunkedArtifact({
    store,
    manifestRelPath: 'db.sql.gz.chunks.json',
    expectedManifestSha256: second.manifestSha256,
    outputDir: out2,
  });
  assert(
    gunzipSync(await fs.readFile(materialized2.localPath)).equals(raw2),
    'second materialized gz decompresses to modified bytes'
  );

  return `gz=${(gz.length / 1024 / 1024).toFixed(1)}MB chunks=${manifest1.chunks.length} secondNew=${second.stats.newChunks} reused=${second.stats.reusedChunks} PutObjectChecksumSHA256=${puts.length}`;
}

async function caseS3Encrypted(ctx: RealBackendsContext): Promise<string> {
  const {
    createS3ChunkStore,
    deriveChunkKey,
    landChunkedArtifact,
    materializeChunkedArtifact,
    parseChunkManifest,
  } = await import('@/lib/dedup/index');
  const { generateAgeKeyPair } = await import('@/lib/crypto/age');
  const { decryptLocalFile } = await import('@/lib/crypto/files');
  const dir = path.join(ctx.tmpRoot, 's3-enc');
  await fs.mkdir(dir, { recursive: true });

  const keys = await generateAgeKeyPair();
  const encryption = {
    recipients: [keys.recipient],
    chunkKey: deriveChunkKey(keys.identity, `real-backend-${TAG}`, [keys.recipient]),
  };
  const raw = makeDeterministicData(6 * 1024 * 1024, 202, 32 * 1024);
  const gzPath = path.join(dir, 'secret.tar.gz');
  await fs.writeFile(gzPath, gzipSync(raw, { level: 6 }));

  const store = createS3ChunkStore({
    profile: s3Profile(ctx),
    prefix: `enc-${TAG}`,
  });
  const landed = await landChunkedArtifact({
    localFilePath: gzPath,
    archiveName: 'secret.tar.gz',
    store,
    manifestRelPath: 'secret.tar.gz.chunks.json',
    encryption,
  });
  const manifest = parseChunkManifest(landed.manifestBytes);
  assert(manifest.encryption === 'age', 'manifest records age encryption');
  assert(manifest.rawSize === undefined, 'encrypted manifest hides rawSize');
  assert(
    manifest.contentSha256 === undefined,
    'encrypted manifest hides contentSha256'
  );
  assert(typeof manifest.sealed === 'string' && manifest.sealed.length > 0, 'manifest has sealed metadata');

  const listed = await store.listChunks();
  assert(
    listed.size === manifest.chunks.length,
    `encrypted listChunks size ${listed.size} matches manifest ${manifest.chunks.length}`
  );
  for (const name of listed.keys()) {
    assert(name.endsWith('.gz.age'), `encrypted chunk name ${name} ends .gz.age`);
  }
  const sampleName = [...listed.keys()][0]!;
  const sampleBytes = Buffer.from(await store.readChunk(sampleName));
  assert(
    sampleBytes.toString('utf8').startsWith('age-encryption.org/v1'),
    'encrypted chunk starts with age header'
  );
  assert(
    !(sampleBytes[0] === 0x1f && sampleBytes[1] === 0x8b),
    'encrypted chunk is not plaintext gzip'
  );

  const outDec = path.join(dir, 'out-dec');
  const materialized = await materializeChunkedArtifact({
    store,
    manifestRelPath: 'secret.tar.gz.chunks.json',
    expectedManifestSha256: landed.manifestSha256,
    outputDir: outDec,
    identities: [keys.identity],
  });
  assert(
    materialized.localPath.endsWith('secret.tar.gz'),
    'materialized plain path is secret.tar.gz'
  );
  assert(
    gunzipSync(await fs.readFile(materialized.localPath)).equals(raw),
    'decrypted+materialized gz decompresses to original bytes'
  );

  // Re-encrypted download: valid .age wrapper decryptable with the identity.
  const outReenc = path.join(dir, 'out-reenc');
  const reencrypted = await materializeChunkedArtifact({
    store,
    manifestRelPath: 'secret.tar.gz.chunks.json',
    outputDir: outReenc,
    identities: [keys.identity],
    reencryptRecipients: [keys.recipient],
  });
  assert(
    reencrypted.localPath.endsWith('.age'),
    `reencrypted artifact should end .age, got ${reencrypted.localPath}`
  );
  const ageBytes = await fs.readFile(reencrypted.localPath);
  assert(
    ageBytes.toString('utf8').startsWith('age-encryption.org/v1'),
    're-encrypted artifact is an age file'
  );
  const decryptedPath = path.join(dir, 'reenc-decrypted.tar.gz');
  await decryptLocalFile(reencrypted.localPath, [keys.identity], decryptedPath);
  assert(
    gunzipSync(await fs.readFile(decryptedPath)).equals(raw),
    're-encrypted .age decrypts to the original archive'
  );

  // Second land (depth-2 manifest) with identical content: keyed ids reuse all.
  const second = await landChunkedArtifact({
    localFilePath: gzPath,
    archiveName: 'secret-copy.tar.gz',
    store,
    manifestRelPath: '2026-12-16_00-00-00/secret-copy.tar.gz.chunks.json',
    encryption,
  });
  assert(
    second.stats.newChunks === 0 && second.stats.reusedChunks === manifest.chunks.length,
    `identical encrypted content should reuse all chunks, got new=${second.stats.newChunks} reused=${second.stats.reusedChunks}`
  );
  const manifests = await store.listManifests();
  assert(
    manifests.includes('secret.tar.gz.chunks.json') &&
      manifests.includes('2026-12-16_00-00-00/secret-copy.tar.gz.chunks.json'),
    `listManifests should include depth-1 and depth-2 manifests, got ${JSON.stringify(manifests)}`
  );
  const outCopy = path.join(dir, 'out-copy');
  const materializedCopy = await materializeChunkedArtifact({
    store,
    manifestRelPath: '2026-12-16_00-00-00/secret-copy.tar.gz.chunks.json',
    outputDir: outCopy,
    identities: [keys.identity],
  });
  assert(
    gunzipSync(await fs.readFile(materializedCopy.localPath)).equals(raw),
    'depth-2 encrypted manifest materializes to original bytes'
  );

  return `chunks=${manifest.chunks.length} reencrypted=ok depth2 manifests=${manifests.length}`;
}

async function caseS3Gc(ctx: RealBackendsContext): Promise<string> {
  const {
    ChunkMissingError,
    createS3ChunkStore,
    landChunkedArtifact,
    parseChunkManifest,
  } = await import('@/lib/dedup/index');
  const { createS3Client } = await import('@/lib/s3/index');
  const dir = path.join(ctx.tmpRoot, 's3-gc');
  await fs.mkdir(dir, { recursive: true });

  const raw = makeDeterministicData(4 * 1024 * 1024, 303, 32 * 1024);
  const raw2 = Buffer.from(raw);
  raw2.write('gc-changed-tail', raw2.length - 2048);
  const gz1Path = path.join(dir, 'one.sql.gz');
  const gz2Path = path.join(dir, 'two.sql.gz');
  await fs.writeFile(gz1Path, gzipSync(raw, { level: 6 }));
  await fs.writeFile(gz2Path, gzipSync(raw2, { level: 6 }));

  const store = createS3ChunkStore({
    profile: s3Profile(ctx),
    prefix: `gc-${TAG}`,
  });
  const { gcChunkStore } = await import('@/lib/dedup/index');
  const first = await landChunkedArtifact({
    localFilePath: gz1Path,
    archiveName: 'one.sql.gz',
    store,
    manifestRelPath: 'one.sql.gz.chunks.json',
    encryption: null,
  });
  const second = await landChunkedArtifact({
    localFilePath: gz2Path,
    archiveName: 'two.sql.gz',
    store,
    manifestRelPath: 'two.sql.gz.chunks.json',
    encryption: null,
  });
  const manifest1 = parseChunkManifest(first.manifestBytes);
  const manifest2 = parseChunkManifest(second.manifestBytes);
  const { chunkFileName } = await import('@/lib/dedup/index');
  const names1 = new Set(manifest1.chunks.map((id: string) => chunkFileName(id, false)));
  const names2 = new Set(manifest2.chunks.map((id: string) => chunkFileName(id, false)));
  const uniqueTo1 = [...names1].filter((name) => !names2.has(name));
  const uniqueTo2 = [...names2].filter((name) => !names1.has(name));
  const shared = [...names1].filter((name) => names2.has(name));
  assert(uniqueTo1.length > 0, 'first manifest has chunks unique to it');
  assert(shared.length > 0, 'manifests share chunks');
  assert(
    second.stats.reusedChunks > 0,
    'second GC artifact reuses shared chunks'
  );

  const kept = await gcChunkStore({ store, minAgeMs: 0 });
  assert(!kept.skipped && kept.deleted === 0, 'GC keeps all chunks while both manifests exist');
  assert(kept.manifests === 2, 'GC sees both manifests');
  assert(
    kept.referenced === new Set([...names1, ...names2]).size,
    'GC referenced count matches union'
  );

  const sizes = await store.listChunks();
  const expectedDeletedBytes = uniqueTo1.reduce(
    (sum: number, name: string) => sum + (sizes.get(name)?.size ?? 0),
    0
  );

  // Delete the first manifest directly in S3, then GC.
  const client = await createS3Client(s3Profile(ctx));
  try {
    const key = `gc-${TAG}/one.sql.gz.chunks.json`;
    await client.send(
      new DeleteObjectCommand({ Bucket: ctx.s3.bucket, Key: key })
    );
  } finally {
    client.destroy();
  }

  const collected = await gcChunkStore({ store, minAgeMs: 0 });
  assert(!collected.skipped, `GC should not skip: ${collected.reason ?? ''}`);
  assert(collected.manifests === 1, `GC should see 1 manifest, got ${collected.manifests}`);
  assert(
    collected.deleted === uniqueTo1.length,
    `GC deleted ${collected.deleted}, expected ${uniqueTo1.length} unique chunks`
  );
  assert(
    collected.deletedBytes === expectedDeletedBytes,
    `GC deletedBytes ${collected.deletedBytes}, expected ${expectedDeletedBytes}`
  );
  const after = await store.listChunks();
  assert(
    after.size === names2.size,
    `after GC listChunks=${after.size}, expected ${names2.size}`
  );
  assert(
    [...names2].every((name) => after.has(name)),
    'every chunk referenced by the remaining manifest survives GC'
  );
  assert(
    uniqueTo1.every((name) => !after.has(name)),
    'all chunks unique to the deleted manifest are gone'
  );
  assert(
    uniqueTo2.every((name) => after.has(name)),
    'chunks unique to the surviving manifest remain'
  );
  for (const name of uniqueTo1) {
    const error = await store.readChunk(name).catch((err: unknown) => err);
    assert(
      error instanceof ChunkMissingError,
      `reading GC-deleted chunk ${name} should throw ChunkMissingError, got ${String(error)}`
    );
  }
  const remainingName = [...names2][0]!;
  assert(
    Buffer.from(await store.readChunk(remainingName)).length > 0,
    'surviving chunk is readable'
  );

  // A broken manifest makes GC skip the whole destination (deletes nothing).
  await store.putManifest('broken.chunks.json', Buffer.from('not valid json'));
  const beforeSkip = await store.listChunks();
  const skipped = await gcChunkStore({ store, minAgeMs: 0 });
  assert(skipped.skipped, 'GC skips when a manifest cannot be parsed');
  const afterSkip = await store.listChunks();
  assert(
    afterSkip.size === beforeSkip.size,
    'skipped GC deletes nothing'
  );
  const cleanupClient = await createS3Client(s3Profile(ctx));
  try {
    await cleanupClient.send(
      new DeleteObjectCommand({
        Bucket: ctx.s3.bucket,
        Key: `gc-${TAG}/broken.chunks.json`,
      })
    );
  } finally {
    cleanupClient.destroy();
  }

  return `before=${names1.size + uniqueTo2.length} manifests=2 deleted=${collected.deleted} deletedBytes=${collected.deletedBytes} remaining=${after.size}`;
}

async function insertConfigAndHistory(
  config: {
    id: string;
    name: string;
    sourceKind: string;
    sourcePath: string;
    destinationKind: string;
    destinationPath: string;
    destinationS3ProfileId?: string | null;
    destinationServerId?: string | null;
    enableEncryption?: boolean;
    enableDedup?: boolean;
    sourceType?: string;
  },
  historyId: string
): Promise<void> {
  const { db } = await import('@/lib/db');
  const { backupConfigs, backupHistory } = await import('@/lib/db/schema');
  const { buildRestoreSnapshot } = await import('@/lib/backup/restore-snapshot');
  await db.insert(backupConfigs).values({
    id: config.id,
    name: config.name,
    sourceKind: config.sourceKind as 'local',
    sourceType: (config.sourceType ?? 'path') as 'path',
    sourcePath: config.sourcePath,
    destinationKind: config.destinationKind as 'local',
    destinationPath: config.destinationPath,
    destinationS3ProfileId: config.destinationS3ProfileId ?? null,
    destinationServerId: config.destinationServerId ?? null,
    schedule: '0 0 * * *',
    enabled: true,
    enableEncryption: Boolean(config.enableEncryption),
    enableDedup: Boolean(config.enableDedup),
    deleteExtraneous: false,
    enableVersioning: false,
    versionsToKeep: 5,
    enableFileRetention: false,
  });
  const snapshot = buildRestoreSnapshot(config as Parameters<typeof buildRestoreSnapshot>[0]);
  await db.insert(backupHistory).values({
    id: historyId,
    configId: config.id,
    startTime: new Date(),
    status: 'running',
    configSnapshot: JSON.stringify(snapshot),
  });
}

async function readHistoryRow(id: string) {
  const { db } = await import('@/lib/db');
  const { backupHistory } = await import('@/lib/db/schema');
  const { eq } = await import('drizzle-orm');
  const row = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, id),
  });
  if (!row) throw new Error(`history row ${id} not found`);
  return row;
}

function executionConfig(overrides: Record<string, unknown>) {
  return {
    name: 'Real e2e',
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    schedule: '0 0 * * *',
    enabled: true,
    enableEncryption: false,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: null,
    destinationPeer: null,
    sourceGitRepo: null,
    ...overrides,
  };
}

async function caseS3ExecuteBackupRestore(
  ctx: RealBackendsContext
): Promise<string> {
  const { db } = await import('@/lib/db');
  const { s3Profiles } = await import('@/lib/db/schema');
  const { executeBackup, restorePathBackup } = await import('@/lib/backup/index');
  const { createS3ChunkStore, parseChunkManifest, CHUNK_STORE_DIR } = await import(
    '@/lib/dedup/index'
  );
  const { eq } = await import('drizzle-orm');

  const profileId = `s3-real-profile-${TAG}`;
  const [profileRow] = await db
    .insert(s3Profiles)
    .values({
      id: profileId,
      name: 'Real SeaweedFS',
      ...s3Profile(ctx),
    })
    .returning();

  const sourceDir = path.join(ctx.tmpRoot, `s3-e2e-src-${TAG}`);
  await fs.mkdir(sourceDir, { recursive: true });
  const big = makeDeterministicData(2 * 1024 * 1024, 404, 32 * 1024);
  await fs.writeFile(path.join(sourceDir, 'big.bin'), big);
  await fs.writeFile(path.join(sourceDir, 'zz-note.txt'), 'version one\n');

  const configValues = {
    id: `cfg-s3-e2e-${TAG}`,
    name: `S3 dedup e2e ${TAG}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: sourceDir,
    destinationKind: 's3',
    destinationPath: `e2e/s3-${TAG}`,
    destinationS3ProfileId: profileId,
    enableEncryption: false,
    enableDedup: true,
  };
  const history1 = `hist-s3-e2e-1-${TAG}`;
  const history2 = `hist-s3-e2e-2-${TAG}`;
  await insertConfigAndHistory(configValues, history1);
  const config = executionConfig({
    ...configValues,
    destinationS3Profile: profileRow,
  });

  await executeBackup(config as never, history1);
  const row1 = await readHistoryRow(history1);
  assert(row1.status === 'success', `first S3 backup failed: ${row1.errorMessage ?? row1.logOutput}`);
  assert(
    row1.artifactPath?.startsWith(`s3://${ctx.s3.bucket}/e2e/s3-${TAG}/`) &&
      row1.artifactPath.endsWith('.chunks.json'),
    `unexpected S3 artifactPath: ${row1.artifactPath}`
  );
  assert(
    row1.logOutput?.includes('Deduplicated storage:'),
    'backup log mentions deduplicated storage'
  );
  assert(/^[0-9a-f]{64}$/.test(row1.artifactSha256 ?? ''), 'history has manifest sha256');
  assert((row1.totalSize ?? 0) > 0 && (row1.transferredSize ?? 0) > 0, 'backup sizes recorded');

  const manifestKey = row1.artifactPath!.slice(
    `s3://${ctx.s3.bucket}/`.length
  );
  const manifestBytes = await (async () => {
    const { createS3Client } = await import('@/lib/s3/index');
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const client = await createS3Client(s3Profile(ctx));
    try {
      const result = await client.send(
        new GetObjectCommand({ Bucket: ctx.s3.bucket, Key: manifestKey })
      );
      return Buffer.from(await result.Body!.transformToByteArray());
    } finally {
      client.destroy();
    }
  })();
  const manifest = parseChunkManifest(manifestBytes);
  assert(manifest.chunks.length > 5, 'e2e manifest has multiple chunks');
  const store = createS3ChunkStore({
    profile: s3Profile(ctx),
    prefix: `e2e/s3-${TAG}`,
  });
  const chunks = await store.listChunks();
  assert(
    chunks.size === new Set(manifest.chunks).size,
    `S3 chunk store count ${chunks.size} matches manifest unique chunks`
  );

  // Second run with a tiny change.
  await fs.writeFile(path.join(sourceDir, 'zz-note.txt'), 'version two\n');
  await db.insert(await import('@/lib/db/schema').then((m) => m.backupHistory)).values({
    id: history2,
    configId: configValues.id,
    startTime: new Date(),
    status: 'running',
    configSnapshot: JSON.stringify(
      (await import('@/lib/backup/restore-snapshot')).buildRestoreSnapshot(
        configValues as never
      )
    ),
  });
  await executeBackup(config as never, history2);
  const row2 = await readHistoryRow(history2);
  assert(row2.status === 'success', `second S3 backup failed: ${row2.errorMessage ?? row2.logOutput}`);
  assert(
    (row2.transferredSize ?? 0) < (row1.totalSize ?? 0),
    `second run transferred ${row2.transferredSize}, first total ${row1.totalSize}`
  );
  assert(
    row2.logOutput?.includes('Deduplicated storage:'),
    'second log mentions deduplicated storage'
  );

  const restoreTarget = path.join(ctx.tmpRoot, `s3-e2e-restore-${TAG}`);
  const restored = await restorePathBackup(history2, {
    confirm: true,
    targetPath: restoreTarget,
    allowRetarget: true,
  });
  assert(restored.targetPath === restoreTarget, 'restore reported target path');
  assert(
    (await fs.readFile(path.join(restoreTarget, 'big.bin'))).equals(big),
    'restored big.bin matches source'
  );
  assert(
    (await fs.readFile(path.join(restoreTarget, 'zz-note.txt'), 'utf8')) ===
      'version two\n',
    'restored note is version two'
  );

  // Ensure old history is not accidentally using local chunk store.
  const top = await fs.readdir(path.join(ctx.tmpRoot, 'backups'));
  assert(
    !top.includes(CHUNK_STORE_DIR),
    'S3 dedup backup did not write chunks to local storage root'
  );
  await db.delete(s3Profiles).where(eq(s3Profiles.id, profileId)).catch(() => {});

  return `manifest ${manifestKey} chunks=${manifest.chunks.length} firstTransferred=${row1.transferredSize} secondTransferred=${row2.transferredSize}`;
}

async function caseS3EncryptedExecuteBackupRestore(
  ctx: RealBackendsContext
): Promise<string> {
  const { db } = await import('@/lib/db');
  const { s3Profiles, ageKeys } = await import('@/lib/db/schema');
  const {
    executeBackup,
    restorePathBackup,
    resolveLocalRestoreArtifact,
  } = await import('@/lib/backup/index');
  const { createS3ChunkStore } = await import('@/lib/dedup/index');
  const { generateAgeKeyPair } = await import('@/lib/crypto/age');
  const { decryptLocalFile } = await import('@/lib/crypto/files');
  const { eq } = await import('drizzle-orm');

  const profileId = `s3-enc-profile-${TAG}`;
  const [profileRow] = await db
    .insert(s3Profiles)
    .values({
      id: profileId,
      name: 'Real SeaweedFS enc',
      ...s3Profile(ctx),
    })
    .returning();
  const keys = await generateAgeKeyPair();
  await db.insert(ageKeys).values({
    id: `age-real-${TAG}`,
    label: 'Real backend key',
    identity: keys.identity,
    recipient: keys.recipient,
    status: 'active',
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const sourceDir = path.join(ctx.tmpRoot, `s3-enc-e2e-src-${TAG}`);
  await fs.mkdir(sourceDir, { recursive: true });
  const data = makeDeterministicData(1024 * 1024, 505, 32 * 1024);
  await fs.writeFile(path.join(sourceDir, 'secret.bin'), data);
  await fs.writeFile(path.join(sourceDir, 'note.txt'), 'top secret\n');

  const configValues = {
    id: `cfg-s3-enc-e2e-${TAG}`,
    name: `S3 enc dedup e2e ${TAG}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: sourceDir,
    destinationKind: 's3',
    destinationPath: `e2e/s3-enc-${TAG}`,
    destinationS3ProfileId: profileId,
    enableEncryption: true,
    enableDedup: true,
  };
  const historyId = `hist-s3-enc-e2e-${TAG}`;
  await insertConfigAndHistory(configValues, historyId);
  const config = executionConfig({
    ...configValues,
    destinationS3Profile: profileRow,
  });

  await executeBackup(config as never, historyId);
  const row = await readHistoryRow(historyId);
  assert(row.status === 'success', `encrypted S3 backup failed: ${row.errorMessage ?? row.logOutput}`);
  assert(row.artifactPath?.endsWith('.chunks.json'), 'encrypted artifact is a chunk manifest');
  assert(row.logOutput?.includes('Deduplicated storage:'), 'log has dedup stats');
  assert(row.logOutput?.includes('Encryption: age'), 'log mentions age encryption');

  const store = createS3ChunkStore({
    profile: s3Profile(ctx),
    prefix: `e2e/s3-enc-${TAG}`,
  });
  const chunks = await store.listChunks();
  assert(chunks.size > 0, 'encrypted S3 store has chunks');
  for (const name of chunks.keys()) {
    assert(name.endsWith('.gz.age'), `S3 encrypted chunk ${name} ends .gz.age`);
  }

  const restoreTarget = path.join(ctx.tmpRoot, `s3-enc-e2e-restore-${TAG}`);
  await restorePathBackup(historyId, {
    confirm: true,
    targetPath: restoreTarget,
    allowRetarget: true,
  });
  assert(
    (await fs.readFile(path.join(restoreTarget, 'secret.bin'))).equals(data),
    'encrypted S3 restore reproduces secret.bin'
  );
  assert(
    (await fs.readFile(path.join(restoreTarget, 'note.txt'), 'utf8')) ===
      'top secret\n',
    'encrypted S3 restore reproduces note.txt'
  );

  const downloaded = await resolveLocalRestoreArtifact({
    artifactPath: row.artifactPath!,
    destinationKind: 's3',
    destinationS3Profile: profileRow,
    enableDedup: true,
    expectedSha256: row.artifactSha256,
    decrypt: false,
  });
  try {
    assert(
      downloaded.localPath.endsWith('.age'),
      `download of encrypted dedup artifact should be .age, got ${downloaded.localPath}`
    );
    const ageBytes = await fs.readFile(downloaded.localPath);
    assert(
      ageBytes.toString('utf8').startsWith('age-encryption.org/v1'),
      'downloaded artifact is a valid age file'
    );
    const decryptedPath = path.join(ctx.tmpRoot, `s3-enc-download-${TAG}.tar.gz`);
    await decryptLocalFile(downloaded.localPath, [keys.identity], decryptedPath);
    assert(
      gunzipSync(await fs.readFile(decryptedPath)).length > 0,
      'downloaded .age decrypts to a valid gzip archive'
    );
  } finally {
    if (downloaded.tempDir) {
      await fs.rm(downloaded.tempDir, { recursive: true, force: true });
    }
  }

  await db.delete(s3Profiles).where(eq(s3Profiles.id, profileId)).catch(() => {});
  return `chunks=${chunks.size} restore=ok download=.age ok`;
}

// ---------------------------------------------------------------------------
// SSH cases
// ---------------------------------------------------------------------------

async function caseSshBigLandMaterialize(
  ctx: RealBackendsContext
): Promise<string> {
  const {
    createSshChunkStore,
    landChunkedArtifact,
    materializeChunkedArtifact,
    parseChunkManifest,
  } = await import('@/lib/dedup/index');
  const dir = path.join(ctx.tmpRoot, 'ssh-big');
  await fs.mkdir(dir, { recursive: true });
  const stagingRoot = path.join(ctx.tmpRoot, 'ssh-big-staging');
  const stack = await makeOpenSshStack(ctx);
  let store: ReturnType<typeof createSshChunkStore> | null = null;

  try {
    // Confirm we are really talking to BusyBox (remote command portability).
    const busyboxResult = await stack.realSession.execCommand(
      'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; busybox | head -1'
    );
    assert(
      busyboxResult.code === 0 && /BusyBox/i.test(busyboxResult.stdout),
      `remote should be BusyBox, got ${busyboxResult.stdout} ${busyboxResult.stderr}`
    );

    const basePath = `~/backups dir ${TAG}`;
    store = createSshChunkStore({
      session: stack.session,
      basePath,
      commandTarget: sshCommandTarget(ctx, stack.identityPath),
      stagingRoot,
      autoFlushChunks: 300,
      autoFlushBytes: 64 * 1024 * 1024,
    });

    // ~512 MiB raw mixed data: FastCDC averages ~280 KiB/chunk here, so this
    // yields >1500 chunks while gzip stays ~65 MB (mostly zero/compressible).
    let raw: Buffer | null = makeDeterministicData(
      512 * 1024 * 1024,
      606,
      8 * 1024
    );
    const rawDigest = sha256(raw);
    const rawSize = raw.length;
    let gz: Buffer | null = gzipSync(raw, { level: 6 });
    const gzSize = gz.length;
    const gzPath = path.join(dir, 'big archive.tar.gz');
    await fs.writeFile(gzPath, gz);
    // Drop the big buffers before the transfer/materialize.
    raw = null;
    gz = null;

    const landed = await landChunkedArtifact({
      localFilePath: gzPath,
      archiveName: 'big archive.tar.gz',
      store,
      manifestRelPath: 'big archive.tar.gz.chunks.json',
      encryption: null,
    });
    const manifest = parseChunkManifest(landed.manifestBytes);
    assert(
      manifest.chunks.length > 1500,
      `expected >1500 chunks, got ${manifest.chunks.length}`
    );
    assert(
      landed.stats.newChunks === landed.stats.uniqueChunks &&
        landed.stats.newChunks > 1500,
      `expected >1500 new chunks, got ${JSON.stringify(landed.stats)}`
    );
    assert(manifest.rawSize === rawSize, 'manifest rawSize matches');
    assert(manifest.contentSha256 === rawDigest, 'manifest contentSha256 matches');

    const uploadCommands = stack.commands.filter((command) =>
      command.includes('tar xf - -C "$inc"')
    ).length;
    assert(
      uploadCommands >= 4,
      `expected several automatic flushes (>=4 uploads), got ${uploadCommands}`
    );
    const incomingLeftovers = await stack.realSession.execCommand(
      `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; find "$HOME"/'backups dir ${TAG}'/.lazybackup-chunks -maxdepth 1 -name '.incoming-*' -print`
    );
    assert(
      incomingLeftovers.code === 0 && incomingLeftovers.stdout.trim() === '',
      `incoming staging dirs left behind: ${incomingLeftovers.stdout}`
    );

    const listed = await store.listChunks();
    assert(
      listed.size === manifest.chunks.length,
      `listChunks=${listed.size}, expected ${manifest.chunks.length}`
    );
    const firstEntry = listed.values().next().value;
    assert(
      firstEntry && firstEntry.size > 0 && firstEntry.mtimeMs > 0,
      'BusyBox stat -c listing returned size and mtime'
    );
    const readBack = await store.readManifest('big archive.tar.gz.chunks.json');
    assert(
      Buffer.from(readBack).equals(landed.manifestBytes),
      'readManifest over SSH returns exact bytes'
    );

    const outDir = path.join(dir, 'out');
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: 'big archive.tar.gz.chunks.json',
      expectedManifestSha256: landed.manifestSha256,
      outputDir: outDir,
    });
    const digest = await gunzipFileDigest(materialized.localPath);
    assert(
      digest.sha256 === rawDigest && digest.size === rawSize,
      `materialized content mismatch: got size=${digest.size} sha=${digest.sha256}`
    );
    await store.dispose();
    const staged = await fs.readdir(stagingRoot).catch(() => []);
    assert(
      staged.length === 0,
      `local SSH staging root not cleaned: ${JSON.stringify(staged)}`
    );

    return `chunks=${manifest.chunks.length} uploadBatches=${uploadCommands} gz=${(gzSize / 1024 / 1024).toFixed(1)}MB listed=${listed.size}`;
  } finally {
    await store?.dispose().catch(() => {});
    await stack.cleanupIdentity().catch(() => {});
    await stack.realSession.disposeAsync().catch(() => {});
  }
}

async function caseSshGcSweepPaths(
  ctx: RealBackendsContext
): Promise<string> {
  const {
    ChunkMissingError,
    createSshChunkStore,
    landChunkedArtifact,
    materializeChunkedArtifact,
    parseChunkManifest,
  } = await import('@/lib/dedup/index');
  const { gcChunkStore } = await import('@/lib/dedup/index');
  const { chunkFileName } = await import('@/lib/dedup/index');
  const { remotePathShellWord } = await import('@/lib/ssh/rsync');
  const dir = path.join(ctx.tmpRoot, 'ssh-gc');
  await fs.mkdir(dir, { recursive: true });
  const stack = await makeOpenSshStack(ctx);
  let store: ReturnType<typeof createSshChunkStore> | null = null;

  try {
    const basePath = `~/backups with spaces ${TAG}`;
    store = createSshChunkStore({
      session: stack.session,
      basePath,
      commandTarget: sshCommandTarget(ctx, stack.identityPath),
      autoFlushChunks: 4,
    });

    const raw = makeDeterministicData(3 * 1024 * 1024, 707, 32 * 1024);
    const raw2 = Buffer.from(raw);
    raw2.write('ssh-gc-changed-tail', raw2.length - 2048);
    const gz1Path = path.join(dir, 'one.sql.gz');
    const gz2Path = path.join(dir, 'two.sql.gz');
    await fs.writeFile(gz1Path, gzipSync(raw, { level: 6 }));
    await fs.writeFile(gz2Path, gzipSync(raw2, { level: 6 }));

    const first = await landChunkedArtifact({
      localFilePath: gz1Path,
      archiveName: 'one.sql.gz',
      store,
      manifestRelPath: 'one.sql.gz.chunks.json',
      encryption: null,
    });
    // Depth-2 manifest path with a space in both the folder and archive name.
    const nestedRel = `version dir ${TAG}/two archive.sql.gz.chunks.json`;
    const second = await landChunkedArtifact({
      localFilePath: gz2Path,
      archiveName: 'two archive.sql.gz',
      store,
      manifestRelPath: nestedRel,
      encryption: null,
    });
    const manifest1 = parseChunkManifest(first.manifestBytes);
    const manifest2 = parseChunkManifest(second.manifestBytes);
    const names1 = new Set(
      manifest1.chunks.map((id: string) => chunkFileName(id, false))
    );
    const names2 = new Set(
      manifest2.chunks.map((id: string) => chunkFileName(id, false))
    );
    const uniqueTo1 = [...names1].filter((name) => !names2.has(name));
    assert(uniqueTo1.length > 0, 'first SSH manifest has unique chunks');
    assert(second.stats.reusedChunks > 0, 'second SSH land reuses chunks');

    const manifests = await store.listManifests();
    assert(
      manifests.includes('one.sql.gz.chunks.json') &&
        manifests.includes(nestedRel),
      `listManifests should include both paths, got ${JSON.stringify(manifests)}`
    );
    const nestedBytes = await store.readManifest(nestedRel);
    assert(
      Buffer.from(nestedBytes).equals(second.manifestBytes),
      'depth-2 manifest with spaces reads back exactly'
    );
    const outNested = path.join(dir, 'out-nested');
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath: nestedRel,
      expectedManifestSha256: second.manifestSha256,
      outputDir: outNested,
    });
    assert(
      materialized.localPath.endsWith('two archive.sql.gz'),
      'materialized archive with spaces has expected name'
    );
    assert(
      gunzipSync(await fs.readFile(materialized.localPath)).equals(raw2),
      'nested manifest materializes original modified bytes'
    );

    const sizes = await store.listChunks();
    const expectedDeletedBytes = uniqueTo1.reduce(
      (sum: number, name: string) => sum + (sizes.get(name)?.size ?? 0),
      0
    );

    const manifest1Remote = `${basePath}/one.sql.gz.chunks.json`;
    const removed = await stack.realSession.execCommand(
      `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; rm -f ${remotePathShellWord(manifest1Remote)}`
    );
    assert(removed.code === 0, `removing manifest1 failed: ${removed.stderr}`);

    const collected = await gcChunkStore({ store, minAgeMs: 0 });
    assert(!collected.skipped, `SSH GC skipped: ${collected.reason ?? ''}`);
    assert(collected.manifests === 1, `SSH GC manifests=${collected.manifests}`);
    assert(
      collected.deleted === uniqueTo1.length,
      `SSH GC deleted ${collected.deleted}, expected ${uniqueTo1.length}`
    );
    assert(
      collected.deletedBytes === expectedDeletedBytes,
      `SSH GC deletedBytes ${collected.deletedBytes}, expected ${expectedDeletedBytes}`
    );
    const after = await store.listChunks();
    assert(after.size === names2.size, `after SSH GC chunks=${after.size}, expected ${names2.size}`);
    assert(
      uniqueTo1.every((name) => !after.has(name)),
      'unique chunks of deleted manifest are gone'
    );
    assert(
      [...names2].every((name) => after.has(name)),
      'remaining manifest chunks still exist'
    );
    const missingError = await store.readChunk(uniqueTo1[0]!).catch((error: unknown) => error);
    assert(
      missingError instanceof ChunkMissingError,
      `missing SSH chunk should throw ChunkMissingError, got ${String(missingError)}`
    );

    // sweepIncoming: old staging dir removed, fresh kept, then 0 removes fresh too.
    const storeDirRemote = `${basePath}/.lazybackup-chunks`;
    const oldIncoming = `${storeDirRemote}/.incoming-old.${TAG}`;
    const freshIncoming = `${storeDirRemote}/.incoming-fresh.${TAG}`;
    const mkdirResult = await stack.realSession.execCommand(
      `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; mkdir -p ${remotePathShellWord(oldIncoming)} ${remotePathShellWord(freshIncoming)} && touch -t 202001010000 ${remotePathShellWord(oldIncoming)}`
    );
    assert(mkdirResult.code === 0, `creating incoming dirs failed: ${mkdirResult.stderr}`);
    const statResult = await stack.realSession.execCommand(
      `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; stat -c '%Y %n' ${remotePathShellWord(oldIncoming)} ${remotePathShellWord(freshIncoming)}`
    );
    assert(statResult.code === 0, `stat incoming dirs failed: ${statResult.stderr}`);

    await store.sweepIncoming(60_000);
    const oldExists = await stack.realSession.execCommand(
      `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; [ -d ${remotePathShellWord(oldIncoming)} ] && echo yes || echo no`
    );
    const freshExists = await stack.realSession.execCommand(
      `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; [ -d ${remotePathShellWord(freshIncoming)} ] && echo yes || echo no`
    );
    assert(
      oldExists.stdout.trim() === 'no',
      'sweepIncoming removes the old .incoming dir'
    );
    assert(
      freshExists.stdout.trim() === 'yes',
      'sweepIncoming keeps a fresh .incoming dir'
    );
    await store.sweepIncoming(0);
    const freshAfter = await stack.realSession.execCommand(
      `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; [ -d ${remotePathShellWord(freshIncoming)} ] && echo yes || echo no`
    );
    assert(
      freshAfter.stdout.trim() === 'no',
      'sweepIncoming(0) removes the fresh staging dir'
    );
    const leftovers = await stack.realSession.execCommand(
      `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; find ${remotePathShellWord(storeDirRemote)} -maxdepth 1 -name '.incoming-*' -print`
    );
    assert(
      leftovers.code === 0 && leftovers.stdout.trim() === '',
      `incoming leftovers after sweep: ${leftovers.stdout}`
    );

    return `deleted=${collected.deleted} remaining=${after.size} manifests=${manifests.length} sweep=ok`;
  } finally {
    await store?.dispose().catch(() => {});
    await stack.cleanupIdentity().catch(() => {});
    await stack.realSession.disposeAsync().catch(() => {});
  }
}

async function caseSshExecuteBackupRestore(
  ctx: RealBackendsContext
): Promise<string> {
  const { db } = await import('@/lib/db');
  const { servers } = await import('@/lib/db/schema');
  const { executeBackup, restorePathBackup } = await import('@/lib/backup/index');
  const { execFile } = await import('child_process');
  const execFileAsyncLocal = promisify(execFile);

  const serverId = `ssh-real-server-${TAG}`;
  const [serverRow] = await db
    .insert(servers)
    .values({
      id: serverId,
      name: `Alpine real ${TAG}`,
      host: ctx.ssh.host,
      port: ctx.ssh.port,
      username: ctx.ssh.username,
      authType: 'key',
      password: null,
      privateKey: ctx.ssh.privateKey,
      sshKeyId: null,
      systemKeyPath: null,
    })
    .returning();

  const sourceDir = path.join(ctx.tmpRoot, `ssh-e2e-src-${TAG}`);
  await fs.mkdir(sourceDir, { recursive: true });
  const big = makeDeterministicData(1024 * 1024, 808, 32 * 1024);
  await fs.writeFile(path.join(sourceDir, 'big.bin'), big);
  await fs.writeFile(path.join(sourceDir, 'zz-note.txt'), 'version one\n');

  const destinationPath = `~/lb dedup ${TAG}`;
  const configValues = {
    id: `cfg-ssh-e2e-${TAG}`,
    name: `SSH dedup e2e ${TAG}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: sourceDir,
    destinationKind: 'server',
    destinationPath,
    destinationServerId: serverId,
    enableEncryption: false,
    enableDedup: true,
  };
  const history1 = `hist-ssh-e2e-1-${TAG}`;
  const history2 = `hist-ssh-e2e-2-${TAG}`;
  await insertConfigAndHistory(configValues, history1);
  const config = executionConfig({
    ...configValues,
    destinationServer: serverRow,
  });

  await executeBackup(config as never, history1);
  const row1 = await readHistoryRow(history1);
  assert(row1.status === 'success', `first SSH backup failed: ${row1.errorMessage ?? row1.logOutput}`);
  assert(
    row1.artifactPath?.startsWith(`${destinationPath}/`) &&
      row1.artifactPath.endsWith('.chunks.json'),
    `unexpected SSH artifactPath: ${row1.artifactPath}`
  );
  assert(
    row1.logOutput?.includes('Deduplicated storage:'),
    'SSH backup log mentions deduplicated storage'
  );
  assert(/^[0-9a-f]{64}$/.test(row1.artifactSha256 ?? ''), 'SSH history has manifest sha256');
  assert((row1.totalSize ?? 0) > 0 && (row1.transferredSize ?? 0) > 0, 'SSH sizes recorded');

  await fs.writeFile(path.join(sourceDir, 'zz-note.txt'), 'version two\n');
  await db.insert(await import('@/lib/db/schema').then((m) => m.backupHistory)).values({
    id: history2,
    configId: configValues.id,
    startTime: new Date(),
    status: 'running',
    configSnapshot: JSON.stringify(
      (await import('@/lib/backup/restore-snapshot')).buildRestoreSnapshot(
        configValues as never
      )
    ),
  });
  await executeBackup(config as never, history2);
  const row2 = await readHistoryRow(history2);
  assert(row2.status === 'success', `second SSH backup failed: ${row2.errorMessage ?? row2.logOutput}`);
  assert(
    (row2.transferredSize ?? 0) < (row1.totalSize ?? 0),
    `second SSH run transferred ${row2.transferredSize}, first total ${row1.totalSize}`
  );

  const restoreTarget = path.join(ctx.tmpRoot, `ssh-e2e-restore-${TAG}`);
  const restored = await restorePathBackup(history2, {
    confirm: true,
    targetPath: restoreTarget,
    allowRetarget: true,
  });
  assert(restored.targetPath === restoreTarget, 'SSH restore reported target path');
  assert(
    (await fs.readFile(path.join(restoreTarget, 'big.bin'))).equals(big),
    'SSH restore reproduces big.bin'
  );
  assert(
    (await fs.readFile(path.join(restoreTarget, 'zz-note.txt'), 'utf8')) ===
      'version two\n',
    'SSH restore reproduces version two note'
  );

  // Keep local execFileAsync usage explicit: verify remote chunk store exists.
  const listed = await execFileAsyncLocal(
    'ssh',
    [
      '-p',
      String(ctx.ssh.port),
      '-i',
      ctx.ssh.privateKeyPath,
      '-F',
      '/dev/null',
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=/dev/null',
      '-o',
      'BatchMode=yes',
      '-o',
      'LogLevel=ERROR',
      'root@127.0.0.1',
      `find "$HOME"/'${destinationPath.slice(2)}'/.lazybackup-chunks -type f | wc -l`,
    ],
    { encoding: 'utf8', timeout: 15_000 }
  );
  const count = Number(listed.stdout.trim());
  assert(count > 0, `SSH chunk store should have files, got ${listed.stdout}`);

  return `artifact=${row1.artifactPath} firstTransferred=${row1.transferredSize} secondTransferred=${row2.transferredSize} remoteChunkFiles=${count}`;
}

// ---------------------------------------------------------------------------
// Case registry / runner
// ---------------------------------------------------------------------------

export type RealBackendCase = {
  name: string;
  run: (ctx: RealBackendsContext) => Promise<string>;
};

export const REAL_BACKEND_CASES: RealBackendCase[] = [
  { name: 'S3 plain land/dedup/materialize + ChecksumSHA256', run: caseS3PlainDedup },
  { name: 'S3 encrypted land/materialize/reencrypt + depth-2 manifest', run: caseS3Encrypted },
  { name: 'S3 GC after manifest delete + skip on broken manifest', run: caseS3Gc },
  { name: 'S3 executeBackup + restore (end to end)', run: caseS3ExecuteBackupRestore },
  { name: 'S3 encrypted executeBackup + restore + .age download', run: caseS3EncryptedExecuteBackupRestore },
  { name: 'SSH Alpine/BusyBox >1500 chunks multi-flush land/materialize', run: caseSshBigLandMaterialize },
  { name: 'SSH GC + sweepIncoming + ~/spaces manifest paths', run: caseSshGcSweepPaths },
  { name: 'SSH executeBackup + restore (end to end)', run: caseSshExecuteBackupRestore },
];

async function main(): Promise<void> {
  const filter = process.argv
    .slice(2)
    .find((arg) => arg.startsWith('--only='))
    ?.slice('--only='.length);
  const cases = filter
    ? REAL_BACKEND_CASES.filter((entry) => entry.name.includes(filter))
    : REAL_BACKEND_CASES;
  if (cases.length === 0) {
    console.error(`No cases match --only=${filter ?? ''}`);
    process.exit(2);
  }

  console.log(
    `Starting real backends: S3=${S3_IMAGE}, SSH=${SSH_IMAGE} (tag ${TAG})`
  );
  let ctx: RealBackendsContext | null = null;
  let interrupted = false;
  const onSignal = () => {
    interrupted = true;
    void (async () => {
      await ctx?.stop().catch(() => {});
      process.exit(130);
    })();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let passed = 0;
  let failed = 0;
  try {
    ctx = await startRealBackends();
    console.log(
      `Ready: S3 ${ctx.s3.endpoint} bucket=${ctx.s3.bucket}; SSH ${ctx.ssh.username}@${ctx.ssh.host}:${ctx.ssh.port} (${ctx.ssh.image})`
    );
    for (const entry of cases) {
      const started = Date.now();
      try {
        const detail = await entry.run(ctx);
        passed += 1;
        console.log(`PASS ${entry.name} (${Date.now() - started}ms) — ${detail}`);
      } catch (error) {
        failed += 1;
        const message = error instanceof Error ? error.stack ?? error.message : String(error);
        console.error(`FAIL ${entry.name} (${Date.now() - started}ms)\n${message}`);
      }
    }
  } catch (error) {
    failed += 1;
    console.error(
      `FAIL setup: ${error instanceof Error ? error.stack ?? error.message : String(error)}`
    );
  } finally {
    await ctx?.stop().catch((error) => {
      console.error(`Cleanup warning: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  console.log(`Summary: ${passed} passed, ${failed} failed, ${cases.length} total`);
  if (interrupted) process.exit(130);
  process.exit(failed > 0 ? 1 : 0);
}

if (import.meta.main) {
  await main();
}
