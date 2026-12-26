import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import zlib from 'zlib';
import * as tar from 'tar';
import { OwnError } from './errors';
import { sealFile } from './age';
import { generateSecretKey, recipientFor } from './identity';
import { createEntryNamer } from './entry-names';
import { packFolder } from './pack';
import {
  checkTargetRoom,
  createLinks,
  extractArchive,
  plaintextOfParts,
  unsafeEntryReason,
  type LinkEntry,
} from './restore';
import { makeSourceTree, tempDir, treeSnapshot } from './harness';
import type { OwnRuntime } from './runtime';
import type { JobContext } from './jobs';
import type { Manifest } from './manifest';

const GIB = 1024 * 1024 * 1024;
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

/** Open file descriptors of this process, or null where /proc is not available. */
function openFds(): number | null {
  try {
    return fsSync.readdirSync('/proc/self/fd').length;
  } catch {
    return null;
  }
}
const fdTest = openFds() === null ? test.skip : test;

async function scratch(prefix: string): Promise<string> {
  const dir = await tempDir(prefix);
  dirs.push(dir);
  return dir;
}

/** Feed bytes as an async source, the way decrypted parts arrive. */
async function* chunked(bytes: Uint8Array, size = 16 * 1024): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += size) {
    yield bytes.subarray(offset, offset + size);
  }
}

/** Pack a folder into one buffer of gzip'd tar. */
async function packedBytes(root: string): Promise<Uint8Array> {
  const spool = await scratch('lazybro-restore-spool-');
  const parts: Uint8Array[] = [];
  await packFolder({
    root,
    partBytes: 4 * 1024 * 1024,
    spoolDir: spool,
    spoolPrefix: 'p',
    onPart: async (part) => {
      parts.push(new Uint8Array(await fs.readFile(part.plainPath)));
    },
  });
  return new Uint8Array(Buffer.concat(parts));
}

function quiet(platform: NodeJS.Platform = 'linux', warnings: string[] = []) {
  return { platform, warn: (message: string) => warnings.push(message) };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error
  );
}

describe('pack then extract', () => {
  test('a tree with links, long names and empty folders restores identically', async () => {
    const src = await scratch('lazybro-rt-src-');
    await makeSourceTree(src);
    const longDir = path.join(src, 'deep', 'x'.repeat(150));
    await fs.mkdir(longDir, { recursive: true });
    await fs.writeFile(path.join(longDir, 'note.txt'), 'long name');
    const dest = await scratch('lazybro-rt-dest-');

    const warnings: string[] = [];
    const links = await extractArchive(chunked(await packedBytes(src)), dest, quiet('linux', warnings));
    await createLinks(links, dest, { warn: (m) => warnings.push(m) });

    expect(await treeSnapshot(dest)).toEqual(await treeSnapshot(src));
    expect(warnings).toEqual([]);
  });

  fdTest('a valid gzip of non-tar bytes fails the restore cleanly and releases its descriptors', async () => {
    const out = path.join(await scratch('lazybro-nontar-'), 'out');
    await fs.mkdir(out);
    const bytes = new Uint8Array(zlib.gzipSync(crypto.getRandomValues(new Uint8Array(8192))));
    const before = openFds();
    const error = await rejection(extractArchive(chunked(bytes), out, quiet()));
    expect(error).toBeInstanceOf(OwnError);
    expect((error as OwnError).code).toBe('damaged');
    expect(openFds()!).toBeLessThanOrEqual(before!);
  });

  test('a truncated archive fails with a damaged error instead of an uncaught exception', async () => {
    const src = await scratch('lazybro-trunc-src-');
    await fs.writeFile(path.join(src, 'big.bin'), crypto.getRandomValues(new Uint8Array(200_000)));
    const full = await packedBytes(src);
    const cut = full.subarray(0, Math.floor(full.byteLength / 2));
    const out = path.join(await scratch('lazybro-trunc-dest-'), 'out');
    await fs.mkdir(out);
    const error = await rejection(extractArchive(chunked(cut), out, quiet()));
    expect(error).toBeInstanceOf(OwnError);
    expect((error as OwnError).code).toBe('damaged');
  });
});

