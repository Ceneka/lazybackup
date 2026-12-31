import { afterEach, describe, expect, test } from 'bun:test';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import {
  buildSshListDirectoryCommand,
  buildSshTreeDownloadCommand,
  buildSshValidateSelectionCommand,
  createTreeTarGzStream,
  downloadS3TreeSelection,
  listLocalTreeDirectory,
  listSshTreeDirectory,
  normalizeTreeRequestPath,
  parseSshDirectoryListing,
  runRsyncSelected,
  searchTree,
  validateTreeSelection,
  type SshTreeLocation,
} from './tree-files';
import type { SshSession } from '@/lib/ssh/session';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-tree-files-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('tree path normalization', () => {
  test('normalizes and rejects traversal, absolute paths and NUL, keeps backslashes (TAR-3)', () => {
    expect(normalizeTreeRequestPath('./a//b/')).toBe('a/b');
    expect(normalizeTreeRequestPath('')).toBe('');
    expect(() => normalizeTreeRequestPath('../x')).toThrow(/\.\./);
    expect(() => normalizeTreeRequestPath('/etc/passwd')).toThrow(/relative/);
    expect(() => normalizeTreeRequestPath('a\0b')).toThrow(/NUL/);
    expect(normalizeTreeRequestPath('a\\b/..\\c')).toBe('a\\b/..\\c');
  });
});

/** BusyBox find (Alpine) has no -printf; the listing then retries with a portable script. */
const findHasPrintf = await execFileAsync('find', ['/', '-maxdepth', '0', '-printf', '%y']).then(
  () => true,
  () => false
);

describe('SSH directory listing', () => {
  test('parses NUL-separated fields and runs the shell command locally', async () => {
    const root = await tempDir();
    await fs.mkdir(path.join(root, 'sub dir'), { recursive: true });
    await fs.writeFile(path.join(root, 'a b.txt'), 'hello');
    await fs.writeFile(path.join(root, 'line\nbreak.txt'), 'x');
    await fs.symlink('a b.txt', path.join(root, 'link'));

    for (const fallback of findHasPrintf ? [false, true] : [true]) {
      const command = buildSshListDirectoryCommand(root, '', fallback);
      const { stdout } = await execFileAsync('sh', ['-c', command]);
      const entries = parseSshDirectoryListing(stdout, '');
      expect(entries.map((entry) => entry.name).sort()).toEqual(
        ['a b.txt', 'line\nbreak.txt', 'link', 'sub dir'].sort()
      );
      const link = entries.find((entry) => entry.name === 'link')!;
      expect(link.type).toBe('symlink');
      expect(link.linkTarget).toBe('a b.txt');
      expect(entries.find((entry) => entry.name === 'sub dir')!.type).toBe('dir');
      expect(entries.find((entry) => entry.name === 'a b.txt')!.size).toBe(5);
    }
  });
});

describe('local tree listing and search', () => {
  test('lists one directory without following symlinks and searches with limits', async () => {
    const root = await tempDir();
    await fs.mkdir(path.join(root, 'dir'), { recursive: true });
    await fs.writeFile(path.join(root, 'dir', 'needle.txt'), 'needle');
    await fs.writeFile(path.join(root, 'other.txt'), 'other');
    await fs.symlink('/etc/passwd', path.join(root, 'escape'));

    const entries = await listLocalTreeDirectory(root, '');
    expect(entries.find((entry) => entry.name === 'escape')!.type).toBe('symlink');
    await expect(listLocalTreeDirectory(root, 'escape')).rejects.toThrow(/symlink/i);
    await expect(listLocalTreeDirectory(root, 'missing')).rejects.toThrow(/not found/i);

    const found = await searchTree({ kind: 'local', root }, '', 'needle', 50);
    expect(found.entries.map((entry) => entry.path)).toEqual(['dir/needle.txt']);
    expect(found.truncated).toBe(false);

    const limited = await searchTree({ kind: 'local', root }, '', '.txt', 1);
    expect(limited.entries).toHaveLength(1);
    expect(limited.truncated).toBe(true);
  });

  test('runRsyncSelected copies only listed paths with NUL-safe names and relative paths', async () => {
    const base = await tempDir();
    const source = path.join(base, 'source');
    const dest = path.join(base, 'dest');
    await fs.mkdir(path.join(source, 'folder with spaces'), { recursive: true });
    await fs.mkdir(dest, { recursive: true });
    await fs.writeFile(path.join(source, 'folder with spaces', 'a\nb.txt'), 'content');
    await fs.writeFile(path.join(source, 'skip.txt'), 'skip');
    await runRsyncSelected({
      sourcePath: source,
      destinationPath: dest,
      paths: ['folder with spaces', 'folder with spaces/a\nb.txt'],
    });
    expect(
      (await fs.readFile(path.join(dest, 'folder with spaces', 'a\nb.txt'))).toString()
    ).toBe('content');
    await expect(fs.stat(path.join(dest, 'skip.txt'))).rejects.toThrow();
  });
});

