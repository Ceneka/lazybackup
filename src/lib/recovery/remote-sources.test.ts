import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import type { S3Client } from '@aws-sdk/client-s3';
import {
  filterRemoteRecoveryCandidates,
  isRemoteInstanceArchiveKey,
} from './candidates';
import { RecoveryError } from './errors';
import {
  downloadS3RecoveryArchive,
  listS3RecoveryArchives,
} from './s3-source';
import {
  buildSshArchiveListCommand,
  downloadSshRecoveryArchive,
  listSshRecoveryArchives,
  parseSshArchiveListing,
  sshRecoveryTarget,
  type RecoverySshOpen,
} from './ssh-source';

const SSH_CONNECTION = {
  host: 'backup.lan',
  port: 2222,
  username: 'ops',
  authType: 'password' as const,
  password: 'secret-pass',
  path: '/srv/backups',
};

const S3_CONNECTION = {
  endpoint: 'https://s3.example.com',
  bucket: 'backups',
  accessKeyId: 'key',
  secretAccessKey: 'secret',
  prefix: 'lazybackup',
};

describe('remote instance archive candidates', () => {
  test('accepts plain and .age archives anywhere below the prefix, newest first', () => {
    const candidates = filterRemoteRecoveryCandidates([
      { key: 'lazybackup/lazybackup-instance-old.tar.gz.age', size: 10, mtime: 1_700_000_000 },
      { key: 'lazybackup/2026-01-01_00-00-00/lazybackup-instance-new.tar.gz', size: 20, mtime: 1_700_000_100 },
      { key: 'lazybackup/lazybackup-instance-part.tar.gz.partial', size: 30, mtime: 1_700_000_200 },
      { key: 'lazybackup/other.tar.gz', size: 40, mtime: 1_700_000_300 },
    ]);
    expect(candidates.map((c) => c.objectKey)).toEqual([
      'lazybackup/2026-01-01_00-00-00/lazybackup-instance-new.tar.gz',
      'lazybackup/lazybackup-instance-old.tar.gz.age',
    ]);
    expect(candidates[0]!.modifiedAt).not.toBeNull();
  });

  test('download keys must look like instance archives', () => {
    expect(isRemoteInstanceArchiveKey('a/lazybackup-instance-x.tar.gz.age')).toBe(true);
    expect(isRemoteInstanceArchiveKey('a/notes.txt')).toBe(false);
    expect(isRemoteInstanceArchiveKey('a/lazybackup-instance-x.tar.gz.partial')).toBe(false);
  });
});