describe('hostile archives', () => {
  test('an entry that climbs out of the destination is refused and writes nothing', async () => {
    const parent = await scratch('lazybro-escape-');
    const dest = path.join(parent, 'out');
    await fs.mkdir(dest);
    const header = new tar.Header({
      path: '../escape.txt',
      type: 'File',
      mode: 0o644,
      size: 4,
      mtime: new Date(),
    });
    header.encode();
    // 4 bytes of data, its padding, and the two end-of-archive blocks.
    const body = Buffer.alloc(512 * 3);
    Buffer.from('evil').copy(body);
    const bytes = zlib.gzipSync(Buffer.concat([Buffer.from(header.block!), body]));
    const error = await rejection(extractArchive(chunked(bytes), dest, quiet()));
    expect(error).toBeInstanceOf(OwnError);
    expect((error as OwnError).code).toBe('damaged');
    expect((error as Error).message).toMatch(/unsafe entries/);
    expect(await fs.readdir(parent)).toEqual(['out']);
  });
});

describe('uncompressed size bound', () => {
  test('extraction stops once the tar stream passes maxBytes', async () => {
    const src = await scratch('lazybro-bound-src-');
    await fs.writeFile(path.join(src, 'blob.bin'), crypto.getRandomValues(new Uint8Array(300_000)));
    const bytes = await packedBytes(src);
    const tarBytes = zlib.gunzipSync(Buffer.from(bytes)).byteLength;
    const out = path.join(await scratch('lazybro-bound-dest-'), 'out');
    await fs.mkdir(out);
    const error = await rejection(extractArchive(chunked(bytes), out, { ...quiet(), maxBytes: tarBytes - 512 }));
    expect(error).toBeInstanceOf(OwnError);
    expect((error as OwnError).code).toBe('damaged');
  });

  test('a stream within maxBytes extracts as before', async () => {
    const src = await scratch('lazybro-bound-ok-src-');
    await fs.writeFile(path.join(src, 'blob.bin'), crypto.getRandomValues(new Uint8Array(20_000)));
    const bytes = await packedBytes(src);
    const tarBytes = zlib.gunzipSync(Buffer.from(bytes)).byteLength;
    const dest = await scratch('lazybro-bound-ok-dest-');
    await extractArchive(chunked(bytes), dest, { ...quiet(), maxBytes: tarBytes });
    expect(await fs.readFile(path.join(dest, 'blob.bin'))).toEqual(await fs.readFile(path.join(src, 'blob.bin')));
  });
});

