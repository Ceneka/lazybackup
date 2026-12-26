import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createWriteStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import { pack } from 'tar-stream';
import {
  isSingleFileRestoreTree,
  restoreSingleFileLocal,
  restoreSingleFileToS3,
  restoreSingleFileToServer,
  singleFileS3Key,
} from './single-file-restore';

let root: string;
const prevKnownHosts = process.env.LAZYBACKUP_KNOWN_HOSTS;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-single-file-test-'));
  process.env.LAZYBACKUP_KNOWN_HOSTS = path.join(root, 'known_hosts');
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  if (prevKnownHosts === undefined) delete process.env.LAZYBACKUP_KNOWN_HOSTS;
  else process.env.LAZYBACKUP_KNOWN_HOSTS = prevKnownHosts;
});

async function singleFileArchive(dir: string, name: string, body: string): Promise<string> {
  const archivePath = path.join(dir, `${name}.tar.gz`);
  const archive = pack();
  const writing = pipeline(archive, createGzip(), createWriteStream(archivePath));
  archive.entry({ name }, body);
  archive.finalize();
  await writing;
  return archivePath;
}

describe('single-file path restore', () => {
  test('a single-file archive resolves to a file tree and restores to the exact local path', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    const { resolveLocalPathRestoreTree } = await import('./index');
    const dir = await fs.mkdtemp(path.join(root, 'local-'));
    const archive = await singleFileArchive(dir, 'notes.txt', 'restored notes');
    const resolved = await resolveLocalPathRestoreTree({
      artifactPath: archive,
      destinationKind: 'local',
    });
    try {
      expect(await isSingleFileRestoreTree(resolved.treePath)).toBe(true);
      const target = path.join(dir, 'restore', 'nested', 'notes.txt');
      await restoreSingleFileLocal(resolved.treePath, target);
      expect(await fs.readFile(target, 'utf8')).toBe('restored notes');
      expect((await fs.stat(target)).isFile()).toBe(true);
      // Restoring again over the existing file replaces it in place.
      await restoreSingleFileLocal(resolved.treePath, target);
      expect(await fs.readFile(target, 'utf8')).toBe('restored notes');
    } finally {
      if (resolved.tempDir) await fs.rm(resolved.tempDir, { recursive: true, force: true });
    }
  });

  test('a directory tree is not treated as a single file', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'tree-'));
    expect(await isSingleFileRestoreTree(dir)).toBe(false);
    expect(await isSingleFileRestoreTree(path.join(dir, 'missing'))).toBe(false);
  });

  test('local: refuses a target that is a directory', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'local-dir-'));
    const file = path.join(dir, 'f.txt');
    await fs.writeFile(file, 'x');
    const targetDir = path.join(dir, 'existing-dir');
    await fs.mkdir(targetDir);
    let rsyncCalled = false;
    await expect(
      restoreSingleFileLocal(file, targetDir, {
        deps: {
          runRsync: async () => {
            rsyncCalled = true;
            return { stdout: '', stderr: '' };
          },
        },
      })
    ).rejects.toThrow('is a directory');
    expect(rsyncCalled).toBe(false);
  });

  test('remote: rsync pushes the file itself (no trailing slash) after creating the parent', async () => {
    const commands: string[] = [];
    const ssh = {
      execCommand: async (cmd: string) => {
        commands.push(cmd);
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    };
    const calls: string[][] = [];
    const result = await restoreSingleFileToServer({
      ssh: ssh as never,
      server: { username: 'deploy', host: '10.0.0.5', port: 2222 },
      file: '/tmp/lazybackup-path-extract-x/notes.txt',
      target: '/srv/app/notes.txt',
      keyPath: '/tmp/lazybackup-ssh/id',
      rsyncAvailable: true,
      deps: {
        runRsync: async (argv) => {
          calls.push(argv);
          return { stdout: 'ok', stderr: '' };
        },
      },
    });
    expect(result.method).toBe('rsync');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("mkdir -p -- '/srv/app'");
    expect(commands[0]).toContain("[ -d '/srv/app/notes.txt' ]");
    const argv = calls[0]!;
    expect(argv.slice(-2)).toEqual([
      '/tmp/lazybackup-path-extract-x/notes.txt',
      'deploy@10.0.0.5:/srv/app/notes.txt',
    ]);
    expect(argv).toContain('-e');
    expect(argv).toContain('--checksum');
  });

  test('remote without rsync: the file is streamed to the exact path', async () => {
    const pushed: Array<{ localPath: string; remotePath: string }> = [];
    const result = await restoreSingleFileToServer({
      ssh: {
        execCommand: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }),
      } as never,
      server: { username: 'deploy', host: 'h', port: 22 },
      file: '/tmp/x/notes.txt',
      target: '/srv/no[1]tes.txt',
      keyPath: '/tmp/key',
      rsyncAvailable: false,
      deps: {
        pushFile: async (options) => {
          pushed.push({ localPath: options.localPath, remotePath: options.remotePath });
          return { stdout: '', stderr: '' };
        },
      },
    });
    expect(result.method).toBe('ssh');
    expect(pushed).toEqual([{ localPath: '/tmp/x/notes.txt', remotePath: '/srv/no[1]tes.txt' }]);
  });

  test('remote: a directory target is refused before any transfer', async () => {
    const ssh = {
      execCommand: async () => ({ code: 3, signal: null, stdout: 'LB_TARGET_IS_DIR\n', stderr: '' }),
    };
    let transferred = false;
    await expect(
      restoreSingleFileToServer({
        ssh: ssh as never,
        server: { username: 'u', host: 'h', port: 22 },
        file: '/tmp/x/f',
        target: '/srv/dir',
        keyPath: '/tmp/key',
        rsyncAvailable: true,
        deps: {
          runRsync: async () => {
            transferred = true;
            return { stdout: '', stderr: '' };
          },
        },
      })
    ).rejects.toThrow('is a directory');
    expect(transferred).toBe(false);
  });

  test('S3: uploads the file as the object at the normalized target key', async () => {
    const uploads: Array<{ file: string; key: string }> = [];
    const result = await restoreSingleFileToS3(
      {
        endpoint: 'https://s3.example.com',
        region: 'us-east-1',
        bucket: 'b',
        accessKeyId: 'a',
        secretAccessKey: 's',
        forcePathStyle: true,
      },
      '/tmp/x/notes.txt',
      '/backups//notes.txt/',
      {
        uploadFile: async (_profile, file, key) => {
          uploads.push({ file, key });
          return { key, size: 5 };
        },
      }
    );
    expect(uploads).toEqual([{ file: '/tmp/x/notes.txt', key: 'backups//notes.txt' }]);
    expect(result.key).toBe('backups//notes.txt');
    expect(() => singleFileS3Key('/')).toThrow('object key');
  });
});
