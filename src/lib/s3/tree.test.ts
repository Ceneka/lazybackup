import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  copyS3TreeSelection,
  downloadS3TreeSelection,
  listTreeDirectory,
  openS3TreeLocation,
} from '@/lib/backup/tree-files';
import { downloadPrefix, s3PartSizeFor, S3UnstorableFilesError, uploadDirectory, uploadFile } from './index';
import { S3_TREE_MANIFEST_NAME } from './tree-manifest';
import { s3Error, startFakeS3, type FakeS3 } from './testing/fake-s3';

let s3: FakeS3;
let root: string;
let src: string;
let seq = 0;

beforeEach(async () => {
  s3 = startFakeS3();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-s3-tree-'));
  src = path.join(root, 'src');
  await fs.mkdir(src);
});

afterEach(async () => {
  await s3.stop();
  await fs.rm(root, { recursive: true, force: true });
});

async function write(files: Record<string, string | Buffer>) {
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(src, name)), { recursive: true });
    await fs.writeFile(path.join(src, name), content);
  }
}

const backup = (prefix = 'tree') =>
  uploadDirectory(s3.profile, src, prefix, { writeManifest: true });

async function restore(manifestSha256: string | null | undefined, prefix = 'tree') {
  const dir = path.join(root, `out-${(seq += 1)}`);
  await fs.mkdir(dir);
  const result = await downloadPrefix(s3.profile, prefix, dir, {
    tree: { manifestSha256, allowMissing: true },
    restoreModes: true,
  });
  return { ...result, dir, files: await readTree(dir) };
}

async function readTree(dir: string, rel = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(out, await readTree(dir, name));
    else out[name] = await fs.readFile(path.join(dir, name), 'utf8');
  }
  return out;
}

describe('files deleted at the source (S3-1)', () => {
  test('a restore returns only the files of the run and nothing is deleted', async () => {
    s3.objects.set('tree/2025-01-01_00-00-00/keep', Buffer.from('version'));
    s3.objects.set('tree/.lazybackup-chunks/packs/x.pack', Buffer.from('pack'));
    s3.objects.set('tree-other/file', Buffer.from('foreign'));
    await write({ 'a.txt': 'a1', 'gone.txt': 'secret', 'dir/b.txt': 'b' });
    await backup();
    await fs.rm(path.join(src, 'gone.txt'));
    await write({ 'a.txt': 'a2' });
    const second = await backup();

    expect((await restore(second.manifestSha256)).files).toEqual({ 'a.txt': 'a2', 'dir/b.txt': 'b' });
    expect(second.warnings.join('\n')).toContain('3 other object(s)');
    for (const key of ['tree/gone.txt', 'tree/2025-01-01_00-00-00/keep', 'tree-other/file']) {
      expect(s3.objects.has(key)).toBe(true);
    }
    expect(s3.requests.some((request) => request.startsWith('DELETE'))).toBe(false);
  });

  test('browsing and selective restore use the same list', async () => {
    await write({ 'dir/a': 'a', 'dir/gone': 'x' });
    await backup();
    await fs.rm(path.join(src, 'dir/gone'));
    const { manifestSha256 } = await backup();
    const loc = await openS3TreeLocation({
      profile: s3.profile,
      bucket: s3.profile.bucket,
      prefix: 'tree',
      manifestSha256,
    });
    expect((await listTreeDirectory(loc, '')).map((entry) => entry.name)).toEqual(['dir']);
    expect((await listTreeDirectory(loc, 'dir')).map((entry) => entry.name)).toEqual(['a']);
    const destDir = path.join(root, 'selected');
    await downloadS3TreeSelection({ source: loc, selection: ['dir'], destDir });
    expect(await readTree(destDir)).toEqual({ 'dir/a': 'a' });
  });

  test('runs of older versions keep restoring everything, without the list object', async () => {
    await write({ a: 'a', b: 'b' });
    await backup();
    expect((await restore(null)).files).toEqual({ a: 'a', b: 'b' });
  });

  test('a lost or damaged list falls back to every object with a warning', async () => {
    await write({ a: 'a' });
    const { manifestSha256 } = await backup();
    s3.objects.set(`tree/${S3_TREE_MANIFEST_NAME}`, Buffer.from('garbage'));
    const damaged = await restore(manifestSha256);
    expect(damaged.files).toEqual({ a: 'a' });
    expect(damaged.warnings.join()).toContain('damaged');
    s3.objects.delete(`tree/${S3_TREE_MANIFEST_NAME}`);
    const lost = await restore(manifestSha256);
    expect(lost.files).toEqual({ a: 'a' });
    expect(lost.warnings.join()).toContain('missing from the bucket');
  });

  test('an object missing from the bucket is reported', async () => {
    await write({ a: 'a', b: 'b' });
    const { manifestSha256 } = await backup();
    s3.objects.delete('tree/b');
    const result = await restore(manifestSha256);
    expect(result.files).toEqual({ a: 'a' });
    expect(result.warnings.join()).toMatch(/^- b$/m);
    await expect(
      downloadPrefix(s3.profile, 'tree', path.join(root, 'copy'), { tree: { manifestSha256 } })
    ).rejects.toThrow(/missing from s3/);
  });

  test('a file that became a folder restores as the folder', async () => {
    await write({ conf: 'old' });
    await backup();
    await fs.rm(path.join(src, 'conf'));
    await write({ 'conf/a': 'new' });
    const { manifestSha256 } = await backup();
    expect((await restore(manifestSha256)).files).toEqual({ 'conf/a': 'new' });
  });
});