describe('unusual names', () => {
  const place = (name: string, platform: NodeJS.Platform) =>
    createEntryNamer(platform).place(name, false).rel;

  test('Windows gets a close, safe name for what it cannot store', () => {
    expect(place('CON.txt', 'win32')).toBe('_CON.txt');
    expect(place('docs/aux', 'win32')).toBe('docs/_aux');
    expect(place('logs/COM1 .log', 'win32')).toBe('logs/_COM1 .log');
    expect(place('C:stuff', 'win32')).toBe('C_stuff');
    expect(place('file.txt:secret', 'win32')).toBe('file.txt_secret');
    expect(place('a\\..\\..\\b', 'win32')).toBe('a_.._.._b');
    expect(place('Icon\r', 'win32')).toBe('Icon_');
    // Windows would read these as the parent folder.
    expect(place('a/.. /b', 'win32')).toBe('a/.. _/b');
    expect(place('...', 'win32')).toBe('..._');
    expect(place('a/./b', 'win32')).toBe('a/b');
  });

  test('ordinary names, and names Linux can store, are left alone', () => {
    for (const name of ['console.txt', 'com10.txt', 'auxiliary.txt', '.hidden', 'a..b']) {
      expect(place(name, 'win32')).toBe(name);
    }
    for (const name of ['CON.txt', 'file.txt:secret', 'Q: notes', 'a\\b', '\\lead', 'Icon\r', 'a\nb', 'x ', '..hidden']) {
      expect(place(name, 'linux')).toBe(name);
      expect(place(name, 'darwin')).toBe(name);
    }
  });

  test('two names that become the same one do not overwrite each other', () => {
    const namer = createEntryNamer('win32');
    expect(namer.place('a_b', false)).toEqual({ rel: 'a_b', renamed: null });
    expect(namer.place('a:b', false)).toEqual({ rel: 'a_b (2)', renamed: 'collision' });
    expect(namer.place('a?b', false)).toEqual({ rel: 'a_b (3)', renamed: 'collision' });
    expect(namer.locate('./a:b')).toBe('a_b (2)');
  });

  test('a name that is too long here is shortened and keeps its extension', () => {
    const long = `${'é'.repeat(200)}.txt`;
    const rel = place(long, 'linux');
    expect(Buffer.byteLength(rel)).toBeLessThanOrEqual(255);
    expect(rel).toMatch(/~[0-9a-f]{8}\.txt$/);
    expect(place(long, 'darwin')).toBe(long);
  });

  test('entries that try to leave the folder are still refused everywhere', () => {
    expect(unsafeEntryReason('/etc/passwd', { type: 'File' })).toMatch(/absolute/);
    expect(unsafeEntryReason('a/../../b', { type: 'File' })).toMatch(/parent/);
    expect(unsafeEntryReason('a\u0000b', { type: 'File' })).toMatch(/invalid/);
    // A backslash is part of the name here, so this link sits at the top and climbs out.
    expect(unsafeEntryReason('a\\b', { type: 'SymbolicLink', linkpath: '../x' })).toMatch(/outside/);
  });

  const odd = ['Icon\r', 'Q: notes.txt', 'line\nbreak.txt', '\\server.txt', 'a\\..\\b.txt'];
  const posixTest = process.platform === 'win32' ? test.skip : test;

  posixTest('one odd name does not block the restore: everything comes back', async () => {
    const src = await scratch('lazybro-odd-src-');
    for (const name of [...odd, 'plain.txt']) await fs.writeFile(path.join(src, name), `body of ${name}`);
    await fs.mkdir(path.join(src, 'D: drive'));
    await fs.writeFile(path.join(src, 'D: drive', 'in.txt'), 'inside');
    const dest = await scratch('lazybro-odd-dest-');
    const warnings: string[] = [];
    await extractArchive(chunked(await packedBytes(src)), dest, quiet(process.platform, warnings));
    // The tar reader splits on `\`, so only the name holding `\..\` is changed.
    const expected = [...odd.slice(0, 4), 'a_.._b.txt', 'plain.txt', 'D: drive'];
    expect((await fs.readdir(dest)).sort()).toEqual(expected.sort());
    expect(await fs.readFile(path.join(dest, 'Icon\r'), 'utf8')).toBe('body of Icon\r');
    expect(await fs.readFile(path.join(dest, 'a_.._b.txt'), 'utf8')).toBe('body of a\\..\\b.txt');
    expect(await fs.readFile(path.join(dest, 'D: drive', 'in.txt'), 'utf8')).toBe('inside');
    expect(warnings).toHaveLength(1);
  });

  posixTest('the same backup restores on Windows under names it can store', async () => {
    const src = await scratch('lazybro-odd-src-');
    for (const name of [...odd, 'CON.txt', 'plain.txt']) await fs.writeFile(path.join(src, name), `body of ${name}`);
    await fs.symlink('./CON.txt', path.join(src, 'link'));
    const dest = await scratch('lazybro-odd-dest-');
    const warnings: string[] = [];
    const links = await extractArchive(chunked(await packedBytes(src)), dest, quiet('win32', warnings));
    const names = (await fs.readdir(dest)).sort();
    expect(names).toEqual(['Icon_', 'Q_ notes.txt', '_CON.txt', '_server.txt', 'a_.._b.txt', 'line_break.txt', 'plain.txt'].sort());
    expect(links).toEqual([{ rel: 'link', target: './_CON.txt' }]);
    expect(warnings).toHaveLength(6);
    // Control characters never reach the page or a terminal.
    expect(warnings.join('')).not.toMatch(/[\r\n]/);
  });
});

