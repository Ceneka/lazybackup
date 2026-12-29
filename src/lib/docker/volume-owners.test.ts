import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PassThrough, Readable } from 'stream';
import { gzipSync } from 'zlib';
import type { StreamChildProcess, StreamSpawn } from '@/lib/ssh/stream-command';
import { scanVolumeArchive } from './volume-restore-check';
import {
  buildDockerVolumeOwnerFixScript,
  BUSYBOX_OWNER_ID_LIMIT,
  serializeVolumeOwnerRecord,
  VolumeOwnerRecords,
  type VolumeOwnerRecord,
} from './volume-owners';
import { restoreDockerVolume, restoreDockerVolumeLocal } from './volumes';

// ---------------------------------------------------------------------------
// Raw tar helpers (tar-stream refuses base-256 ids and pax uid/gid records)
// ---------------------------------------------------------------------------

function octalField(value: number, length: number): Buffer {
  const text = value.toString(8).padStart(length - 1, '0');
  if (text.length === length) return Buffer.from(text, 'ascii');
  if (text.length > length) throw new Error(`octal field overflow for ${value}`);
  return Buffer.from(`${text}\0`, 'ascii');
}

function base256Field(value: number, length: number): Buffer {
  const field = Buffer.alloc(length);
  field[0] = 0x80;
  let rest = BigInt(value);
  for (let i = length - 1; i >= 1; i -= 1) {
    field[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  if (rest !== 0n) throw new Error(`base-256 field overflow for ${value}`);
  return field;
}

type RawHeaderOptions = {
  name: string;
  type?: string;
  mode?: number;
  uid?: number;
  gid?: number;
  /** Encode the uid/gid header fields in GNU base-256 instead of octal. */
  uidBase256?: number;
  gidBase256?: number;
  size?: number;
  linkname?: string;
  uname?: string;
  gname?: string;
};

function rawTarHeader(options: RawHeaderOptions): Buffer {
  const header = Buffer.alloc(512);
  header.write(options.name, 0, 100, 'utf8');
  octalField(options.mode ?? 0o644, 8).copy(header, 100);
  if (options.uidBase256 !== undefined) {
    base256Field(options.uidBase256, 8).copy(header, 108);
  } else {
    octalField(options.uid ?? 0, 8).copy(header, 108);
  }
  if (options.gidBase256 !== undefined) {
    base256Field(options.gidBase256, 8).copy(header, 116);
  } else {
    octalField(options.gid ?? 0, 8).copy(header, 116);
  }
  octalField(options.size ?? 0, 12).copy(header, 124);
  octalField(0, 12).copy(header, 136);
  header.write('        ', 148, 8, 'ascii');
  header.write(options.type ?? '0', 156, 1, 'ascii');
  header.write(options.linkname ?? '', 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write(options.uname ?? '', 265, 32, 'utf8');
  header.write(options.gname ?? '', 297, 32, 'utf8');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function paxRecord(key: string, value: string): Buffer {
  const tail = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(tail) + 1;
  for (;;) {
    const next = String(length).length + Buffer.byteLength(tail);
    if (next === length) break;
    length = next;
  }
  return Buffer.from(`${length}${tail}`, 'utf8');
}

function paxArchive(records: Buffer[], member: RawHeaderOptions): Buffer {
  const payload = Buffer.concat(records);
  const padded = Buffer.alloc(Math.ceil(payload.length / 512) * 512);
  payload.copy(padded);
  return Buffer.concat([
    rawTarHeader({ name: 'PaxHeaders/member', type: 'x', size: payload.length }),
    padded,
    rawTarHeader(member),
    Buffer.alloc(1024),
  ]);
}

function singleMemberArchive(header: RawHeaderOptions): Buffer {
  return Buffer.concat([rawTarHeader(header), Buffer.alloc(1024)]);
}

async function scanRecords(members: Buffer[]): Promise<VolumeOwnerRecord[]> {
  const records: VolumeOwnerRecord[] = [];
  const archive = gzipSync(Buffer.concat(members));
  await scanVolumeArchive(Readable.from([archive]), undefined, {
    onOwnerRecord: (record) => {
      records.push({
        ...record,
        // Copy: the scanner reuses its buffers for later members.
        pathBytes: Buffer.from(record.pathBytes),
      });
    },
  });
  return records;
}

describe('scanVolumeArchive owner records', () => {
  test('collects ids from octal headers, GNU base-256 and pax uid/gid', async () => {
    const records = await scanRecords([
      // Small octal ids: not recorded.
      singleMemberArchive({ name: './small', uid: 1000, gid: 1000, mode: 0o640 }),
      // Max 8-digit octal field (0xFFFFFF, still representable): not recorded.
      singleMemberArchive({ name: './at-limit', uid: 0xffffff, gid: 0 }),
      // Base-256 uid, octal gid.
      singleMemberArchive({
        name: './dir/base256',
        uidBase256: 1000660000,
        gid: 1000,
        mode: 0o4755,
      }),
      // Base-256 gid only.
      singleMemberArchive({
        name: './gid-only',
        uid: 10,
        gidBase256: 1000660001,
        mode: 0o2750,
      }),
      // Pax uid/gid override (BusyBox ignores those pax records).
      paxArchive(
        [paxRecord('uid', '1000660002'), paxRecord('gid', '1000660003')],
        { name: './pax/member', uid: 0, gid: 0, mode: 0o640 }
      ),
      // BusyBox tar packing a large id: low 24 bits in the numeric field and
      // the full decimal id in uname/gname (GNU tar lists uname by default).
      singleMemberArchive({
        name: './busybox-packed',
        uid: 1000660005 % 0x1000000,
        gid: 1000660006 % 0x1000000,
        uname: '1000660005',
        gname: '1000660006',
        mode: 0o640,
      }),
      // A numeric-looking user name that does not match the numeric field is
      // not treated as a truncated BusyBox id.
      singleMemberArchive({
        name: './not-truncated',
        uid: 1000,
        gid: 1000,
        uname: '1000660005',
        gname: '1000660006',
        mode: 0o640,
      }),
      // The volume root itself can carry a large owner (./ dir).
      singleMemberArchive({
        name: './',
        type: '5',
        uidBase256: 1000660004,
        gidBase256: 1000660004,
        mode: 0o750,
      }),
    ]);
    expect(records).toEqual([
      {
        uid: 1000660000,
        gid: 1000,
        mode: 0o4755,
        kind: 'file',
        pathBytes: Buffer.from('dir/base256'),
      },
      {
        uid: 10,
        gid: 1000660001,
        mode: 0o2750,
        kind: 'file',
        pathBytes: Buffer.from('gid-only'),
      },
      {
        uid: 1000660002,
        gid: 1000660003,
        mode: 0o640,
        kind: 'file',
        pathBytes: Buffer.from('pax/member'),
      },
      {
        uid: 1000660005,
        gid: 1000660006,
        mode: 0o640,
        kind: 'file',
        pathBytes: Buffer.from('busybox-packed'),
      },
      {
        uid: 1000660004,
        gid: 1000660004,
        mode: 0o750,
        kind: 'dir',
        pathBytes: Buffer.alloc(0),
      },
    ]);
  });

  test('keeps exact path bytes for spaces and newlines and symlink kinds', async () => {
    const records = await scanRecords([
      singleMemberArchive({
        name: './odd/-name with space\nand newline',
        uidBase256: 1000999999,
        gidBase256: 1000999999,
        mode: 0o4655,
      }),
      singleMemberArchive({
        name: './link',
        type: '2',
        linkname: 'target',
        uidBase256: 1000999999,
        gidBase256: 1000999999,
        mode: 0o777,
      }),
    ]);
    expect(records).toHaveLength(2);
    expect(records[0]!.pathBytes).toEqual(Buffer.from('odd/-name with space\nand newline'));
    expect(records[0]!.kind).toBe('file');
    expect(records[1]!.kind).toBe('symlink');
    expect(records[1]!.mode).toBe(0o777);
  });
});

// ---------------------------------------------------------------------------
// Temp record file + helper protocol
// ---------------------------------------------------------------------------

function splitProtocol(text: string): Array<{ op: string; a: string; b: string; paths: Buffer[] }> {
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [op, a, b, payload] = line.split(' ');
      const raw = Buffer.from(payload!, 'base64');
      const paths = raw.length === 0 ? [] : raw.toString('latin1').split('\0').slice(0, -1);
      return {
        op: op!,
        a: a!,
        b: b!,
        paths: paths.map((item) => Buffer.from(item, 'latin1')),
      };
    });
}

async function protocolFor(records: VolumeOwnerRecord[]): Promise<string> {
  const store = new VolumeOwnerRecords();
  for (const record of records) await store.add(record);
  await store.finishWriting();
  const chunks: Buffer[] = [];
  for await (const chunk of store.protocolStream()) chunks.push(Buffer.from(chunk));
  await store.dispose();
  return Buffer.concat(chunks).toString('utf8');
}

describe('VolumeOwnerRecords', () => {
  test('ignores small ids and creates no file', async () => {
    const store = new VolumeOwnerRecords();
    await store.add({
      uid: 1000,
      gid: 1000,
      mode: 0o644,
      kind: 'file',
      pathBytes: Buffer.from('a'),
    });
    expect(store.count).toBe(0);
    expect(store.filePath).toBeNull();
    await store.finishWriting();
    await store.dispose();
  });

  test('writes a 0600 lazybackup- temp file and removes it on dispose', async () => {
    const store = new VolumeOwnerRecords();
    await store.add({
      uid: BUSYBOX_OWNER_ID_LIMIT + 1,
      gid: BUSYBOX_OWNER_ID_LIMIT + 1,
      mode: 0o640,
      kind: 'file',
      pathBytes: Buffer.from('dir/file'),
    });
    const file = store.filePath;
    expect(file).not.toBeNull();
    expect(path.basename(file!)).toMatch(/^lazybackup-/);
    expect(path.dirname(file!)).toBe(os.tmpdir());
    expect((await fs.stat(file!)).mode & 0o777).toBe(0o600);
    await store.finishWriting();
    expect(await fs.readFile(file!, 'utf8')).toBe(
      serializeVolumeOwnerRecord({
        uid: BUSYBOX_OWNER_ID_LIMIT + 1,
        gid: BUSYBOX_OWNER_ID_LIMIT + 1,
        mode: 0o640,
        kind: 'file',
        pathBytes: Buffer.from('dir/file'),
      })
    );
    await store.dispose();
    await expect(fs.stat(file!)).rejects.toThrow();
  });

  test('streams owner groups with NUL paths and setuid/setgid chmod lists', async () => {
    const protocol = await protocolFor([
      {
        uid: 1000660000,
        gid: 1000660000,
        mode: 0o4755,
        kind: 'file',
        pathBytes: Buffer.from('bin/suid tool'),
      },
      {
        uid: 1000660000,
        gid: 1000660000,
        mode: 0o2755,
        kind: 'dir',
        pathBytes: Buffer.from('shared'),
      },
      {
        uid: 1000660000,
        gid: 1000660000,
        mode: 0o4755,
        kind: 'symlink',
        pathBytes: Buffer.from('link'),
      },
      {
        uid: 1000660000,
        gid: 1000660000,
        mode: 0o640,
        kind: 'file',
        pathBytes: Buffer.from('plain'),
      },
      {
        uid: 1000660001,
        gid: 1000660002,
        mode: 0o750,
        kind: 'dir',
        pathBytes: Buffer.alloc(0),
      },
    ]);
    const lines = splitProtocol(protocol);
    expect(lines.map((line) => [line.op, line.a])).toEqual([
      ['C', '1000660000'],
      ['M', '4755'],
      ['M', '2755'],
      ['C', '1000660001'],
    ]);
    expect(lines[0]!.b).toBe('1000660000');
    expect(lines[3]!.b).toBe('1000660002');
    expect(lines[0]!.paths).toEqual([
      Buffer.from('./bin/suid tool'),
      Buffer.from('./shared'),
      Buffer.from('./link'),
      Buffer.from('./plain'),
    ]);
    // Symlinks never get a chmod, even with setuid bits in their header.
    expect(lines[1]!.paths).toEqual([Buffer.from('./bin/suid tool')]);
    expect(lines[2]!.paths).toEqual([Buffer.from('./shared')]);
    expect(lines[3]!.paths).toEqual([Buffer.from('./')]);
  });

  test('protocol stream honors an AbortSignal', async () => {
    const store = new VolumeOwnerRecords();
    await store.add({
      uid: 1000660000,
      gid: 1000660000,
      mode: 0o644,
      kind: 'file',
      pathBytes: Buffer.from('a'),
    });
    await store.finishWriting();
    try {
      const controller = new AbortController();
      const reason = new Error('cancelled owner stream');
      controller.abort(reason);
      const stream = store.protocolStream(controller.signal);
      await expect(
        (async () => {
          for await (const _chunk of stream) {
            // should not yield
          }
        })()
      ).rejects.toBe(reason);
    } finally {
      await store.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// Helper script run in real sh with stub chown/chmod
// ---------------------------------------------------------------------------

function stubScript(logPath: string, exitCode = 0): string {
  return [
    '#!/bin/sh',
    '{',
    '  for arg in "$@"; do printf \'%s\\0\' "$arg"; done',
    '  printf \'\\0\'',
    `} >> '${logPath}'`,
    `exit ${exitCode}`,
  ].join('\n');
}

function parseInvocationLog(bytes: Buffer): string[][] {
  const invocations: string[][] = [];
  let current: string[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) continue;
    const arg = bytes.subarray(start, i).toString('utf8');
    start = i + 1;
    if (arg === '') {
      if (current.length > 0) invocations.push(current);
      current = [];
    } else {
      current.push(arg);
    }
  }
  return invocations;
}

async function runOwnerScript(protocol: string, options?: { chownExit?: number }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-owner-script-'));
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  const chownLog = path.join(root, 'chown.log');
  const chmodLog = path.join(root, 'chmod.log');
  await fs.writeFile(
    path.join(bin, 'chown'),
    stubScript(chownLog, options?.chownExit ?? 0),
    { mode: 0o755 }
  );
  await fs.writeFile(path.join(bin, 'chmod'), stubScript(chmodLog), { mode: 0o755 });
  try {
    let status = 0;
    let stderr = '';
    try {
      execFileSync('sh', ['-c', buildDockerVolumeOwnerFixScript()], {
        cwd: root,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        input: protocol,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      const err = error as { status?: number; stderr?: Buffer };
      status = err.status ?? 1;
      stderr = err.stderr?.toString('utf8') ?? '';
    }
    return {
      status,
      stderr,
      chown: parseInvocationLog(await fs.readFile(chownLog).catch(() => Buffer.alloc(0))),
      chmod: parseInvocationLog(await fs.readFile(chmodLog).catch(() => Buffer.alloc(0))),
    };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe('buildDockerVolumeOwnerFixScript', () => {
  test('is valid POSIX shell', () => {
    expect(() =>
      execFileSync('sh', ['-n', '-c', buildDockerVolumeOwnerFixScript()], { stdio: 'pipe' })
    ).not.toThrow();
  });

  test('chowns paths with spaces, newlines and leading dashes; chmods setuid/setgid only', async () => {
    const protocol = await protocolFor([
      {
        uid: 1000660000,
        gid: 1000660001,
        mode: 0o755,
        kind: 'dir',
        pathBytes: Buffer.alloc(0),
      },
      {
        uid: 1000660000,
        gid: 1000660001,
        mode: 0o4755,
        kind: 'file',
        pathBytes: Buffer.from('bin/suid tool'),
      },
      {
        uid: 1000660000,
        gid: 1000660001,
        mode: 0o2755,
        kind: 'dir',
        pathBytes: Buffer.from('dir with space'),
      },
      {
        uid: 1000660000,
        gid: 1000660001,
        mode: 0o640,
        kind: 'file',
        pathBytes: Buffer.from('-leading'),
      },
      {
        uid: 1000660000,
        gid: 1000660001,
        mode: 0o600,
        kind: 'file',
        pathBytes: Buffer.from('dir/line\nbreak'),
      },
      {
        uid: 1000660000,
        gid: 1000660001,
        mode: 0o4755,
        kind: 'symlink',
        pathBytes: Buffer.from('setuid-link'),
      },
      {
        uid: 1000660002,
        gid: 1000660003,
        mode: 0o640,
        kind: 'file',
        pathBytes: Buffer.from('other-owner'),
      },
    ]);
    const result = await runOwnerScript(protocol);
    expect(result.status).toBe(0);

    expect(result.chown).toEqual([
      [
        '-h',
        '1000660000:1000660001',
        '--',
        './',
        './bin/suid tool',
        './dir with space',
        './-leading',
        './dir/line\nbreak',
        './setuid-link',
      ],
      ['-h', '1000660002:1000660003', '--', './other-owner'],
    ]);
    expect(result.chmod).toEqual([
      ['4755', '--', './bin/suid tool'],
      ['2755', '--', './dir with space'],
    ]);
  });

  test('fails with a non-zero status when chown fails', async () => {
    const protocol = await protocolFor([
      {
        uid: 1000660000,
        gid: 1000660000,
        mode: 0o640,
        kind: 'file',
        pathBytes: Buffer.from('file'),
      },
    ]);
    const result = await runOwnerScript(protocol, { chownExit: 1 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('chown 1000660000:1000660000 failed');
  });
});

// ---------------------------------------------------------------------------
// restoreDockerVolumeLocal: second helper pass after extraction
// ---------------------------------------------------------------------------

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  kill(): boolean {
    return true;
  }
}

function tarGzWithLargeOwner(): Buffer {
  return gzipSync(
    Buffer.concat([
      rawTarHeader({
        name: './dir/',
        type: '5',
        uidBase256: 1000660000,
        gidBase256: 1000660001,
        mode: 0o750,
      }),
      rawTarHeader({
        name: './dir/file with space',
        uidBase256: 1000660000,
        gidBase256: 1000660001,
        mode: 0o4755,
      }),
      Buffer.alloc(1024),
    ])
  );
}

function capturingSpawn(options?: { failSecond?: boolean }) {
  const calls: Array<{
    command: string;
    args: readonly string[];
    received: Buffer;
  }> = [];
  const spawnImpl: StreamSpawn = (command, args) => {
    const call = { command, args, received: Buffer.alloc(0) };
    calls.push(call);
    const child = new FakeChild();
    const chunks: Buffer[] = [];
    const index = calls.length;
    child.stdin.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    child.stdin.on('end', () => {
      call.received = Buffer.concat(chunks);
      queueMicrotask(() => {
        if (options?.failSecond && index === 2) {
          child.stderr.write('chown: ./dir: Operation not permitted\n');
          child.emit('exit', 1, null);
          child.emit('close', 1, null);
        } else {
          child.emit('exit', 0, null);
          child.emit('close', 0, null);
        }
      });
    });
    return child as unknown as StreamChildProcess;
  };
  return { spawnImpl, calls };
}

const okShell = async () => ({ code: 0, stderr: '', stdout: '' });

describe('restoreDockerVolumeLocal owner fix pass', () => {
  test('runs a second helper container only when large ids are present', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-owner-restore-'));
    const archive = path.join(tmpDir, 'vol.tar.gz');
    await fs.writeFile(archive, tarGzWithLargeOwner());
    const beforeTemp = new Set(await fs.readdir(os.tmpdir()));
    const { spawnImpl, calls } = capturingSpawn();
    try {
      const result = await restoreDockerVolumeLocal(
        'vol',
        { kind: 'file', path: archive },
        { runShell: okShell, spawnImpl }
      );
      expect(calls).toHaveLength(2);
      expect(calls[0]!.args.join(' ')).toContain('tar xzf -');
      const ownerCommand = calls[1]!.args.join(' ');
      expect(ownerCommand).toContain('docker run --rm -i -w /data');
      expect(ownerCommand).toContain('type=volume,source=vol,target=/data');
      expect(ownerCommand).toContain('chown -h');
      const lines = splitProtocol(calls[1]!.received.toString('utf8'));
      expect(lines).toHaveLength(2);
      expect(lines[0]!.op).toBe('C');
      expect(lines[0]!.a).toBe('1000660000');
      expect(lines[0]!.b).toBe('1000660001');
      expect(lines[0]!.paths).toEqual([
        Buffer.from('./dir'),
        Buffer.from('./dir/file with space'),
      ]);
      expect(lines[1]!.op).toBe('M');
      expect(lines[1]!.a).toBe('4755');
      expect(lines[1]!.paths).toEqual([Buffer.from('./dir/file with space')]);
      expect(result.notes.join('\n')).toContain(
        'Applied exact uid/gid to 2 restored member(s) with ids above 16777215'
      );
      const afterTemp = await fs.readdir(os.tmpdir());
      expect(
        afterTemp.filter(
          (name) => name.startsWith('lazybackup-volume-owners-') && !beforeTemp.has(name)
        )
      ).toEqual([]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('a failing second pass fails the restore with a clear message', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-owner-restore-'));
    const archive = path.join(tmpDir, 'vol.tar.gz');
    await fs.writeFile(archive, tarGzWithLargeOwner());
    const beforeTemp = new Set(await fs.readdir(os.tmpdir()));
    const { spawnImpl, calls } = capturingSpawn({ failSecond: true });
    try {
      const error = await restoreDockerVolumeLocal(
        'vol',
        { kind: 'file', path: archive },
        { runShell: okShell, spawnImpl }
      ).catch((err: unknown) => err as Error);
      expect(calls).toHaveLength(2);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('The files were extracted into Docker volume vol');
      expect(error.message).toContain('The data is restored');
      expect(error.message).toContain('owners');
      const afterTemp = await fs.readdir(os.tmpdir());
      expect(
        afterTemp.filter(
          (name) => name.startsWith('lazybackup-volume-owners-') && !beforeTemp.has(name)
        )
      ).toEqual([]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('works with a reopenable stream input (dedup): verify pass, extract, then owners', async () => {
    const bytes = tarGzWithLargeOwner();
    let opens = 0;
    const input = {
      kind: 'stream' as const,
      label: 'vol.tar.gz',
      rawSize: null,
      size: null,
      open: () => {
        opens += 1;
        return Readable.from([bytes]);
      },
    };
    const { spawnImpl, calls } = capturingSpawn();
    const result = await restoreDockerVolumeLocal('vol', input, {
      runShell: okShell,
      spawnImpl,
    });
    expect(opens).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args.join(' ')).toContain('docker run --rm -i -w /data');
    expect(result.notes.join('\n')).toContain('Applied exact uid/gid to 2');
  });

  test('remote SSH restore runs the owner helper after extraction', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-owner-restore-'));
    const archive = path.join(tmpDir, 'vol.tar.gz');
    await fs.writeFile(archive, tarGzWithLargeOwner());
    const { spawnImpl, calls } = capturingSpawn();
    try {
      const result = await restoreDockerVolume({
        ssh: {
          execCommand: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }),
        } as never,
        volumeName: 'vol',
        input: { kind: 'file', path: archive },
        target: { username: 'u', host: 'h', port: 22, identityKeyPath: '/tmp/fake-key' },
        spawnImpl,
      });
      expect(calls).toHaveLength(2);
      const remoteCommands = calls.map((call) => call.args[call.args.length - 1] ?? '');
      expect(remoteCommands[0]).toContain('tar xzf -');
      expect(remoteCommands[1]).toContain('docker run --rm -i -w /data');
      expect(remoteCommands[1]).toContain('type=volume,source=vol,target=/data');
      const lines = splitProtocol(calls[1]!.received.toString('utf8'));
      expect(lines[0]!.paths).toEqual([
        Buffer.from('./dir'),
        Buffer.from('./dir/file with space'),
      ]);
      expect(result.notes.join('\n')).toContain('Applied exact uid/gid to 2');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('selective restore runs the preserve script and still fixes only tar members', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-owner-restore-'));
    const archive = path.join(tmpDir, 'vol.tar.gz');
    await fs.writeFile(archive, tarGzWithLargeOwner());
    const { spawnImpl, calls } = capturingSpawn();
    try {
      const result = await restoreDockerVolumeLocal(
        'vol',
        { kind: 'file', path: archive },
        {
          runShell: okShell,
          spawnImpl,
          preserveExistingMetadata: true,
          preserveDirs: [''],
        }
      );
      expect(calls).toHaveLength(2);
      expect(calls[0]!.args.join(' ')).toContain('lb-dir-meta');
      const lines = splitProtocol(calls[1]!.received.toString('utf8'));
      expect(lines[0]!.paths).toEqual([
        Buffer.from('./dir'),
        Buffer.from('./dir/file with space'),
      ]);
      expect(result.notes.join('\n')).toContain('Applied exact uid/gid to 2');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('no second helper and no temp file for small ids', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-owner-restore-'));
    const archive = path.join(tmpDir, 'vol.tar.gz');
    const beforeTemp = new Set(await fs.readdir(os.tmpdir()));
    await fs.writeFile(
      archive,
      gzipSync(
        Buffer.concat([
          rawTarHeader({ name: './plain', uid: 1000, gid: 1000, mode: 0o640 }),
          Buffer.alloc(1024),
        ])
      )
    );
    const { spawnImpl, calls } = capturingSpawn();
    try {
      const result = await restoreDockerVolumeLocal(
        'vol',
        { kind: 'file', path: archive },
        { runShell: okShell, spawnImpl }
      );
      expect(calls).toHaveLength(1);
      expect(result.notes).toEqual([]);
      const afterTemp = await fs.readdir(os.tmpdir());
      expect(
        afterTemp.filter(
          (name) => name.startsWith('lazybackup-volume-owners-') && !beforeTemp.has(name)
        )
      ).toEqual([]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
