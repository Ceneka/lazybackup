import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createGzip } from 'zlib';
import { pack as tarPack } from 'tar-stream';
import {
  archiveSelfTestKind,
  buildRemoteSha256Command,
  formatArchiveSelfTest,
  parseSha256SumOutput,
  verifyArchiveSelfTest,
  verifyRemoteSha256,
} from './verify-artifact';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-verify-artifact-'));

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

let counter = 0;
async function writeFile(name: string, bytes: Buffer): Promise<string> {
  const file = path.join(tmp, `${counter++}-${name}`);
  await fs.writeFile(file, bytes);
  return file;
}

async function gzipBytes(bytes: Buffer): Promise<Buffer> {
  const gz = createGzip();
  const chunks: Buffer[] = [];
  gz.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    gz.on('end', resolve);
    gz.on('error', reject);
  });
  gz.end(bytes);
  await done;
  return Buffer.concat(chunks);
}

async function makeTar(entries: Array<{ name: string; body: Buffer }>): Promise<Buffer> {
  const pack = tarPack();
  const chunks: Buffer[] = [];
  pack.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    pack.on('end', resolve);
    pack.on('error', reject);
  });
  for (const entry of entries) {
    pack.entry({ name: entry.name, size: entry.body.length }, entry.body);
  }
  pack.finalize();
  await done;
  return Buffer.concat(chunks);
}

describe('archiveSelfTestKind', () => {
  test('maps archive names to their integrity test', () => {
    expect(archiveSelfTestKind('postgres.sql.gz')).toBe('gzip');
    expect(archiveSelfTestKind('data.sqlite.gz')).toBe('gzip');
    expect(archiveSelfTestKind('volume.tar.gz')).toBe('tar.gz');
    expect(archiveSelfTestKind('mirror.TGZ')).toBe('tar.gz');
    expect(archiveSelfTestKind('archive.tar.gz.partial')).toBe('tar.gz');
    expect(archiveSelfTestKind('volume.tar.gz.age')).toBeNull();
    expect(archiveSelfTestKind('notes.txt')).toBeNull();
  });
});

describe('verifyArchiveSelfTest', () => {
  test('accepts a complete gzip stream', async () => {
    const bytes = Buffer.from('hello database dump\n'.repeat(1000));
    const file = await writeFile('dump.sql.gz', await gzipBytes(bytes));
    const result = await verifyArchiveSelfTest(file, 'dump.sql.gz');
    expect(result).not.toBeNull();
    expect(result!.kind).toBe('gzip');
    expect(result!.members).toBeNull();
    expect(result!.bytes).toBe((await fs.stat(file)).size);
    expect(formatArchiveSelfTest(result!)).toMatch(
      /^Verified: archive self-test ok \(gzip, \d+ bytes\)$/
    );
  });

  test('rejects a truncated gzip stream', async () => {
    const gz = await gzipBytes(Buffer.from('x'.repeat(10_000)));
    const file = await writeFile('truncated.sql.gz', gz.subarray(0, gz.length - 12));
    await expect(verifyArchiveSelfTest(file, 'truncated.sql.gz')).rejects.toThrow(
      /Archive self-test failed/
    );
  });

  test('rejects garbage that claims to be gzip', async () => {
    const file = await writeFile('garbage.sql.gz', Buffer.from('definitely not gzip'));
    await expect(verifyArchiveSelfTest(file, 'garbage.sql.gz')).rejects.toThrow(
      /Archive self-test failed/
    );
  });

  test('accepts a complete tar.gz and counts members', async () => {
    const tar = await makeTar([
      { name: 'a.txt', body: Buffer.from('hello') },
      { name: 'dir/b.txt', body: Buffer.from('world') },
    ]);
    const file = await writeFile('volume.tar.gz', await gzipBytes(tar));
    const result = await verifyArchiveSelfTest(file, 'volume.tar.gz');
    expect(result!.kind).toBe('tar.gz');
    expect(result!.members).toBe(2);
    expect(formatArchiveSelfTest(result!)).toContain('2 members');
  });

  test('rejects a gzip stream whose tar is truncated mid-entry', async () => {
    const tar = await makeTar([{ name: 'big.bin', body: Buffer.alloc(4096, 7) }]);
    // Complete gzip, but only the header + 100 bytes of file data.
    const cut = tar.subarray(0, 512 + 100);
    const file = await writeFile('truncated.tar.gz', await gzipBytes(cut));
    await expect(verifyArchiveSelfTest(file, 'truncated.tar.gz')).rejects.toThrow(
      /Archive self-test failed/
    );
  });

  test('rejects a complete gzip that does not contain a tar', async () => {
    const file = await writeFile('not-a-tar.tar.gz', await gzipBytes(Buffer.from('plain text')));
    await expect(verifyArchiveSelfTest(file, 'not-a-tar.tar.gz')).rejects.toThrow(
      /Archive self-test failed/
    );
  });

  test('skips encrypted and unknown files', async () => {
    const file = await writeFile('volume.tar.gz.age', Buffer.from('ciphertext'));
    expect(await verifyArchiveSelfTest(file, 'volume.tar.gz.age')).toBeNull();
    expect(await verifyArchiveSelfTest(file, 'path-tree')).toBeNull();
  });
});

