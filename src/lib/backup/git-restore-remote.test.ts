import { describe, expect, mock, test , afterAll} from 'bun:test';
import fs, { createWriteStream } from 'fs';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { createGzip, gunzipSync } from 'zlib';
import { pack } from 'tar-stream';

process.env.NEXT_RUNTIME = 'nodejs';

type Row = Record<string, unknown> | null;
let historyFixture: Row = null;

const targetServer = {
  id: 's2',
  name: 'Dest',
  host: 'dest.example',
  port: 22,
  username: 'backup',
  authType: 'key',
  password: null,
  privateKey: null,
  sshKeyId: null,
  systemKeyPath: null,
};

mock.module('@/lib/db', () => ({
  db: {
    query: {
      backupHistory: {
        findFirst: async () => historyFixture,
        findMany: async () => [],
      },
      servers: { findFirst: async () => targetServer },
      s3Profiles: { findFirst: async () => null },
      peers: { findFirst: async () => null },
      peerDeletes: { findFirst: async () => null },
    },
  },
}));

const commands: string[] = [];
const commandOptions: unknown[] = [];
const pushedPaths: string[] = [];
let prepareResponse: string | null = null;
let commitResponse: { code: number; stdout: string; stderr: string } | null = null;
let streamError: Error | null = null;