describe('case-insensitive collisions', () => {
  test('a name that differs only by case is renamed on Windows and macOS', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const namer = createEntryNamer(platform);
      expect(namer.place('./Readme.txt', false).rel).toBe('Readme.txt');
      expect(namer.place('./README.txt', false).rel).toBe('README.txt (2)');
      expect(namer.place('readme.TXT', false).rel).toBe('readme.TXT (3)');
    }
  });

  test('the name is left alone on Linux, where both files can exist', () => {
    const namer = createEntryNamer('linux');
    expect(namer.place('Readme.txt', false).renamed).toBeNull();
    expect(namer.place('README.txt', false).renamed).toBeNull();
  });

  test('folders that differ only by case merge and are not renamed', () => {
    const namer = createEntryNamer('win32');
    expect(namer.place('Photos/', true).renamed).toBeNull();
    expect(namer.place('photos/', true).renamed).toBeNull();
  });

  test('extracting two names that differ only by case keeps both, renaming the later one', async () => {
    const src = await scratch('lazybro-case-src-');
    await fs.writeFile(path.join(src, 'Readme.txt'), 'first');
    await fs.writeFile(path.join(src, 'README.txt'), 'second');
    const dest = await scratch('lazybro-case-dest-');
    const warnings: string[] = [];
    await extractArchive(chunked(await packedBytes(src)), dest, quiet('win32', warnings));
    // The archive lists README.txt first (ASCII order), so the Readme.txt that follows is the later one.
    expect((await fs.readdir(dest)).sort()).toEqual(['README.txt', 'Readme.txt (2)']);
    expect(await fs.readFile(path.join(dest, 'README.txt'), 'utf8')).toBe('second');
    expect(await fs.readFile(path.join(dest, 'Readme.txt (2)'), 'utf8')).toBe('first');
    expect(warnings.some((w) => w.includes('Readme.txt (2)'))).toBe(true);
  });
});

describe('links on machines that refuse them', () => {
  test('a link Windows will not create is skipped with a note and the rest are made', async () => {
    const dest = await scratch('lazybro-links-');
    const made: string[] = [];
    const warnings: string[] = [];
    const links: LinkEntry[] = [
      { rel: 'blocked', target: 'a.txt' },
      { rel: 'fine', target: 'a.txt' },
    ];
    await createLinks(links, dest, {
      warn: (m) => warnings.push(m),
      symlink: async (_target, file) => {
        if (file.endsWith('blocked')) {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        }
        made.push(path.basename(file));
      },
    });
    expect(made).toEqual(['fine']);
    expect(warnings.some((w) => w.includes('skipped link blocked') && w.includes('EPERM'))).toBe(true);
  });

  test('an unexpected failure creating a link still fails the restore', async () => {
    const dest = await scratch('lazybro-links-io-');
    await expect(
      createLinks([{ rel: 'x', target: 'y' }], dest, {
        warn: () => {},
        symlink: async () => {
          throw Object.assign(new Error('io'), { code: 'EIO' });
        },
      })
    ).rejects.toThrow('io');
  });
});

describe('free space on the target', () => {
  test('a restore that cannot fit fails early with a plain message naming the drive', async () => {
    const error = (await rejection(
      checkTargetRoom('/some/where', 10 * GIB, async () => 2 * GIB)
    )) as OwnError;
    expect(error).toBeInstanceOf(OwnError);
    expect(error.code).toBe('failed');
    expect(error.status).toBe(507);
    expect(error.message).toMatch(/^Not enough free space on \/ to restore this backup/);
  });

  test('a restore that fits, with the spare gigabyte left over, is allowed', async () => {
    await expect(checkTargetRoom('/some/where', GIB, async () => 3 * GIB)).resolves.toBeUndefined();
  });

  test('a disk that cannot be measured does not block the restore', async () => {
    await expect(
      checkTargetRoom('/some/where', 10 * GIB, async () => {
        throw new Error('statfs unsupported');
      })
    ).resolves.toBeUndefined();
  });
});

