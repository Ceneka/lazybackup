import { describe, expect, test } from 'bun:test';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { S3Client } from '@aws-sdk/client-s3';
import {
  confinedS3DownloadPath,
  listLocalFilesForS3Upload,
  listObjectsUnderPrefixWithClient,
  listVersionPrefixesWithClient,
} from './index';

describe('confinedS3DownloadPath', () => {
  const dir = path.join(os.tmpdir(), 'lb-s3-dest');

  test('joins keys under localDir', () => {
    expect(confinedS3DownloadPath(dir, 'backups/job/a.txt', 'backups/job')).toBe(
      path.resolve(dir, 'a.txt')
    );
  });

  test('rejects .. traversal', () => {
    expect(() => confinedS3DownloadPath(dir, 'backups/job/../../etc/passwd', 'backups/job')).toThrow(
      /traversal/i
    );
  });

  test('strips a leading slash and still stays under localDir', () => {
    expect(confinedS3DownloadPath(dir, '/a.txt', '')).toBe(path.resolve(dir, 'a.txt'));
  });
});

describe('listLocalFilesForS3Upload', () => {
  test('reports symlinks instead of silently skipping them', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-s3-symlink-'));
    try {
      await fs.mkdir(path.join(root, 'sub'));
      await fs.writeFile(path.join(root, 'sub', 'real.txt'), 'data');
      await fs.symlink('/etc/passwd', path.join(root, 'leak'));
      await fs.symlink('sub', path.join(root, 'dirlink'));
      await fs.symlink('missing-target', path.join(root, 'broken'));

      const { files, skippedSymlinks } = await listLocalFilesForS3Upload(root);

      expect(files).toHaveLength(1);
      expect(files[0].endsWith(path.join('sub', 'real.txt'))).toBe(true);
      expect(skippedSymlinks.sort()).toEqual(['broken', 'dirlink', 'leak']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('applies rsync-style excludePatterns and prunes excluded directories', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-s3-exclude-'));
    try {
      const write = async (rel: string) => {
        const full = path.join(root, rel);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, rel);
      };
      await write('keep.txt');
      await write('root.log');
      await write('node_modules/pkg/index.js');
      await write('nested/node_modules/index.js');
      await write('nested/nested.log');
      await write('build/out.bin');
      await write('nested/build/keep.bin');
      await write('nested/sub/keep.js');
      await fs.mkdir(path.join(root, 'skip-me'), { recursive: true });
      await fs.writeFile(path.join(root, 'skip-me', 'inside.txt'), 'x');
      await fs.symlink('/etc/passwd', path.join(root, 'skip-me', 'leak'));

      const { files, skippedSymlinks } = await listLocalFilesForS3Upload(root, {
        excludePatterns: ['node_modules', '*.log', '/build/', 'skip-me'],
      });
      const rel = files.map((file) => path.relative(root, file).split(path.sep).join('/'));

      expect(rel.sort()).toEqual(
        ['keep.txt', 'nested/build/keep.bin', 'nested/sub/keep.js'].sort()
      );
      // A symlink inside an excluded directory is never visited/reported.
      expect(skippedSymlinks).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

type ListInput = {
  Bucket?: string;
  Prefix?: string;
  Delimiter?: string;
  ContinuationToken?: string;
};

function fakeVersionClient(
  handler: (input: ListInput) => {
    commonPrefixes?: string[];
    contents?: Array<{ Key: string; LastModified: Date; Size: number }>;
    nextToken?: string;
    truncated?: boolean;
  }
): { client: S3Client; requests: ListInput[] } {
  const requests: ListInput[] = [];
  const client = {
    send: async (command: { input: ListInput }) => {
      const input = command.input;
      requests.push(input);
      const page = handler(input);
      return {
        CommonPrefixes: (page.commonPrefixes ?? []).map((Prefix) => ({ Prefix })),
        Contents: page.contents ?? [],
        IsTruncated: page.truncated ?? Boolean(page.nextToken),
        NextContinuationToken: page.nextToken,
      };
    },
  };
  return { client: client as unknown as S3Client, requests };
}

describe('listVersionPrefixesWithClient', () => {
  test('lists version names with one request per page and no per-version listings', async () => {
    const { client, requests } = fakeVersionClient((input) => {
      expect(input.Delimiter).toBe('/');
      expect(input.Prefix).toBe('backups/');
      if (!input.ContinuationToken) {
        return {
          commonPrefixes: ['backups/2026-01-02_00-00-00/', 'backups/2026-01-01_00-00-00/'],
          nextToken: 'page-2',
        };
      }
      return {
        commonPrefixes: [
          'backups/2026-01-03_00-00-00/',
          'backups/2026-01-03_00-00-00-2/',
          'backups/.lazybackup-chunks/',
        ],
      };
    });

    const versions = await listVersionPrefixesWithClient(client, 'bucket', 'backups');
    expect(versions.map((version) => version.name)).toEqual([
      '2026-01-01_00-00-00',
      '2026-01-02_00-00-00',
      '2026-01-03_00-00-00',
      '2026-01-03_00-00-00-2',
    ]);
    expect(versions.every((version) => version.lastModifiedMs === 0)).toBe(true);
    expect(versions[0]!.prefix).toBe('backups/2026-01-01_00-00-00');
    expect(requests).toHaveLength(2);
  });

  test('enriches only unparseable names using the same client and skips hidden prefixes', async () => {
    const { client, requests } = fakeVersionClient((input) => {
      if (input.Delimiter === '/') {
        return {
          commonPrefixes: [
            'backups/2026-01-01_00-00-00/',
            'backups/manual-copy/',
            'backups/.lazybackup-chunks/',
          ],
        };
      }
      if (input.Prefix === 'backups/manual-copy/') {
        if (!input.ContinuationToken) {
          return {
            contents: [{ Key: 'backups/manual-copy/a.txt', LastModified: new Date(1_000), Size: 1 }],
            nextToken: 'more',
          };
        }
        return {
          contents: [{ Key: 'backups/manual-copy/b.txt', LastModified: new Date(5_000), Size: 1 }],
        };
      }
      throw new Error(`unexpected listing for ${input.Prefix}`);
    });

    const versions = await listVersionPrefixesWithClient(client, 'bucket', 'backups/');
    const byName = new Map(versions.map((version) => [version.name, version]));
    expect(byName.get('2026-01-01_00-00-00')!.lastModifiedMs).toBe(0);
    expect(byName.get('manual-copy')!.lastModifiedMs).toBe(5_000);
    expect(byName.has('.lazybackup-chunks')).toBe(false);
    // One root listing + two pages for the single unparseable name.
    expect(requests).toHaveLength(3);
    expect(requests.filter((request) => request.Prefix === 'backups/2026-01-01_00-00-00/')).toEqual(
      []
    );
  });
});

describe('S3 listing truncation safety', () => {
  test('rejects a truncated version listing without a continuation token', async () => {
    const { client } = fakeVersionClient(() => ({
      commonPrefixes: ['backups/2026-01-01_00-00-00/'],
      truncated: true,
    }));
    await expect(
      listVersionPrefixesWithClient(client, 'bucket', 'backups')
    ).rejects.toThrow(/truncated without a continuation token/);
  });

  test('rejects a repeated continuation token', async () => {
    const { client } = fakeVersionClient((input) => ({
      commonPrefixes: ['backups/2026-01-01_00-00-00/'],
      truncated: true,
      nextToken: input.ContinuationToken ? 'same-token' : 'same-token',
    }));
    await expect(
      listVersionPrefixesWithClient(client, 'bucket', 'backups')
    ).rejects.toThrow(/repeated a continuation token/);
  });

  test('rejects a truncated object listing without a continuation token', async () => {
    const client = {
      send: async () => ({
        Contents: [{ Key: 'backups/job/a.txt', Size: 1, LastModified: new Date() }],
        IsTruncated: true,
      }),
    } as unknown as S3Client;
    await expect(
      listObjectsUnderPrefixWithClient(client, 'bucket', 'backups/job')
    ).rejects.toThrow(/truncated without a continuation token/);
  });

  test('rejects a repeated object-listing continuation token', async () => {
    let calls = 0;
    const client = {
      send: async () => {
        calls += 1;
        return {
          Contents: [],
          IsTruncated: true,
          NextContinuationToken: 'loop',
        };
      },
    } as unknown as S3Client;
    await expect(
      listObjectsUnderPrefixWithClient(client, 'bucket', 'backups/job')
    ).rejects.toThrow(/repeated a continuation token/);
    expect(calls).toBe(2);
  });
});