describe('remote sha256 checks', () => {
  const digest = createHash('sha256').update('artifact').digest('hex');

  test('parses sha256sum output variants', () => {
    expect(parseSha256SumOutput(`${digest}  /backups/a.tar.gz\n`)).toBe(digest);
    expect(parseSha256SumOutput(`${digest.toUpperCase()} *a.tar.gz`)).toBe(digest);
    expect(parseSha256SumOutput(`\\${digest}  odd\\nname.tar.gz`)).toBe(digest);
    expect(parseSha256SumOutput(`warning: something\n${digest}  file`)).toBe(digest);
    expect(parseSha256SumOutput('not a digest')).toBeNull();
    expect(parseSha256SumOutput('')).toBeNull();
  });

  test('quotes the remote path and falls back to shasum', () => {
    const command = buildRemoteSha256Command("/backups/it's here/a.tar.gz");
    expect(command).toContain('sha256sum');
    expect(command).toContain('shasum -a 256');
    expect(command).toContain("'\\''");
    expect(command).toContain('/backups/it');
  });

  test('accepts a matching remote digest', async () => {
    const result = await verifyRemoteSha256({
      run: async () => ({ code: 0, stdout: `${digest}  /backups/a.tar.gz\n`, stderr: '' }),
      remotePath: '/backups/a.tar.gz',
      expectedSha256Hex: digest.toUpperCase(),
    });
    expect(result).toEqual({ verified: true, sha256: digest });
  });

  test('fails on a mismatching remote digest', async () => {
    const other = createHash('sha256').update('other').digest('hex');
    await expect(
      verifyRemoteSha256({
        run: async () => ({ code: 0, stdout: `${other}  /backups/a.tar.gz\n`, stderr: '' }),
        remotePath: '/backups/a.tar.gz',
        expectedSha256Hex: digest,
      })
    ).rejects.toThrow(/checksum mismatch/i);
  });

  test('reports a missing checksum tool instead of failing', async () => {
    const result = await verifyRemoteSha256({
      run: async () => ({
        code: 0,
        stdout: '__lazybackup_no_sha256_tool__\n',
        stderr: '',
      }),
      remotePath: '/backups/a.tar.gz',
      expectedSha256Hex: digest,
    });
    expect(result).toEqual({ verified: false, reason: 'no sha256sum/shasum' });
  });

  test('reports an unreadable remote file without a digest', async () => {
    const result = await verifyRemoteSha256({
      run: async () => ({ code: 1, stdout: '', stderr: 'sha256sum: file: No such file' }),
      remotePath: '/backups/a.tar.gz',
      expectedSha256Hex: digest,
    });
    expect(result.verified).toBe(false);
    if (!result.verified) expect(result.reason).toContain('No such file');
  });
});
