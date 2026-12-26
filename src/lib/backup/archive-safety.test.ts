import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import { createReadStream, createWriteStream } from 'fs';
import { Readable } from 'stream';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { createGzip, gzipSync } from 'zlib';
import { pack, type Headers } from 'tar-stream';
import { ArchiveNameGuard } from './archive-names';
import { scanPathRestoreArchive } from './path-stream-restore';
import { scanVolumeArchive } from '@/lib/docker/volume-restore-check';

type Member = { type: string; name: string; linkTarget?: string };

/** Run the path-restore scan over in-memory members. */
async function scanMembers(members: Member[], options?: { allowExternalSymlinks?: boolean }) {
  return scanPathRestoreArchive(membersArchive(members), {
    allowExternalSymlinks: options?.allowExternalSymlinks ?? false,
  });
}

function membersArchive(members: Member[]): Readable {
  const flags: Record<string, string> = { '-': '0', d: '5', l: '2', h: '1' };
  return Readable.from([
    gzipSync(
      Buffer.concat([
        ...members.map((m) =>
          rawTarHeader({ name: m.name, type: flags[m.type] ?? m.type, linkname: m.linkTarget })
        ),
        Buffer.alloc(1024),
      ])
    ),
  ]);
}

async function writeTarGz(
  archivePath: string,
  entries: Array<{ header: Headers; body?: string }>
): Promise<void> {
  const archive = pack();
  const writing = pipeline(archive, createGzip(), createWriteStream(archivePath));
  for (const entry of entries) {
    archive.entry(entry.header, entry.body ?? '');
  }
  archive.finalize();
  await writing;
}

describe('path archive scan', () => {
  test('accepts ordinary members and internal symlinks/hardlinks', async () => {
    await expect(scanMembers([
        { type: 'd', name: 'app/' },
        { type: '-', name: 'app/data.txt' },
        { type: 'l', name: 'app/current', linkTarget: 'data.txt' },
        { type: 'h', name: 'app/copy.txt', linkTarget: 'app/data.txt' },
      ])
    ).resolves.toBeDefined();
  });

  test('rejects absolute and traversal member names', async () => {
    await expect(scanMembers([{ type: '-', name: '/etc/passwd' }])).rejects.toThrow(/absolute/i);
    await expect(scanMembers([{ type: '-', name: '../outside' }])).rejects.toThrow(/traversal/i);
  });

  test('rejects escaping symlink targets', async () => {
    await expect(scanMembers([
        { type: 'd', name: 'app/' },
        { type: 'l', name: 'app/link', linkTarget: '../../outside' },
      ])
    ).rejects.toThrow(/symlink|traversal/i);
    await expect(scanMembers([{ type: 'l', name: 'link', linkTarget: '/etc/passwd' }])
    ).rejects.toThrow(/absolute/i);
  });

  test('rejects escaping or absent hardlink targets', async () => {
    await expect(scanMembers([{ type: 'h', name: 'copy', linkTarget: '../outside' }])
    ).rejects.toThrow(/hardlink|traversal/i);
    await expect(scanMembers([{ type: 'h', name: 'copy', linkTarget: 'missing' }])
    ).rejects.toThrow(/not in archive/i);
  });

  test('reports external symlinks instead of throwing when restoring', async () => {
    const members = [
      { type: 'd', name: 'app/' },
      { type: 'l', name: 'app/abs', linkTarget: '/etc/passwd' },
      { type: 'l', name: 'app/up', linkTarget: '../../outside' },
      { type: 'l', name: 'app/ok', linkTarget: 'data.txt' },
    ];
    await expect(scanMembers(members)).rejects.toThrow(/symlink/i);
    const scan = await scanMembers(members, { allowExternalSymlinks: true });
    expect(scan.externalSymlinks).toBe(2);
    expect(scan.symlinks).toBe(3);
  });

  test('still rejects unsafe member names and hardlinks when tolerating symlinks', async () => {
    const options = { allowExternalSymlinks: true };
    await expect(scanMembers([{ type: '-', name: '/etc/passwd' }], options)
    ).rejects.toThrow(/absolute/i);
    await expect(scanMembers([{ type: '-', name: '../outside' }], options)
    ).rejects.toThrow(/traversal/i);
    await expect(scanMembers(
        [
          { type: '-', name: 'app/data.txt' },
          { type: 'h', name: 'copy', linkTarget: '../outside' },
        ],
        options
      )
    ).rejects.toThrow(/hardlink|traversal/i);
    await expect(scanMembers(
        [{ type: 'h', name: 'copy', linkTarget: 'missing' }],
        options
      )
    ).rejects.toThrow(/not in archive/i);
  });
});