describe('plaintext bounds and cleanup', () => {
  const ctx = { progress: () => {}, warn: () => {} } as unknown as JobContext;

  /** A fake runtime whose store hands back the ciphertext we sealed. */
  async function sealedFixture(): Promise<{ rt: OwnRuntime; identity: string; manifest: Manifest }> {
    const src = await scratch('lazybro-bounds-src-');
    await fs.writeFile(path.join(src, 'data.bin'), crypto.getRandomValues(new Uint8Array(50_000)));
    const plain = await packedBytes(src);
    const spool = await scratch('lazybro-bounds-spool-');
    const plainPath = path.join(spool, 'plain.part');
    await fs.writeFile(plainPath, plain);
    const identity = await generateSecretKey();
    const recipient = await recipientFor(identity);
    const cipherPath = path.join(spool, 'cipher.age');
    const sealed = await sealFile(recipient, plainPath, cipherPath, plain.byteLength);
    const cipher = new Uint8Array(await fs.readFile(cipherPath));
    await fs.rm(plainPath);
    await fs.rm(cipherPath);
    const rt = {
      spoolDir: spool,
      store: {
        getToFile: async (input: { destPath: string }) => {
          await fs.writeFile(input.destPath, cipher);
        },
      },
    } as unknown as OwnRuntime;
    const manifest = {
      versionId: '20260101T030000Z-abcd',
      plainBytes: plain.byteLength,
      tarSha256: createHash('sha256').update(plain).digest('hex'),
      parts: [{ n: 1, key: 'k', plainBytes: plain.byteLength, cipherBytes: sealed.bytes, sha256: sealed.sha256 }],
    } as unknown as Manifest;
    return { rt, identity, manifest };
  }

  async function drain(rt: OwnRuntime, manifest: Manifest, identities: string[]): Promise<number> {
    let total = 0;
    for await (const chunk of plaintextOfParts(rt, manifest, identities, ctx)) total += chunk.byteLength;
    return total;
  }

  test('a sealed part decrypts back to the plaintext it came from', async () => {
    const { rt, identity, manifest } = await sealedFixture();
    expect(await drain(rt, manifest, [identity])).toBe(manifest.plainBytes);
  });

  test('a manifest that claims less than the stream holds stops the restore', async () => {
    const { rt, identity, manifest } = await sealedFixture();
    const small = { ...manifest, plainBytes: manifest.plainBytes - 100 } as Manifest;
    const error = await rejection(drain(rt, small, [identity]));
    expect(error).toBeInstanceOf(OwnError);
    expect((error as OwnError).code).toBe('damaged');
  });

  test('a part whose size disagrees with its manifest entry is rejected', async () => {
    const { rt, identity, manifest } = await sealedFixture();
    const part = { ...manifest.parts[0]!, plainBytes: manifest.plainBytes + 1 };
    const wrong = { ...manifest, parts: [part] } as Manifest;
    const error = await rejection(drain(rt, wrong, [identity]));
    expect((error as OwnError).code).toBe('damaged');
  });

  test('a wrong identity fails with the friend-facing key message', async () => {
    const { rt, manifest } = await sealedFixture();
    const other = await generateSecretKey();
    const error = await rejection(drain(rt, manifest, [other]));
    expect((error as OwnError).code).toBe('wrong_key');
  });

  fdTest('stopping early releases the descriptor and leaves no part file behind', async () => {
    const { rt, identity, manifest } = await sealedFixture();
    const before = openFds();
    for await (const _chunk of plaintextOfParts(rt, manifest, [identity], ctx)) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(openFds()!).toBeLessThanOrEqual(before!);
    expect((await fs.readdir(rt.spoolDir)).filter((name) => name.startsWith('restore-'))).toEqual([]);
  });
});