const fakeSsh = {
  execCommand: async (command: string, options?: unknown) => {
    commands.push(command);
    commandOptions.push(options);
    if (prepareResponse !== null) {
      return { code: 0, stdout: prepareResponse, stderr: '' };
    }
    if (command.includes('mktemp -d')) {
      return {
        code: 0,
        stdout: 'LB_TMP /srv/restore/.mirror.git.lazybackup-restore-AbC123\n',
        stderr: '',
      };
    }
    if (command.includes('LB_REPLACED')) {
      return commitResponse ?? { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  },
  dispose: () => {},
};

mock.module('@/lib/ssh', () => ({
  connectToServer: async () => fakeSsh,
  resolvePrivateKeyForServer: async () => 'PRIVATE KEY',
  writeTemporarySshIdentityFile: async () => ({
    path: '/tmp/lazybackup-test-key',
    cleanup: async () => {},
  }),
  getBackupTransportCapabilities: async () => ({
    rsyncAvailable: false,
    scpAvailable: true,
  }),
  pushFileToRemote: async (options: { remotePath: string }) => {
    pushedPaths.push(options.remotePath);
    return { method: 'scp' as const, stdout: '', stderr: '' };
  },
  pullFileFromRemote: async () => {},
  resolvePrivateKeyForSshKeyId: async () => null,
}));

const indexModule = await import(`./index.ts?real=${Date.now()}`);
const { restoreGitRepoBackup, restoreTransportDeps } = indexModule;

type StreamCall = { remoteCommand: string; inputPath?: string; bytes: Buffer };
const streamCalls: StreamCall[] = [];
restoreTransportDeps.streamFileToRemoteCommand = async (options: {
  remoteCommand: string;
  inputPath?: string;
  inputStream?: NodeJS.ReadableStream;
}) => {
  if (streamError) throw streamError;
  let bytes: Buffer;
  if (options.inputPath) {
    bytes = await fs.promises.readFile(options.inputPath);
  } else {
    const parts: Buffer[] = [];
    for await (const chunk of options.inputStream as AsyncIterable<Buffer>) parts.push(chunk);
    bytes = Buffer.concat(parts);
  }
  streamCalls.push({ remoteCommand: options.remoteCommand, inputPath: options.inputPath, bytes });
  return { stderr: '' };
};

async function writeGitArchive(archivePath: string): Promise<void> {
  const archive = pack();
  const writing = pipeline(archive, createGzip(), createWriteStream(archivePath));
  archive.entry({ type: 'directory', name: 'mirror.git/' });
  archive.entry(
    { type: 'file', name: 'mirror.git/HEAD' },
    'ref: refs/heads/main'
  );
  archive.finalize();
  await writing;
}

afterAll(async () => {
  // Module mocks are process-wide in Bun; restore full copies for later files.
  mock.restore();
  const freshDb = await import(`../db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
  const freshSsh = await import(`../ssh/index.ts?real=${Date.now()}`);
  mock.module('@/lib/ssh', () => freshSsh);
});

async function landDedupGitArchive(archive: string, destDir: string) {
  const { landChunkedArtifact, createLocalChunkStore, chunkManifestName } = await import(
    '@/lib/dedup'
  );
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

function resetCalls() {
  commands.length = 0;
  commandOptions.length = 0;
  pushedPaths.length = 0;
  streamCalls.length = 0;
  prepareResponse = null;
  commitResponse = null;
  streamError = null;
}

async function withStaging<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.DEDUP_ARCHIVE_STAGING;
  if (value === undefined) delete process.env.DEDUP_ARCHIVE_STAGING;
  else process.env.DEDUP_ARCHIVE_STAGING = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.DEDUP_ARCHIVE_STAGING;
    else process.env.DEDUP_ARCHIVE_STAGING = previous;
  }
}

describe('remote Git restore', () => {
  test('streams the archive over SSH stdin into tar (no remote temp file, no push)', async () => {
    resetCalls();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lbtest-git-remote-'));
    const archive = path.join(root, 'mirror.tar.gz');
    await writeGitArchive(archive);
    historyFixture = {
      id: 'h-git-remote',
      status: 'success',
      artifactPath: archive,
      backupConfig: {
        sourceType: 'git_repo',
        sourceKind: 'git',
        sourcePath: 'git-mirror',
        destinationKind: 'local',
      },
    };

    try {
      const controller = new AbortController();
      const result = await restoreGitRepoBackup('h-git-remote', {
        confirm: true,
        targetPath: '/srv/restore',
        targetServerId: 's2',
        allowRetarget: true,
        signal: controller.signal,
      });

      expect(result.targetPath).toBe('/srv/restore');
      expect(pushedPaths).toEqual([]);
      // The temp dir lives inside the destination, never on the target's /tmp.
      expect(commands[0]).toContain("mktemp -d '/srv/restore'/'.mirror.git.lazybackup-restore-XXXXXX'");
      expect(commands.join('\n')).not.toContain('/tmp/');
      expect(commands).toHaveLength(2);
      expect(streamCalls).toHaveLength(1);
      expect(streamCalls[0]!.remoteCommand).toContain(
        "tar -xzf - -C '/srv/restore/.mirror.git.lazybackup-restore-AbC123'"
      );
      expect(streamCalls[0]!.inputPath).toBe(archive);
      expect(streamCalls[0]!.bytes.equals(await fs.promises.readFile(archive))).toBe(true);
      expect(result.log).toContain('Transfer: tar stream over SSH (no temporary archive on the target)');
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  test('a deduplicated mirror streams from the chunk store in both modes', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lbtest-git-remote-dedup-'));
    const archive = path.join(root, 'mirror.tar.gz');
    await writeGitArchive(archive);
    const landed = await landDedupGitArchive(archive, path.join(root, 'dest'));
    historyFixture = {
      id: 'h-git-remote-dedup',
      status: 'success',
      artifactPath: landed.artifactPath,
      artifactSha256: landed.artifactSha256,
      backupConfig: {
        sourceType: 'git_repo',
        sourceKind: 'git',
        sourcePath: 'git-mirror',
        destinationKind: 'local',
        destinationPath: path.join(root, 'dest'),
        enableDedup: true,
      },
    };
    try {
      for (const mode of ['stream', 'stage'] as const) {
        resetCalls();
        const result = await withStaging(mode, () =>
          restoreGitRepoBackup('h-git-remote-dedup', {
            confirm: true,
            targetPath: '/srv/restore',
            targetServerId: 's2',
            allowRetarget: true,
          })
        );
        expect(result.log).toContain(
          mode === 'stream'
            ? 'Deduplicated restore: streaming the archive from the chunk store'
            : 'Deduplicated restore: staging the archive'
        );
        expect(pushedPaths).toEqual([]);
        expect(commands[0]).toContain("mktemp -d '/srv/restore'/'.mirror.git.lazybackup-restore-XXXXXX'");
        expect(commands.join('\n')).not.toContain('/tmp/');
        expect(streamCalls).toHaveLength(1);
        expect(streamCalls[0]!.remoteCommand).toContain(
          "tar -xzf - -C '/srv/restore/.mirror.git.lazybackup-restore-AbC123'"
        );
        expect(Boolean(streamCalls[0]!.inputPath)).toBe(mode === 'stage');
        expect(
          gunzipSync(streamCalls[0]!.bytes).equals(
            gunzipSync(await fs.promises.readFile(archive))
          )
        ).toBe(true);
      }
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  test('a deduplicated mirror restores locally from two stream passes', async () => {
    resetCalls();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lbtest-git-local-dedup-'));
    const archive = path.join(root, 'mirror.tar.gz');
    await writeGitArchive(archive);
    const landed = await landDedupGitArchive(archive, path.join(root, 'dest'));
    historyFixture = {
      id: 'h-git-local-dedup',
      status: 'success',
      artifactPath: landed.artifactPath,
      artifactSha256: landed.artifactSha256,
      backupConfig: {
        sourceType: 'git_repo',
        sourceKind: 'git',
        sourcePath: 'git-mirror',
        destinationKind: 'local',
        destinationPath: path.join(root, 'dest'),
        enableDedup: true,
      },
    };
    const target = path.join(root, 'restored');
    try {
      const result = await withStaging('stream', () =>
        restoreGitRepoBackup('h-git-local-dedup', {
          confirm: true,
          targetPath: target,
          allowRetarget: true,
        })
      );
      expect(result.log).toContain('Transfer: tar stream (no temporary archive)');
      expect(
        await fs.promises.readFile(path.join(target, 'mirror.git', 'HEAD'), 'utf8')
      ).toBe('ref: refs/heads/main');
      expect(streamCalls).toEqual([]);
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  test('refuses a non-bare existing remote mirror before streaming', async () => {
    resetCalls();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lbtest-git-remote-refuse-'));
    const archive = path.join(root, 'mirror.tar.gz');
    await writeGitArchive(archive);
    historyFixture = {
      id: 'h-git-remote-refuse',
      status: 'success',
      artifactPath: archive,
      backupConfig: {
        sourceType: 'git_repo',
        sourceKind: 'git',
        sourcePath: 'git-mirror',
        destinationKind: 'local',
      },
    };
    prepareResponse = 'LB_MIRROR_NOT_BARE\n';
    try {
      await expect(
        restoreGitRepoBackup('h-git-remote-refuse', {
          confirm: true,
          targetPath: '/srv/restore',
          targetServerId: 's2',
          allowRetarget: true,
        })
      ).rejects.toThrow(/does not look like a bare Git repository/);
      expect(streamCalls).toEqual([]);
      expect(commands).toHaveLength(1);
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  test('an extraction failure leaves the remote mirror unchanged and cleans the temp dir', async () => {
    resetCalls();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lbtest-git-remote-fail-'));
    const archive = path.join(root, 'mirror.tar.gz');
    await writeGitArchive(archive);
    historyFixture = {
      id: 'h-git-remote-fail',
      status: 'success',
      artifactPath: archive,
      backupConfig: {
        sourceType: 'git_repo',
        sourceKind: 'git',
        sourcePath: 'git-mirror',
        destinationKind: 'local',
      },
    };
    streamError = new Error('connection reset');
    try {
      let message = '';
      try {
        await restoreGitRepoBackup('h-git-remote-fail', {
          confirm: true,
          targetPath: '/srv/restore',
          targetServerId: 's2',
          allowRetarget: true,
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('unchanged');
      expect(message).not.toContain('partially restored');
      expect(streamCalls).toEqual([]);
      expect(commands).toHaveLength(2);
      expect(commands[1]).toContain(
        "rm -rf -- '/srv/restore/.mirror.git.lazybackup-restore-AbC123'"
      );
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  test('a failed commit rollback keeps the previous mirror and reports unchanged', async () => {
    resetCalls();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lbtest-git-remote-rollback-'));
    const archive = path.join(root, 'mirror.tar.gz');
    await writeGitArchive(archive);
    historyFixture = {
      id: 'h-git-remote-rollback',
      status: 'success',
      artifactPath: archive,
      backupConfig: {
        sourceType: 'git_repo',
        sourceKind: 'git',
        sourcePath: 'git-mirror',
        destinationKind: 'local',
      },
    };
    commitResponse = { code: 5, stdout: 'LB_COMMIT_ROLLED_BACK\n', stderr: 'mv failed' };
    try {
      await expect(
        restoreGitRepoBackup('h-git-remote-rollback', {
          confirm: true,
          targetPath: '/srv/restore',
          targetServerId: 's2',
          allowRetarget: true,
        })
      ).rejects.toThrow(/left unchanged/);
      expect(commands).toHaveLength(3);
      expect(commands[2]).toContain("rm -rf -- '/srv/restore/.mirror.git.lazybackup-restore-AbC123'");
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  test('logs one line when an existing remote mirror is replaced', async () => {
    resetCalls();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lbtest-git-remote-replace-'));
    const archive = path.join(root, 'mirror.tar.gz');
    await writeGitArchive(archive);
    historyFixture = {
      id: 'h-git-remote-replace',
      status: 'success',
      artifactPath: archive,
      backupConfig: {
        sourceType: 'git_repo',
        sourceKind: 'git',
        sourcePath: 'git-mirror',
        destinationKind: 'local',
      },
    };
    commitResponse = { code: 0, stdout: 'LB_REPLACED\n', stderr: '' };
    try {
      const result = await restoreGitRepoBackup('h-git-remote-replace', {
        confirm: true,
        targetPath: '/srv/restore',
        targetServerId: 's2',
        allowRetarget: true,
      });
      expect(
        result.log
          .split('\n')
          .filter((line) => line.includes('Replaced existing Git mirror'))
      ).toEqual(['Replaced existing Git mirror at dest.example:/srv/restore/mirror.git']);
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  test('an unsafe deduplicated mirror fails the check pass before the target exists', async () => {
    resetCalls();
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lbtest-git-unsafe-dedup-'));
    const archive = path.join(root, 'mirror.tar.gz');
    const tar = pack();
    const writing = pipeline(tar, createGzip(), createWriteStream(archive));
    tar.entry({ type: 'directory', name: 'mirror.git/' });
    tar.entry({ type: 'symlink', name: 'mirror.git/hooks', linkname: '/etc' });
    tar.finalize();
    await writing;
    const landed = await landDedupGitArchive(archive, path.join(root, 'dest'));
    historyFixture = {
      id: 'h-git-unsafe-dedup',
      status: 'success',
      artifactPath: landed.artifactPath,
      artifactSha256: landed.artifactSha256,
      backupConfig: {
        sourceType: 'git_repo',
        sourceKind: 'git',
        sourcePath: 'git-mirror',
        destinationKind: 'local',
        destinationPath: path.join(root, 'dest'),
        enableDedup: true,
      },
    };
    const target = path.join(root, 'restored');
    try {
      await expect(
        withStaging('stream', () =>
          restoreGitRepoBackup('h-git-unsafe-dedup', {
            confirm: true,
            targetPath: target,
            allowRetarget: true,
          })
        )
      ).rejects.toThrow(/absolute target/);
      await expect(fs.promises.lstat(target)).rejects.toThrow();
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