function fakeLocalSsh(): { ssh: SshSession; execCount: () => number } {
  let count = 0;
  const fake = {
    async execCommand(
      command: string,
      options?: { signal?: AbortSignal; stdin?: string | Buffer }
    ) {
      count += 1;
      try {
        const { stdout, stderr } = await execFileAsync('sh', ['-c', command], {
          maxBuffer: 64 * 1024 * 1024,
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(options?.stdin !== undefined ? { input: options.stdin } : {}),
        } as never);
        return { code: 0, signal: null, stdout: String(stdout), stderr: String(stderr) };
      } catch (error) {
        const err = error as { code?: number; stdout?: string; stderr?: string };
        return {
          code: typeof err.code === 'number' ? err.code : 1,
          signal: null,
          stdout: String(err.stdout ?? ''),
          stderr: String(err.stderr ?? ''),
        };
      }
    },
  } as unknown as SshSession;
  return { ssh: fake, execCount: () => count };
}

describe('tree selection restore safety and remote tar download', () => {
  test('local and SSH paths reject symlink ancestors in listing, search, validation and download', async () => {
    const base = await tempDir();
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    await fs.mkdir(path.join(root, 'real'), { recursive: true });
    await fs.mkdir(path.join(outside, 'sub'), { recursive: true });
    await fs.writeFile(path.join(root, 'real', 'ok.txt'), 'ok');
    await fs.writeFile(path.join(outside, 'sub', 'secret.txt'), 'secret');
    await fs.symlink(outside, path.join(root, 'link'));

    await expect(listLocalTreeDirectory(root, 'link/sub')).rejects.toThrow(/symlink/i);
    await expect(
      validateTreeSelection({ kind: 'local', root }, ['link/sub/secret.txt'])
    ).rejects.toThrow(/symlink/i);
    await expect(
      searchTree({ kind: 'local', root }, 'link/sub', 'secret', 10)
    ).rejects.toThrow(/symlink/i);

    const { ssh } = fakeLocalSsh();
    const loc: SshTreeLocation = {
      kind: 'ssh',
      root,
      ssh,
      target: { username: 'u', host: 'h', port: 22, identityKeyPath: '/none' },
    };
    await expect(listSshTreeDirectory(ssh, root, 'link/sub')).rejects.toThrow(/symlink/i);
    await expect(validateTreeSelection(loc, ['link/sub/secret.txt'])).rejects.toThrow(/symlink/i);
    await expect(searchTree(loc, 'link/sub', 'secret', 10)).rejects.toThrow(/symlink/i);
    await expect(validateTreeSelection(loc, ['link/sub'])).rejects.toThrow(/symlink/i);
    // Valid selections still work.
    await expect(validateTreeSelection(loc, ['real/ok.txt'])).resolves.toBeUndefined();
  });

  test('SSH folder validation and download use a constant number of execs and one tar stream', async () => {
    const base = await tempDir();
    const root = path.join(base, 'root');
    const big = path.join(root, 'big');
    await fs.mkdir(big, { recursive: true });
    for (let i = 0; i < 120; i += 1) {
      await fs.writeFile(path.join(big, `f-${i}.txt`), `content-${i}\n`);
    }
    const weirdNames = ['#hash; semi.txt', '-leading-dash.txt', 'line\nbreak.txt', 'sp ace.txt', 'win\\new\\t.txt'];
    for (const name of weirdNames) {
      await fs.writeFile(path.join(root, name), `${name}\n`);
    }
    await fs.writeFile(path.join(root, 'skip.txt'), 'skip');
    const { ssh, execCount } = fakeLocalSsh();
    const loc: SshTreeLocation = {
      kind: 'ssh',
      root,
      ssh,
      target: { username: 'u', host: 'h', port: 22, identityKeyPath: '/none' },
    };
    const before = execCount();
    await validateTreeSelection(loc, ['big']);
    expect(execCount() - before).toBe(1);

    // One listing command, plus one portable retry where find lacks -printf.
    const listed = await listSshTreeDirectory(ssh, root, 'big');
    expect(listed).toHaveLength(120);
    expect(execCount() - before).toBe(findHasPrintf ? 2 : 3);

    // The generated remote tar command runs through a real shell and handles
    // spaces, newlines, '#', ';' and a leading dash.
    const command = buildSshTreeDownloadCommand(root, ['big', ...weirdNames]);
    const tgzPath = path.join(base, 'download.tar.gz');
    await execFileAsync('sh', [
      '-c',
      `${command} > ${JSON.stringify(tgzPath)}`,
    ]);
    const extracted = path.join(base, 'download-extract');
    await fs.mkdir(extracted, { recursive: true });
    await execFileAsync('tar', ['-xzf', tgzPath, '-C', extracted]);
    const extractedRoot = await fs.readdir(extracted);
    for (const name of weirdNames) expect(extractedRoot).toContain(name);
    expect(extractedRoot).not.toContain('skip.txt');
    expect(await fs.readdir(path.join(extracted, 'big'))).toContain('f-0.txt');
    expect(await fs.readdir(path.join(extracted, 'big'))).toContain('f-119.txt');

    // Bounded argv: a huge selection list is refused with a clear error.
    const tooMany = Array.from({ length: 1000 }, (_, i) => `very-long-${i}-${'x'.repeat(200)}`);
    expect(() => buildSshTreeDownloadCommand(root, tooMany)).toThrow(/too large/i);

    // Validation command handles odd names via quoted args too.
    const validation = buildSshValidateSelectionCommand(root, weirdNames);
    const result = await execFileAsync('sh', ['-c', validation]);
    expect(result.stdout).toContain('LB_OK');
  });

  test('runRsyncSelected handles odd names and leaves destination root/parents untouched', async () => {
    const base = await tempDir();
    const source = path.join(base, 'source');
    const dest = path.join(base, 'dest');
    const names = ['#hash; semi.txt', '-leading-dash.txt', 'line\nbreak.txt', 'sp ace.txt', 'win\\new\\t.txt'];
    await fs.mkdir(path.join(source, 'sub dir'), { recursive: true });
    await fs.mkdir(path.join(dest, 'sub dir'), { recursive: true });
    for (const name of names) {
      await fs.writeFile(path.join(source, 'sub dir', name), name);
      await fs.writeFile(path.join(source, name), name);
    }
    await fs.writeFile(path.join(source, 'skip.txt'), 'skip');
    await fs.writeFile(path.join(dest, 'keep.txt'), 'keep');
    const rootTime = new Date('2020-01-01T00:00:00Z');
    const parentTime = new Date('2020-02-02T00:00:00Z');
    await fs.chmod(dest, 0o751);
    await fs.utimes(dest, rootTime, rootTime);
    await fs.chmod(path.join(dest, 'sub dir'), 0o701);
    await fs.utimes(path.join(dest, 'sub dir'), parentTime, parentTime);

    await runRsyncSelected({
      sourcePath: source,
      destinationPath: dest,
      paths: [...names, ...names.map((name) => `sub dir/${name}`)],
    });
    for (const name of names) {
      expect((await fs.readFile(path.join(dest, name))).toString()).toBe(name);
      expect(
        (await fs.readFile(path.join(dest, 'sub dir', name))).toString()
      ).toBe(name);
    }
    await expect(fs.stat(path.join(dest, 'skip.txt'))).rejects.toThrow();
    const rootStat = await fs.stat(dest);
    expect(rootStat.mode & 0o777).toBe(0o751);
    expect(Math.floor(rootStat.mtimeMs / 1000)).toBe(Math.floor(rootTime.getTime() / 1000));
    const parentStat = await fs.stat(path.join(dest, 'sub dir'));
    expect(parentStat.mode & 0o777).toBe(0o701);
    expect(Math.floor(parentStat.mtimeMs / 1000)).toBe(
      Math.floor(parentTime.getTime() / 1000)
    );
  });
});
describe('S3 tree selection download modes', () => {
  test('writes files 0644 and directories 0755 (not 0600)', async () => {
    const objects = new Map<string, Buffer>([
      ['prefix/sub/a.txt', Buffer.from('a')],
      ['prefix/sub/deep/b.txt', Buffer.from('bb')],
      ['prefix/other.txt', Buffer.from('other')],
    ]);
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        const segments = url.pathname.split('/').filter(Boolean);
        const bucket = decodeURIComponent(segments.shift() || '');
        const key = segments.map((part) => decodeURIComponent(part)).join('/');
        if (request.method === 'GET' && url.searchParams.get('list-type') === '2') {
          const prefix = url.searchParams.get('prefix') || '';
          const max = Number(url.searchParams.get('max-keys') || '1000');
          const keys = [...objects.keys()]
            .filter((item) => item.startsWith(prefix))
            .sort()
            .slice(0, max);
          const contents = keys
            .map(
              (item) =>
                `<Contents><Key>${item}</Key><Size>${objects.get(item)!.length}</Size><LastModified>2024-01-01T00:00:00.000Z</LastModified><ETag>"x"</ETag></Contents>`
            )
            .join('');
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
            { headers: { 'content-type': 'application/xml' } }
          );
        }
        if (request.method === 'GET' && objects.has(key)) {
          const body = objects.get(key)!;
          return new Response(body, {
            headers: { 'content-length': String(body.length) },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const previousAllowPrivate = process.env.ALLOW_PRIVATE_S3_ENDPOINTS;
    process.env.ALLOW_PRIVATE_S3_ENDPOINTS = 'true';
    try {
      const base = await tempDir();
      const dest = path.join(base, 'stage');
      const profile = {
        endpoint: `http://127.0.0.1:${server.port}`,
        region: 'us-east-1',
        bucket: 'test-bucket',
        accessKeyId: 'a',
        secretAccessKey: 'b',
        forcePathStyle: true,
        allowPrivateEndpoint: true,
      };
      const result = await downloadS3TreeSelection({
        source: {
          kind: 's3',
          profile,
          bucket: 'test-bucket',
          prefix: 'prefix/',
        },
        selection: ['sub'],
        destDir: dest,
      });
      expect(result.files).toBe(2);
      const file = await fs.stat(path.join(dest, 'sub', 'a.txt'));
      expect(file.mode & 0o777).toBe(0o644);
      expect((await fs.stat(path.join(dest, 'sub'))).mode & 0o777).toBe(0o755);
      expect((await fs.stat(path.join(dest, 'sub', 'deep'))).mode & 0o777).toBe(0o755);
      expect((await fs.stat(dest)).mode & 0o777).toBe(0o777 & ~process.umask());
      expect((await fs.readFile(path.join(dest, 'sub', 'deep', 'b.txt'))).toString()).toBe('bb');
      await expect(fs.stat(path.join(dest, 'other.txt'))).rejects.toThrow();
    } finally {
      server.stop(true);
      if (previousAllowPrivate === undefined) delete process.env.ALLOW_PRIVATE_S3_ENDPOINTS;
      else process.env.ALLOW_PRIVATE_S3_ENDPOINTS = previousAllowPrivate;
    }
  });
});
