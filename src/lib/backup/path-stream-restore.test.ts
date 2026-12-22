import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PassThrough, Readable } from 'stream';
import { gunzipSync, gzipSync } from 'zlib';
import { pack } from 'tar-stream';
import { tarMembers } from '@/lib/dedup/tar-reader';
import { buildRawTarHeaderBlocks } from '@/lib/dedup/tar-writer';
import type { RestoreArtifactStreamInput } from './restore-input';
import {
  buildGitRemoteExtractCommand,
  buildRemotePathRestoreCommands,
  isRsyncUnsafeSymlink,
  restorePathStreamLocal,
  restorePathStreamRemote,
  restorePathStreamS3,
  RESTORE_TEMP_MARKER,
  scanPathRestoreArchive,
  type S3RestoreSink,
} from './path-stream-restore';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-path-stream-'));
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

let counter = 0;
async function scratch(name: string): Promise<string> {
  counter += 1;
  const dir = path.join(root, `${counter}-${name}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

function streamInput(file: string): RestoreArtifactStreamInput {
  return { kind: 'stream', label: path.basename(file), open: () => createReadStream(file) };
}

function bufferInput(bytes: Buffer): RestoreArtifactStreamInput {
  return { kind: 'stream', label: 'archive.tar.gz', open: () => Readable.from([bytes]) };
}

/** First pass is complete; later passes emit `cut` bytes, then fail. */
function failingLaterPasses(bytes: Buffer, cut: number): RestoreArtifactStreamInput {
  let passes = 0;
  return {
    kind: 'stream',
    label: 'archive.tar.gz',
    open: () => {
      passes += 1;
      if (passes === 1) return Readable.from([bytes]);
      const out = new PassThrough();
      out.write(bytes.subarray(0, cut));
      setTimeout(() => out.destroy(new Error('chunk store verification failed')), 20);
      return out;
    },
  };
}

type Entry = Parameters<ReturnType<typeof pack>['entry']>[0];

async function tarStreamArchive(entries: Array<Entry & { content?: string }>): Promise<Buffer> {
  const archive = pack();
  const parts: Buffer[] = [];
  archive.on('data', (chunk: Buffer) => parts.push(chunk));
  const done = new Promise<void>((resolve) => archive.on('end', () => resolve()));
  for (const { content, ...header } of entries) {
    archive.entry(header, content ?? undefined);
  }
  archive.finalize();
  await done;
  return gzipSync(Buffer.concat(parts));
}

/** A tree with a root folder, nested dirs, modes, mtimes, hard + symlinks. */
async function buildTree(dir: string): Promise<string> {
  const top = path.join(dir, 'app');
  await fs.mkdir(path.join(top, 'sub', 'deep'), { recursive: true });
  await fs.writeFile(path.join(top, 'a.txt'), 'alpha\n');
  await fs.writeFile(path.join(top, 'sub', 'run.sh'), '#!/bin/sh\necho hi\n');
  await fs.chmod(path.join(top, 'sub', 'run.sh'), 0o750);
  await fs.writeFile(path.join(top, 'sub', 'deep', 'b.bin'), Buffer.alloc(70_000, 7));
  await fs.link(path.join(top, 'a.txt'), path.join(top, 'hard.txt'));
  await fs.symlink('a.txt', path.join(top, 'rel.lnk'));
  await fs.symlink('../a.txt', path.join(top, 'sub', 'up.lnk'));
  await fs.utimes(path.join(top, 'a.txt'), new Date('2020-01-02T03:04:05Z'), new Date('2020-01-02T03:04:05Z'));
  await fs.chmod(path.join(top, 'sub', 'deep'), 0o700);
  return top;
}

async function systemTarGz(cwd: string, name: string, file: string, extra: string[] = []) {
  execFileSync('tar', [...extra, '-czf', file, '-C', cwd, name]);
}

async function listTree(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string, rel: string) => {
    const entries = (await fs.readdir(current)).sort();
    for (const name of entries) {
      const full = path.join(current, name);
      const relName = rel ? `${rel}/${name}` : name;
      const st = await fs.lstat(full);
      if (st.isSymbolicLink()) out.push(`${relName} l ${await fs.readlink(full)}`);
      else if (st.isDirectory()) {
        out.push(`${relName} d ${(st.mode & 0o7777).toString(8)}`);
        await walk(full, relName);
      } else {
        const content = await fs.readFile(full);
        out.push(
          `${relName} f ${(st.mode & 0o7777).toString(8)} ${Math.floor(st.mtimeMs / 1000)} ${content.length} ${content.subarray(0, 8).toString('hex')}`
        );
      }
    }
  };
  await walk(dir, '');
  return out;
}

async function parentEntries(target: string): Promise<string[]> {
  return (await fs.readdir(path.dirname(target))).filter((name) => name.includes(RESTORE_TEMP_MARKER));
}

describe('scanPathRestoreArchive', () => {
  test('detects a root folder, a single file and a flat layout', async () => {
    const dir = await scratch('layouts');
    await buildTree(dir);
    const rootArchive = path.join(dir, 'root.tar.gz');
    await systemTarGz(dir, 'app', rootArchive);
    const scan = await scanPathRestoreArchive(createReadStream(rootArchive), {
      allowExternalSymlinks: true,
    });
    expect(scan.layout).toEqual({ kind: 'root', rootKey: 'app', rootName: 'app' });
    expect(scan.regularFiles).toBe(3);

    const single = path.join(dir, 'single.tar.gz');
    await systemTarGz(path.join(dir, 'app'), 'a.txt', single);
    const singleScan = await scanPathRestoreArchive(createReadStream(single), {
      allowExternalSymlinks: true,
    });
    expect(singleScan.layout).toMatchObject({ kind: 'file', fileName: 'a.txt', size: 6 });

    const flat = path.join(dir, 'flat.tar.gz');
    execFileSync('tar', ['-czf', flat, '-C', path.join(dir, 'app'), '.']);
    const flatScan = await scanPathRestoreArchive(createReadStream(flat), {
      allowExternalSymlinks: true,
    });
    expect(flatScan.layout).toEqual({ kind: 'flat' });
  });

  test('refuses unsafe archives with the same rules as the staged check', async () => {
    const cases: Array<{ entries: Array<Entry & { content?: string }>; error: RegExp }> = [
      { entries: [{ name: '/etc/passwd', content: 'x' }], error: /absolute path/ },
      { entries: [{ name: 'app/../../x', content: 'x' }], error: /path traversal/ },
      { entries: [{ name: 'app\\x', content: 'x' }], error: /invalid path encoding/ },
      {
        entries: [
          { name: 'app/', type: 'directory' },
          { name: 'app/d', type: 'symlink', linkname: 'sub' },
          { name: 'app/d/x', content: 'x' },
        ],
        error: /path goes through a symlink/,
      },
      {
        entries: [{ name: 'app/h', type: 'link', linkname: 'app/missing' }],
        error: /is not in archive/,
      },
      {
        entries: [{ name: 'app/h', type: 'link', linkname: '../x' }],
        error: /path traversal/,
      },
      {
        entries: [{ name: 'app/dev', type: 'character-device', devmajor: 1, devminor: 3 }],
        error: /unsupported type/,
      },
    ];
    for (const { entries, error } of cases) {
      const archive = await tarStreamArchive(entries);
      const failure = await scanPathRestoreArchive(Readable.from([archive]), {
        allowExternalSymlinks: true,
      }).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(error);
    }
  });

  test('strict mode refuses external symlinks; tolerant mode counts them', async () => {
    const archive = await tarStreamArchive([
      { name: 'app/', type: 'directory' },
      { name: 'app/abs', type: 'symlink', linkname: '/etc/passwd' },
      { name: 'app/esc', type: 'symlink', linkname: '../../outside' },
    ]);
    const scan = await scanPathRestoreArchive(Readable.from([archive]), {
      allowExternalSymlinks: true,
    });
    expect(scan.externalSymlinks).toBe(2);
    await expect(
      scanPathRestoreArchive(Readable.from([archive]), { allowExternalSymlinks: false })
    ).rejects.toThrow(/absolute target/);
  });

  test('refuses an archive without its end-of-archive marker', async () => {
    const blocks = buildRawTarHeaderBlocks({
      nameBytes: Buffer.from('app/x'),
      typeflag: '0',
      size: 1,
      mode: 0o644,
      uid: 0,
      gid: 0,
      mtime: 0,
      uname: '',
      gname: '',
    });
    const tar = Buffer.concat([...blocks, Buffer.from('x'), Buffer.alloc(511)]);
    await expect(
      scanPathRestoreArchive(Readable.from([gzipSync(tar)]), { allowExternalSymlinks: true })
    ).rejects.toThrow(/end-of-archive marker/);
    // Git restores use ignoreZeros (raw extraction) but still require a
    // zero end-of-archive block; a stream cut at a member boundary must fail.
    await expect(
      scanPathRestoreArchive(Readable.from([gzipSync(tar)]), {
        allowExternalSymlinks: false,
        ignoreZeros: true,
      })
    ).rejects.toThrow(/end-of-archive marker/);
  });

  test('a failing pass fails the scan', async () => {
    const dir = await scratch('scan-fail');
    await buildTree(dir);
    const archive = path.join(dir, 'a.tar.gz');
    await systemTarGz(dir, 'app', archive);
    const bytes = await fs.readFile(archive);
    const input = failingLaterPasses(bytes, 100);
    input.open(); // consume the good first pass
    await expect(
      scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true })
    ).rejects.toThrow(/chunk store verification failed/);
  });
});

describe('rsync --safe-links rule', () => {
  test('matches unsafe_symlink', () => {
    expect(isRsyncUnsafeSymlink('/abs', 'a')).toBe(true);
    expect(isRsyncUnsafeSymlink('', 'a')).toBe(true);
    expect(isRsyncUnsafeSymlink('b', 'a')).toBe(false);
    expect(isRsyncUnsafeSymlink('../b', 'a')).toBe(true);
    expect(isRsyncUnsafeSymlink('../b', 'd/a')).toBe(false);
    expect(isRsyncUnsafeSymlink('../../b', 'd/a')).toBe(true);
    expect(isRsyncUnsafeSymlink('x/../../b', 'd/a')).toBe(false);
    expect(isRsyncUnsafeSymlink('..', 'd/a')).toBe(false);
    expect(isRsyncUnsafeSymlink('..', 'a')).toBe(true);
  });
});

describe('restorePathStreamLocal', () => {
  test('a fresh target is extracted next to it and renamed; root stripped, links kept', async () => {
    const dir = await scratch('fresh');
    const top = await buildTree(dir);
    const archive = path.join(dir, 'a.tar.gz');
    await systemTarGz(dir, 'app', archive);
    const input = streamInput(archive);
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const target = path.join(dir, 'out', 'restored');
    const result = await restorePathStreamLocal({ input, scan, target });
    expect(result.lines).toContain('Transfer: tar stream (no temporary archive)');
    expect(result.lines.some((line) => line.startsWith('Committed: extracted into'))).toBe(true);
    expect(await listTree(target)).toEqual(await listTree(top));
    const a = await fs.stat(path.join(target, 'a.txt'));
    const hard = await fs.stat(path.join(target, 'hard.txt'));
    expect(hard.ino).toBe(a.ino);
    // GNU-format archive: whole seconds.
    expect(Math.floor((await fs.stat(target)).mtimeMs / 1000)).toBe(
      Math.floor((await fs.stat(top)).mtimeMs / 1000)
    );
    expect(await parentEntries(target)).toEqual([]);
  });

  test('drops external and rsync-unsafe symlinks, keeps internal ones', async () => {
    const archive = await tarStreamArchive([
      { name: 'app/', type: 'directory' },
      { name: 'app/a.txt', content: 'a' },
      { name: 'app/abs', type: 'symlink', linkname: '/etc/passwd' },
      { name: 'app/esc', type: 'symlink', linkname: '../../outside' },
      { name: 'app/viaroot', type: 'symlink', linkname: '../app/a.txt' },
      { name: 'app/ok', type: 'symlink', linkname: 'a.txt' },
    ]);
    const input = bufferInput(archive);
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const dir = await scratch('symlinks');
    const target = path.join(dir, 'restored');
    const result = await restorePathStreamLocal({ input, scan, target });
    expect((await fs.readdir(target)).sort()).toEqual(['a.txt', 'ok']);
    expect(await fs.readlink(path.join(target, 'ok'))).toBe('a.txt');
    expect(result.lines).toContain('Symlinks not restored: 3');
    expect(result.lines.join('\n')).toContain('abs -> /etc/passwd (points outside the backup)');
  });

  test('a pass-2 failure leaves neither the target nor a temp dir', async () => {
    const dir = await scratch('fail-fresh');
    await buildTree(dir);
    const archive = path.join(dir, 'a.tar.gz');
    await systemTarGz(dir, 'app', archive);
    const bytes = await fs.readFile(archive);
    const input = failingLaterPasses(bytes, Math.floor(bytes.length / 2));
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const target = path.join(dir, 'restored');
    await expect(restorePathStreamLocal({ input, scan, target })).rejects.toThrow(
      /chunk store verification failed/
    );
    await expect(fs.lstat(target)).rejects.toThrow();
    expect(await parentEntries(target)).toEqual([]);
  });

  test('a second pass ending cleanly without the end marker is never committed', async () => {
    const dir = await scratch('fail-boundary');
    const good = await tarStreamArchive([
      { name: 'app/', type: 'directory' },
      { name: 'app/a.txt', content: 'a' },
      { name: 'app/b.txt', content: 'b' },
    ]);
    const header = buildRawTarHeaderBlocks({
      nameBytes: Buffer.from('app/a.txt'),
      typeflag: '0',
      size: 1,
      mode: 0o644,
      uid: 0,
      gid: 0,
      mtime: 0,
      uname: '',
      gname: '',
    });
    // Same first member, cut at a member boundary, as a valid gzip stream.
    const cut = gzipSync(Buffer.concat([...header, Buffer.from('a'), Buffer.alloc(511)]));
    let passes = 0;
    const input: RestoreArtifactStreamInput = {
      kind: 'stream',
      label: 'a.tar.gz',
      open: () => Readable.from([(passes += 1) === 1 ? good : cut]),
    };
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const target = path.join(dir, 'restored');
    await expect(restorePathStreamLocal({ input, scan, target })).rejects.toThrow(
      /end-of-archive marker/
    );
    await expect(fs.lstat(target)).rejects.toThrow();
    expect(await parentEntries(target)).toEqual([]);
  });

  test('an existing directory is merged in place; a failure says it may be partial', async () => {
    const dir = await scratch('in-place');
    const top = await buildTree(dir);
    const archive = path.join(dir, 'a.tar.gz');
    await systemTarGz(dir, 'app', archive);
    const target = path.join(dir, 'existing');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'keep.txt'), 'kept\n');
    await fs.writeFile(path.join(target, 'a.txt'), 'stale content\n');
    const input = streamInput(archive);
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const result = await restorePathStreamLocal({ input, scan, target });
    expect(result.lines.some((line) => line.startsWith('In place: merged'))).toBe(true);
    expect(await fs.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('kept\n');
    expect(await fs.readFile(path.join(target, 'a.txt'), 'utf8')).toBe('alpha\n');
    const restored = (await listTree(target)).filter((line) => !line.startsWith('keep.txt'));
    expect(restored).toEqual(await listTree(top));

    const bytes = await fs.readFile(archive);
    const failing = failingLaterPasses(bytes, Math.floor(bytes.length / 2));
    const failScan = await scanPathRestoreArchive(failing.open(), { allowExternalSymlinks: true });
    await expect(
      restorePathStreamLocal({ input: failing, scan: failScan, target })
    ).rejects.toThrow(/may be partially restored/);
  });

  test('a single file goes to the exact target path through a temp file', async () => {
    const dir = await scratch('single');
    await fs.writeFile(path.join(dir, 'app.db'), 'database bytes');
    await fs.chmod(path.join(dir, 'app.db'), 0o640);
    const archive = path.join(dir, 's.tar.gz');
    await systemTarGz(dir, 'app.db', archive);
    const input = streamInput(archive);
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const target = path.join(dir, 'nested', 'restored.db');
    const result = await restorePathStreamLocal({ input, scan, target });
    expect(result.lines).toContain('Single-file backup: restored to the exact target path');
    expect(await fs.readFile(target, 'utf8')).toBe('database bytes');
    expect((await fs.stat(target)).mode & 0o777).toBe(0o640);
    expect(await parentEntries(target)).toEqual([]);

    await fs.writeFile(target, 'old');
    await restorePathStreamLocal({ input, scan, target });
    expect(await fs.readFile(target, 'utf8')).toBe('database bytes');

    const dirTarget = path.join(dir, 'a-dir');
    await fs.mkdir(dirTarget);
    await expect(restorePathStreamLocal({ input, scan, target: dirTarget })).rejects.toThrow(
      /is a directory/
    );
  });
});

type ExecCall = { command: string; options?: unknown };

function fakeSsh(prepareStdout: string, failCommit = false) {
  const calls: ExecCall[] = [];
  return {
    calls,
    ssh: {
      execCommand: async (command: string, options?: unknown) => {
        calls.push({ command, options });
        if (command.includes('mktemp')) return { code: 0, signal: null, stdout: prepareStdout, stderr: '' };
        if (failCommit && command.includes(' mv ')) {
          return { code: 1, signal: null, stdout: '', stderr: 'mv failed' };
        }
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    },
  };
}

async function readAll(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}

async function tarNames(gz: Buffer): Promise<string[]> {
  const names: string[] = [];
  for await (const member of tarMembers(Readable.from([gunzipSync(gz)]))) {
    names.push(`${member.header.typeflag}:${member.header.name}${member.header.linkname ? `->${member.header.linkname}` : ''}`);
    for await (const _ of member.data) {
      // drain
    }
  }
  return names;
}

describe('restorePathStreamRemote', () => {
  const target = {
    username: 'backup',
    host: 'dest.example',
    port: 22,
    identityKeyPath: '/tmp/key',
  };

  test('streams gzip into tar -xzf - in a sibling temp dir, then commits', async () => {
    const dir = await scratch('remote');
    await buildTree(dir);
    const archive = path.join(dir, 'a.tar.gz');
    await systemTarGz(dir, 'app', archive);
    const input = streamInput(archive);
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const { ssh, calls } = fakeSsh('LB_TMP /srv/.restored.lazybackup-restore-AbC123\n');
    const streamed: Array<{ remoteCommand: string; bytes: Buffer }> = [];
    const result = await restorePathStreamRemote({
      ssh,
      target,
      targetLabel: 'dest.example:/srv/restored',
      targetPath: '/srv/restored',
      input,
      scan,
      streamToRemote: async (options) => {
        streamed.push({
          remoteCommand: options.remoteCommand,
          bytes: await readAll(options.inputStream!),
        });
        return { stderr: '' };
      },
    });
    const commands = buildRemotePathRestoreCommands('/srv/restored');
    expect(calls.map((call) => call.command)).toEqual([
      commands.prepare('tree'),
      commands.commitTree('/srv/.restored.lazybackup-restore-AbC123'),
    ]);
    expect(calls[0]!.command).toContain(
      "mktemp -d '/srv'/'.restored.lazybackup-restore-XXXXXX'"
    );
    expect(streamed).toHaveLength(1);
    expect(streamed[0]!.remoteCommand).toContain(
      "umask 000 && tar -xzf - -C '/srv/.restored.lazybackup-restore-AbC123'"
    );
    const names = await tarNames(streamed[0]!.bytes);
    expect(names[0]).toBe('5:./');
    // System tar stores whichever name of the hard-link pair readdir yields
    // first as the file and the other as a link to it (filesystem-dependent).
    const hardPair =
      names.includes('0:a.txt') && names.includes('1:hard.txt->a.txt')
        ? 'a.txt first'
        : names.includes('0:hard.txt') && names.includes('1:a.txt->hard.txt')
          ? 'hard.txt first'
          : null;
    expect(hardPair).not.toBeNull();
    expect(names).toContain('2:sub/up.lnk->../a.txt');
    expect(names.some((name) => name.includes('app/'))).toBe(false);
    expect(result.lines).toContain('Transfer: tar stream over SSH (no temporary archive)');
    expect(calls[1]!.command).toContain("mv -- '/srv/.restored.lazybackup-restore-AbC123' \"$t\"");
  });

  test('a failed stream removes the remote temp dir and never commits', async () => {
    const dir = await scratch('remote-fail');
    await buildTree(dir);
    const archive = path.join(dir, 'a.tar.gz');
    await systemTarGz(dir, 'app', archive);
    const input = streamInput(archive);
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const { ssh, calls } = fakeSsh('LB_TMP /srv/.restored.lazybackup-restore-AbC123\n');
    await expect(
      restorePathStreamRemote({
        ssh,
        target,
        targetLabel: 'x',
        targetPath: '/srv/restored',
        input,
        scan,
        streamToRemote: async (options) => {
          options.inputStream?.destroy();
          throw new Error('SSH command failed: exited with code 2');
        },
      })
    ).rejects.toThrow(/exited with code 2/);
    expect(calls.map((call) => call.command)).toEqual([
      buildRemotePathRestoreCommands('/srv/restored').prepare('tree'),
      "rm -rf -- '/srv/.restored.lazybackup-restore-AbC123'",
    ]);
  });

  test('an existing remote directory is extracted in place (no temp dir, no commit)', async () => {
    const dir = await scratch('remote-in-place');
    await buildTree(dir);
    const archive = path.join(dir, 'a.tar.gz');
    await systemTarGz(dir, 'app', archive);
    const input = streamInput(archive);
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const { ssh, calls } = fakeSsh('LB_TARGET_DIR\n');
    const commands: string[] = [];
    const result = await restorePathStreamRemote({
      ssh,
      target,
      targetLabel: 'x',
      targetPath: '~/restored',
      input,
      scan,
      streamToRemote: async (options) => {
        commands.push(options.remoteCommand);
        await readAll(options.inputStream!);
        return { stderr: '' };
      },
    });
    expect(calls).toHaveLength(1);
    expect(commands[0]).toContain(`tar -xzf - -C "$HOME"/'restored'`);
    expect(result.lines.some((line) => line.startsWith('In place: merged'))).toBe(true);
  });

  test('a single file is committed with mv -f onto the exact target', async () => {
    const dir = await scratch('remote-single');
    await fs.writeFile(path.join(dir, 'app.db'), 'db');
    const archive = path.join(dir, 's.tar.gz');
    await systemTarGz(dir, 'app.db', archive);
    const input = streamInput(archive);
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const { ssh, calls } = fakeSsh('LB_TARGET_OTHER\nLB_TMP /data/.x.db.lazybackup-restore-Q\n');
    let names: string[] = [];
    await restorePathStreamRemote({
      ssh,
      target,
      targetLabel: 'x',
      targetPath: '/data/x.db',
      input,
      scan,
      streamToRemote: async (options) => {
        names = await tarNames(await readAll(options.inputStream!));
        return { stderr: '' };
      },
    });
    expect(names).toEqual(['0:file']);
    expect(calls[1]!.command).toContain(
      "mv -f -- '/data/.x.db.lazybackup-restore-Q/file' \"$t\""
    );
    const dirTarget = fakeSsh('LB_TARGET_DIR\n');
    await expect(
      restorePathStreamRemote({
        ssh: dirTarget.ssh,
        target,
        targetLabel: 'x',
        targetPath: '/data',
        input,
        scan,
        streamToRemote: async () => ({ stderr: '' }),
      })
    ).rejects.toThrow(/is a directory/);
  });

  test('Git remote extract reads the archive from stdin', () => {
    expect(buildGitRemoteExtractCommand('/srv/repo.git')).toContain("tar -xzf - -C '/srv/repo.git'");
    expect(buildGitRemoteExtractCommand('/srv/repo.git')).not.toContain('/tmp');
  });
});

describe('restorePathStreamS3', () => {
  function fakeSink() {
    const objects = new Map<string, Buffer>();
    const streamed: string[] = [];
    const sink: S3RestoreSink = {
      putObject: async (key, body) => {
        objects.set(key, Buffer.from(body));
      },
      uploadStream: async (key, body) => {
        streamed.push(key);
        objects.set(key, await readAll(body));
      },
      openObject: async (key) => Readable.from([objects.get(key)!]),
    };
    return { sink, objects, streamed };
  }

  test('uploads regular files under the prefix, copies hard links, skips symlinks/dirs', async () => {
    const big = Buffer.alloc(9 * 1024 * 1024, 3);
    const archive = await tarStreamArchive([
      { name: 'app/', type: 'directory' },
      { name: 'app/a.txt', content: 'alpha' },
      { name: 'app/empty/', type: 'directory' },
      { name: 'app/sub/', type: 'directory' },
      { name: 'app/sub/h.txt', type: 'link', linkname: 'app/a.txt' },
      { name: 'app/lnk', type: 'symlink', linkname: 'a.txt' },
    ]);
    // Append a big member with a real stream (tar-stream needs the size).
    const bigArchive = await (async () => {
      const p = pack();
      const parts: Buffer[] = [];
      p.on('data', (chunk: Buffer) => parts.push(chunk));
      const done = new Promise<void>((resolve) => p.on('end', () => resolve()));
      for await (const member of tarMembers(Readable.from([gunzipSync(archive)]))) {
        const data: Buffer[] = [];
        for await (const chunk of member.data) data.push(chunk);
        const type = ({ '0': 'file', '5': 'directory', '1': 'link', '2': 'symlink' } as const)[
          member.header.typeflag as '0' | '5' | '1' | '2'
        ];
        p.entry({ name: member.header.name, type, linkname: member.header.linkname || undefined }, Buffer.concat(data));
      }
      p.entry({ name: 'app/big.bin' }, big);
      p.finalize();
      await done;
      return gzipSync(Buffer.concat(parts));
    })();
    const input = bufferInput(bigArchive);
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const { sink, objects, streamed } = fakeSink();
    const result = await restorePathStreamS3({
      input,
      scan,
      bucket: 'bucket',
      targetPath: '/restore/here/',
      sink,
    });
    expect([...objects.keys()].sort()).toEqual([
      'restore/here/a.txt',
      'restore/here/big.bin',
      'restore/here/sub/h.txt',
    ]);
    expect(objects.get('restore/here/sub/h.txt')!.toString()).toBe('alpha');
    expect(objects.get('restore/here/big.bin')!.equals(big)).toBe(true);
    expect(streamed).toEqual(['restore/here/big.bin']);
    expect(result.firstKey).toBe('restore/here');
    expect(result.lines).toContain('Files: 3');
  });

  test('a single file becomes one object at the normalized target key', async () => {
    const archive = await tarStreamArchive([{ name: 'app.db', content: 'db' }]);
    const input = bufferInput(archive);
    const scan = await scanPathRestoreArchive(input.open(), { allowExternalSymlinks: true });
    const { sink, objects } = fakeSink();
    await restorePathStreamS3({ input, scan, bucket: 'b', targetPath: '/dumps/app.db', sink });
    expect([...objects.keys()]).toEqual(['dumps/app.db']);
  });
});