describe('unusual names (S3-3, S3-4)', () => {
  const names = ['dev-disk-by\\x2duuid.swap', 'Icon\r', 'two\nlines', ' spaces ', 'a\\b/c', 'ñ&<"'];

  test('backslash, CR, newline and spaces survive a round trip', async () => {
    const files = Object.fromEntries(names.map((name, i) => [name, `content ${i}`]));
    await write(files);
    const { manifestSha256 } = await backup();
    expect([...s3.objects.keys()]).toContain('tree/dev-disk-by\\x2duuid.swap');
    expect((await restore(manifestSha256)).files).toEqual(files);
  });

  test('traversal keys never leave the target', async () => {
    for (const key of ['../escaped', 'dir/../../escaped']) {
      s3.objects.clear();
      s3.objects.set('tree/ok', Buffer.from('ok'));
      s3.objects.set(`tree/${key}`, Buffer.from('evil'));
      await expect(restore(null)).rejects.toThrow(/Unsafe S3 object key/);
      const destDir = path.join(root, 'sel', 'inner');
      await expect(
        downloadS3TreeSelection({
          source: { kind: 's3', profile: s3.profile, bucket: s3.profile.bucket, prefix: 'tree' },
          selection: [''],
          destDir,
        })
      ).rejects.toThrow(/traversal/);
      expect(await fs.stat(path.join(root, 'escaped')).catch(() => null)).toBeNull();
      expect(await fs.stat(path.join(root, 'sel', 'escaped')).catch(() => null)).toBeNull();
    }
  });

  test('a selective S3 to S3 copy keeps the name', async () => {
    s3.objects.set('tree/a\\b', Buffer.from('x'));
    await copyS3TreeSelection({
      source: { kind: 's3', profile: s3.profile, bucket: s3.profile.bucket, prefix: 'tree' },
      targetProfile: s3.profile,
      targetBucket: s3.profile.bucket,
      targetPrefix: 'copy',
      selection: [''],
    });
    expect(s3.objects.has('copy/a\\b')).toBe(true);
  });
});