describe('SSH archive listing and download', () => {
  test('listing command looks one version folder deep for both archive kinds', () => {
    const command = buildSshArchiveListCommand('/srv/my backups');
    expect(command).toContain("cd '/srv/my backups'");
    expect(command).toContain('-maxdepth 2');
    expect(command).toContain('lazybackup-instance-*.tar.gz');
    expect(command).toContain('lazybackup-instance-*.tar.gz.age');
    expect(command).toContain("stat -c '%Y %s %n'");
  });

  test('parses stat output, strips ./ and ignores other files and traversal', () => {
    const candidates = parseSshArchiveListing(
      [
        '1700000000 123 ./lazybackup-instance-old.tar.gz',
        '1700000100 456 ./2026-01-01_00-00-00/lazybackup-instance-new.tar.gz.age',
        '1700000200 10 ./notes.txt',
        '1700000300 99 ./../lazybackup-instance-evil.tar.gz',
      ].join('\n')
    );
    expect(candidates.map((c) => c.objectKey)).toEqual([
      '2026-01-01_00-00-00/lazybackup-instance-new.tar.gz.age',
      'lazybackup-instance-old.tar.gz',
    ]);
  });

  test('lists and downloads through the existing session, joining the remote path', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-ssh-recovery-'));
    try {
      const downloaded: string[] = [];
      let disposed = 0;
      const openSession: RecoverySshOpen = async (target) => {
        expect(target.host).toBe('backup.lan');
        expect(target.port).toBe(2222);
        expect(target.authType).toBe('password');
        return {
          async execCommand() {
            return {
              code: 0,
              stdout: '1700000000 12 ./lazybackup-instance-a.tar.gz\n',
              stderr: '',
            };
          },
          async downloadFile(remotePath, localPath, opts) {
            downloaded.push(remotePath);
            await fs.mkdir(path.dirname(localPath), { recursive: true });
            await fs.writeFile(localPath, Buffer.alloc(12, 7));
            opts?.onProgress?.(12);
            return { size: 12 };
          },
          dispose() {
            disposed += 1;
          },
        };
      };

      const candidates = await listSshRecoveryArchives(SSH_CONNECTION, {
        openSession,
        lookupFn: async () => [],
      });
      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.objectKey).toBe('lazybackup-instance-a.tar.gz');

      const dest = path.join(dir, 'lazybackup-instance-a.tar.gz');
      const result = await downloadSshRecoveryArchive(
        SSH_CONNECTION,
        'lazybackup-instance-a.tar.gz',
        dest,
        { openSession, lookupFn: async () => [] }
      );
      expect(result.size).toBe(12);
      expect(downloaded).toEqual(['/srv/backups/lazybackup-instance-a.tar.gz']);
      expect((await fs.stat(dest)).size).toBe(12);
      expect(disposed).toBe(2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('missing SSH password is refused before connecting', async () => {
    const error = await sshRecoveryTarget({ ...SSH_CONNECTION, password: '' }).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(RecoveryError);
    expect((error as Error).message).toContain('SSH password');
  });

  test('cloud metadata hosts are refused before connecting', async () => {
    for (const host of ['169.254.169.254', 'metadata.google.internal', '[fd00:ec2::254]']) {
      const error = await sshRecoveryTarget(
        { ...SSH_CONNECTION, host },
        { lookupFn: async () => [] }
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RecoveryError);
      expect((error as Error).message).toContain('metadata');
    }
    const viaDns = await sshRecoveryTarget(
      { ...SSH_CONNECTION, host: 'looks-normal.example' },
      { lookupFn: async () => [{ address: '169.254.169.254' }] }
    ).catch((caught: unknown) => caught);
    expect(viaDns).toBeInstanceOf(RecoveryError);
    expect((viaDns as Error).message).toContain('metadata');

    let opened = 0;
    const openSession: RecoverySshOpen = async () => {
      opened += 1;
      throw new Error('must not connect');
    };
    const listed = await listSshRecoveryArchives(
      { ...SSH_CONNECTION, host: '169.254.169.254' },
      { openSession, lookupFn: async () => [] }
    ).catch((caught: unknown) => caught);
    expect(listed).toBeInstanceOf(RecoveryError);
    expect(opened).toBe(0);
  });
});

describe('S3 archive listing and download', () => {
  test('lists archive-like objects with the typed prefix and downloads with progress', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-s3-recovery-'));
    try {
      let lastPrefix = '';
      const fakeClient = {
        async send(command: { input?: Record<string, unknown> }) {
          if (command.input?.Key) {
            return {
              Body: Readable.from([Buffer.from('hello '), Buffer.from('world')]),
              ContentLength: 11,
            };
          }
          lastPrefix = String(command.input?.Prefix ?? '');
          return {
            IsTruncated: false,
            Contents: [
              {
                Key: 'lazybackup/lazybackup-instance-a.tar.gz',
                Size: 11,
                LastModified: new Date('2026-01-01T00:00:00Z'),
              },
              {
                Key: 'lazybackup/other.txt',
                Size: 3,
                LastModified: new Date('2026-02-01T00:00:00Z'),
              },
            ],
          };
        },
        destroy() {},
      } as unknown as S3Client;

      const candidates = await listS3RecoveryArchives(S3_CONNECTION, { client: fakeClient });
      expect(lastPrefix).toBe('lazybackup/');
      expect(candidates.map((c) => c.objectKey)).toEqual([
        'lazybackup/lazybackup-instance-a.tar.gz',
      ]);

      const dest = path.join(dir, 'lazybackup-instance-a.tar.gz');
      const progress: number[] = [];
      const result = await downloadS3RecoveryArchive(
        S3_CONNECTION,
        'lazybackup/lazybackup-instance-a.tar.gz',
        dest,
        {
          client: fakeClient,
          expectedBytes: 11,
          onProgress: (bytes) => progress.push(bytes),
        }
      );
      expect(result.size).toBe(11);
      expect(await fs.readFile(dest, 'utf8')).toBe('hello world');
      expect(progress.at(-1)).toBe(11);

      await expect(
        downloadS3RecoveryArchive(S3_CONNECTION, 'lazybackup/other.txt', dest, {
          client: fakeClient,
        })
      ).rejects.toThrow(/LazyBackup instance archive/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