describe('path archive scan: symlink parents', () => {
  test('rejects members written through a symlink member', async () => {
    await expect(scanMembers(
        [
          { type: 'l', name: 'd', linkTarget: '/etc' },
          { type: '-', name: 'd/passwd' },
        ],
        { allowExternalSymlinks: true }
      )
    ).rejects.toThrow('path goes through a symlink');
    await expect(scanMembers([
        { type: 'd', name: 'sub/' },
        { type: 'l', name: 'a', linkTarget: 'sub' },
        { type: '-', name: 'a/x' },
      ])
    ).rejects.toThrow('path goes through a symlink');
  });
});

/** Build a valid ustar header block (tar-stream rejects a wrong checksum). */
function rawTarHeader(options: {
  name: string;
  type?: string;
  size?: number;
  linkname?: string;
}): Buffer {
  const header = Buffer.alloc(512);
  header.write(options.name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${(options.size ?? 0).toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write(options.type ?? '0', 156, 1, 'ascii');
  header.write(options.linkname ?? '', 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

async function writeManyEmptyMembers(
  archivePath: string,
  count: number
): Promise<void> {
  const header = rawTarHeader({ name: 'data/file' });
  const endOfArchive = Buffer.alloc(1024);
  const blocks = Readable.from(
    (function* generate() {
      for (let i = 0; i < count; i++) yield header;
      yield endOfArchive;
    })()
  );
  await pipeline(blocks, createGzip({ level: 1 }), createWriteStream(archivePath));
}

describe('scanVolumeArchive', () => {
  test(
    'accepts an archive with far more members than the in-memory list cap',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-tar-stream-'));
      const archive = path.join(root, 'many.tar.gz');
      try {
        // The old readTarGzMembers-based check refused > 500 000 members; a
        // Docker volume restore must not fail only because it has many files.
        await writeManyEmptyMembers(archive, 600_000);
        await expect(scanVolumeArchive({ kind: 'file', path: archive })).resolves.toBeDefined();
        const scan = await scanPathRestoreArchive(createReadStream(archive), {
          allowExternalSymlinks: true,
        });
        expect(scan.members).toBe(600_000);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
    120_000
  );

  const volume = (members: Member[]) => scanVolumeArchive(membersArchive(members));

  test('allows a symlink with any target, devices and backslashes (TAR-3, TAR-4)', async () => {
    const names = await volume([
      { type: 'd', name: './' },
      { type: 'l', name: './abs', linkTarget: '/usr/share/app' },
      { type: 'l', name: './up', linkTarget: '../../outside' },
      { type: '-', name: './win\\cache\\f' },
      { type: '6', name: './pipe' },
      { type: '3', name: './null' },
    ]);
    expect(names.kindOf(Buffer.from('win\\cache\\f'))).toBe('non-dir');
    expect(names.kindOf(Buffer.from('win'))).toBeNull();
  });

  test('refuses every way of writing through an archived symlink (TAR-4)', async () => {
    const link = { type: 'l', name: './d', linkTarget: '/etc' };
    const through = /through a symlink/;
    const cases: Member[][] = [
      [link, { type: '-', name: './d/passwd' }],
      [link, { type: '-', name: 'd//./passwd' }],
      [link, { type: 'd', name: './d/sub/' }],
      [link, { type: 'l', name: './d/x', linkTarget: 'y' }],
      [link, { type: '-', name: './d/a/b/c' }],
      // The symlink comes after the member, or is replaced by a folder.
      [{ type: '-', name: './d/passwd' }, link],
      [link, { type: 'd', name: './d/' }],
      [{ type: 'd', name: './d/' }, link],
      [link, { type: '-', name: './d' }, { type: '-', name: './d/passwd' }],
      // A hard link to the symlink is the same symlink under another name.
      [link, { type: 'h', name: './e', linkTarget: './d' }, { type: '-', name: './e/passwd' }],
      [
        link,
        { type: 'h', name: './e', linkTarget: './d' },
        { type: 'h', name: './f', linkTarget: './e' },
        { type: '-', name: './f/passwd' },
      ],
      [link, { type: 'h', name: './shadow', linkTarget: './d/shadow' }],
    ];
    for (const members of cases) {
      await expect(volume(members)).rejects.toThrow(through);
      await expect(scanMembers(members, { allowExternalSymlinks: true })).rejects.toThrow(through);
    }
  });

  test('refuses hard links leaving the volume or without an earlier target', async () => {
    const file = { type: '-', name: './a' };
    for (const target of ['/etc/shadow', '../x', './a/../../x', './missing']) {
      await expect(volume([file, { type: 'h', name: './b', linkTarget: target }])).rejects.toThrow(
        /absolute|traversal|not in archive/
      );
    }
    await expect(volume([{ type: 'h', name: './b', linkTarget: './a' }, file])).rejects.toThrow(
      'not in archive'
    );
  });

  test('refuses names BusyBox tar would read differently', async () => {
    const record = (key: string, value: string) => {
      const body = ` ${key}=${value}\n`;
      return Buffer.from(`${body.length + 2}${body}`);
    };
    const payload = Buffer.alloc(512);
    const path = record('path', 'safe-name');
    path.copy(payload);
    const archive = gzipSync(
      Buffer.concat([
        rawTarHeader({ name: 'pax', type: 'x', size: path.length }),
        payload,
        rawTarHeader({ name: 'link/evil' }),
        Buffer.alloc(1024),
      ])
    );
    await expect(scanVolumeArchive(Readable.from([archive]))).rejects.toThrow('pax header');
  });

  test('refuses an archive cut before its end marker', async () => {
    const cut = gzipSync(rawTarHeader({ name: './a' }));
    await expect(scanVolumeArchive(Readable.from([cut]))).rejects.toThrow('end-of-archive');
  });

  test('rejects a hardlink target that escapes the archive root', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-tar-stream-'));
    const archive = path.join(root, 'hardlink.tar.gz');
    try {
      await writeTarGz(archive, [
        { header: { type: 'file', name: 'app/data.txt' }, body: 'ok' },
        { header: { type: 'link', name: 'app/copy', linkname: '../outside' } },
      ]);
      await expect(scanVolumeArchive({ kind: 'file', path: archive })).rejects.toThrow(/hardlink|traversal/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('honors an aborted signal before reading the archive', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-tar-abort-'));
    const archive = path.join(root, 'ok.tar.gz');
    const controller = new AbortController();
    controller.abort(new Error('cancelled validation'));
    try {
      await writeTarGz(archive, [
        { header: { type: 'file', name: 'app/data.txt' }, body: 'ok' },
      ]);
      await expect(
        scanVolumeArchive({ kind: 'file', path: archive }, controller.signal)
      ).rejects.toThrow('cancelled validation');
      await expect(
        scanPathRestoreArchive(membersArchive([]), {
          allowExternalSymlinks: false,
          signal: controller.signal,
        })
      ).rejects.toThrow('cancelled validation');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('rejects absolute and traversal member names', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-tar-stream-'));
    try {
      const absolute = path.join(root, 'absolute.tar.gz');
      await writeTarGz(absolute, [
        { header: { type: 'file', name: '/etc/passwd' }, body: 'bad' },
      ]);
      await expect(scanVolumeArchive({ kind: 'file', path: absolute })).rejects.toThrow(/absolute/i);

      const traversal = path.join(root, 'traversal.tar.gz');
      await writeTarGz(traversal, [
        { header: { type: 'file', name: 'app/../../outside' }, body: 'bad' },
      ]);
      await expect(scanVolumeArchive({ kind: 'file', path: traversal })).rejects.toThrow(/traversal/i);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('ArchiveNameGuard', () => {
  test('keeps every name apart at scale and finds symlinks added at any point (TAR-5)', () => {
    const guard = new ArchiveNameGuard();
    const count = 300_000;
    for (let i = 0; i < count; i += 1) {
      const name = Buffer.from(`t/${i % 1000}/f${i}`);
      guard.add({ kind: i % 3 === 0 ? 'symlink' : 'file', name, display: '', size: i });
    }
    expect(guard.count).toBe(count + 1000 + 1);
    for (let i = 0; i < count; i += 997) {
      const name = `t/${i % 1000}/f${i}`;
      const below = () =>
        guard.add({ kind: 'file', name: Buffer.from(`${name}/x`), display: 'x' });
      if (i % 3 === 0) expect(below).toThrow('through a symlink');
      else {
        const link = guard.add({
          kind: 'hardlink',
          name: Buffer.from(`l/${i}`),
          display: '',
          link: Buffer.from(name),
        });
        expect(link.linkedSize).toBe(i);
      }
    }
  });
});