describe('files that cannot be uploaded (S3-6)', () => {
  test('a file that vanishes is skipped with a warning', async () => {
    await write({ a: 'a', b: 'b', c: 'c', d: 'd' });
    let victim: string | null = null;
    s3.onRequest = async (method, key) => {
      if (method !== 'PUT' || victim) return;
      victim = ['a', 'b', 'c', 'd'].find((name) => !s3.requests.includes(`PUT tree/${name}`))!;
      expect(key).not.toBe(`tree/${victim}`);
      await fs.rm(path.join(src, victim));
    };
    const result = await backup();
    expect(result.fileCount).toBe(3);
    expect(result.warnings.join('\n')).toContain(`- ${victim}`);
    expect(Object.keys((await restore(result.manifestSha256)).files)).not.toContain(victim!);
  });

  test('a file that grows or shrinks during the upload does not break the run', async () => {
    const size = 6 * 1024 * 1024;
    await write({ grow: Buffer.alloc(size, 1), shrink: Buffer.alloc(size, 1), small: 'x' });
    let done = false;
    s3.onRequest = async (method, key) => {
      if (method === 'POST' && key === 'tree/grow') await fs.appendFile(path.join(src, 'grow'), 'more');
      if (method === 'POST' && key === 'tree/shrink' && !done) {
        done = true;
        await fs.truncate(path.join(src, 'shrink'), 100);
      }
    };
    const result = await backup();
    expect(result.fileCount).toBe(3);
    expect(result.warnings.join('\n')).toContain('changed while being uploaded');
    expect(s3.objects.get('tree/grow')!.length).toBe(size);
    expect(s3.objects.get('tree/small')!.toString()).toBe('x');
  });

  test('refused names fail the run at the end with a list; the rest is stored', async () => {
    const long = Array.from({ length: 6 }, () => 'n'.repeat(200)).join('/');
    await write({ a: 'a', [long]: 'x', refused: 'x', z: 'z' });
    s3.onRequest = (_method, key) =>
      key === 'tree/refused' ? s3Error(400, 'XMinioInvalidObjectName') : undefined;
    const error = await backup().then(
      () => null,
      (cause: unknown) => cause
    );
    expect(error).toBeInstanceOf(S3UnstorableFilesError);
    expect(String(error)).toContain('longer than 1024 bytes');
    expect(String(error)).toContain('"refused": name refused');
    expect(s3.objects.has('tree/a') && s3.objects.has('tree/z')).toBe(true);
    // No list: this run must not become the restore point of the prefix.
    expect(s3.objects.has(`tree/${S3_TREE_MANIFEST_NAME}`)).toBe(false);
  });

  test('a name that is not UTF-8 is listed', async () => {
    await write({ a: 'a' });
    const raw = Buffer.concat([Buffer.from(`${src}/caf`), Buffer.from([0xe9])]);
    try {
      await fs.writeFile(raw, 'x');
    } catch {
      return; // The filesystem only accepts UTF-8 names.
    }
    await expect(backup()).rejects.toThrow(/not valid UTF-8/);
    expect(s3.objects.has('tree/a')).toBe(true);
  });

  test.skipIf(process.getuid?.() === 0)('unreadable files and folders are listed', async () => {
    await write({ a: 'a', secret: 'x', 'locked/b': 'b' });
    await fs.chmod(path.join(src, 'secret'), 0);
    await fs.chmod(path.join(src, 'locked'), 0);
    try {
      const error = await backup().catch((cause: unknown) => String(cause));
      expect(error).toContain('"secret": cannot be read');
      expect(error).toContain('"locked": folder cannot be read');
      expect(s3.objects.has('tree/a')).toBe(true);
    } finally {
      await fs.chmod(path.join(src, 'locked'), 0o755);
    }
  });

  test('an error of the bucket itself stops the run and names the file', async () => {
    await write({ a: 'a' });
    s3.onRequest = () => s3Error(403, 'AccessDenied');
    await expect(backup()).rejects.toThrow(/Upload of "a" to S3 failed/);
  });
});

describe('single files, bucket root and sizes', () => {
  test('a source that is one file is stored and comes back as a file', async () => {
    await write({ 'only.conf': 'data' });
    const uploaded = await uploadDirectory(s3.profile, path.join(src, 'only.conf'), 'one', {
      writeManifest: true,
    });
    expect(uploaded).toMatchObject({ fileCount: 1, totalSize: 4 });
    const result = await restore(uploaded.manifestSha256, 'one');
    expect(await fs.readFile(result.treePath, 'utf8')).toBe('data');
  });

  test('a tree at the bucket root round-trips', async () => {
    await write({ 'x/y': '1' });
    const { manifestSha256 } = await backup('');
    expect((await restore(manifestSha256, '')).files).toEqual({ 'x/y': '1' });
  });

  test('part size keeps any object under 10 000 parts', () => {
    const MiB = 1024 * 1024;
    expect(s3PartSizeFor(100 * MiB)).toBe(5 * MiB);
    for (const size of [60e9, 5 * 1024 ** 4]) {
      expect(size / s3PartSizeFor(size)).toBeLessThanOrEqual(10_000);
    }
  });

  test('a throttled upload of a huge file uses parts big enough for it', async () => {
    const file = path.join(root, 'sparse');
    await fs.writeFile(file, '');
    try {
      await fs.truncate(file, 60e9);
    } catch {
      return; // No sparse files here.
    }
    // 60 GB do not fit in 10 000 parts of 5 MiB. The first part is enough to see it.
    let partBytes = 0;
    s3.onRequest = (method, _key, bodyBytes) => {
      if (method !== 'PUT') return;
      partBytes ||= bodyBytes;
      return s3Error(403, 'AccessDenied');
    };
    await expect(
      uploadFile(s3.profile, file, 'big', { bandwidthLimitKbps: 10_000_000 })
    ).rejects.toThrow();
    expect(partBytes * 10_000).toBeGreaterThanOrEqual(60e9);
  });
});
