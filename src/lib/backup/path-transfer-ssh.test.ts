/**
 * Path copies to and from a server with real rsync/tar. `ssh` is a stand-in on
 * PATH that runs the remote command with a local shell, so quoting, tar and
 * rsync behave as on a server without needing one.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { ServerRow } from '@/lib/db/schema';
import { parseRsyncOutput } from '@/lib/utils/rsync-parser';
import { pullFileFromRemote, pushFileToRemote } from '@/lib/ssh';
import { runEphemeralDirectRsync } from '@/lib/ssh/ephemeral';
import { pushFileOverSsh } from '@/lib/ssh/push-file';
import { runRsync } from '@/lib/ssh/rsync';
import type { SshExecOptions, SshSession } from '@/lib/ssh/session';
import { parseBackupSkippedSymlinks, combineBackupLog } from './log-format';
import { pullTreeWithScp } from './scp-fallback';
import { literalTarExcludes } from './ssh-tar-transfer';
import { runRsyncSelected } from './tree-files';

process.env.NEXT_RUNTIME = 'nodejs';
const { localPathCopy, pullPathFromServer, pushPathToServer } = await import(
  `./index.ts?ssh=${Date.now()}`
);

const hasRsync = spawnSync('rsync', ['--version']).status === 0;
const withRsync = test.skipIf(!hasRsync);

const server = {
  id: 'srv-1',
  name: 'box',
  host: '10.0.0.5',
  port: 22,
  username: 'backup',
  authType: 'key',
} as ServerRow;

function session(options: { rsync?: boolean; tar?: boolean; commands?: string[] } = {}) {
  return {
    execCommand: async (command: string, execOptions?: SshExecOptions) => {
      options.commands?.push(command);
      if (command.includes('rsync') && options.rsync === false) {
        return { code: 1, signal: null, stdout: '', stderr: '' };
      }
      if (command.includes('command -v tar') && options.tar === false) {
        return { code: 1, signal: null, stdout: '', stderr: '' };
      }
      // The app probes a fixed PATH; this machine may keep rsync elsewhere (NixOS).
      const local = command.endsWith('command -v rsync') ? 'command -v rsync' : command;
      const run = spawnSync('sh', ['-c', local], { encoding: 'utf8', input: '' });
      void execOptions;
      return { code: run.status, signal: null, stdout: run.stdout, stderr: run.stderr };
    },
    dispose: () => {},
  } as unknown as SshSession;
}

let dir = '';
const previousPath = process.env.PATH;
const previousKnownHosts = process.env.LAZYBACKUP_KNOWN_HOSTS;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-path-ssh-')));
  process.env.LAZYBACKUP_KNOWN_HOSTS = path.join(dir, 'known_hosts');
  await fs.mkdir(path.join(dir, 'bin'));
  await fs.writeFile(
    path.join(dir, 'bin', 'ssh'),
    `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-i|-p|-F|-l|-S) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
exec sh -c "$*"
`,
    { mode: 0o755 }
  );
  process.env.PATH = `${path.join(dir, 'bin')}${path.delimiter}${previousPath ?? ''}`;
});

afterEach(async () => {
  process.env.PATH = previousPath;
  if (previousKnownHosts === undefined) delete process.env.LAZYBACKUP_KNOWN_HOSTS;
  else process.env.LAZYBACKUP_KNOWN_HOSTS = previousKnownHosts;
  await fs.rm(dir, { recursive: true, force: true });
});

async function write(file: string, body = file): Promise<string> {
  const full = path.join(dir, file);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, body);
  return full;
}

const read = (file: string) => fs.readFile(path.join(dir, file), 'utf8');
const exists = (file: string) =>
  fs.lstat(path.join(dir, file)).then(
    () => true,
    () => false
  );

async function fakeRsync(body: string): Promise<void> {
  await fs.writeFile(path.join(dir, 'bin', 'rsync'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

const common = () => ({ server, keyPath: path.join(dir, 'id'), excludePatterns: [] as string[] });

/** Folder name → sibling the remote shell would pick if the name were a pattern. */
const AWKWARD: Array<[string, string]> = [
  ['site[1]', 'site1'],
  ['a*b', 'aXb'],
  ['q?', 'qq'],
  ['back\\slash', 'backslash'],
  ["it's $HOME", 'its'],
  ['sp ace;touch pwned', 'sp'],
];

describe('remote paths with shell characters', () => {
  for (const [name, decoy] of AWKWARD) {
    withRsync(`${JSON.stringify(name)} is pulled and pushed as itself`, async () => {
      await write(`src/${name}/f`, 'right');
      await write(`src/${decoy}/f`, 'wrong');
      await fs.mkdir(path.join(dir, 'out'));
      await pullPathFromServer({
        ...common(),
        ssh: session(),
        remotePath: path.join(dir, 'src', name),
        localDestination: path.join(dir, 'out'),
      });
      expect(await read('out/f')).toBe('right');

      await fs.mkdir(path.join(dir, 'dst', decoy), { recursive: true });
      await pushPathToServer({
        ...common(),
        ssh: session(),
        localSource: path.join(dir, 'out'),
        remoteDestination: path.join(dir, 'dst', name),
      });
      expect(await read(`dst/${name}/f`)).toBe('right');
      expect(await exists(`dst/${decoy}/f`)).toBe(false);

      const file = {
        username: 'u',
        host: 'h',
        port: 22,
        identityKeyPath: 'k',
        scpAvailable: false,
      };
      for (const rsyncAvailable of [true, false]) {
        await pushFileToRemote({
          ...file,
          rsyncAvailable,
          localPath: path.join(dir, 'out/f'),
          remotePath: path.join(dir, 'dst', name, `file-${rsyncAvailable}`),
        });
        expect(await read(`dst/${name}/file-${rsyncAvailable}`)).toBe('right');
      }
      await pullFileFromRemote({
        ...file,
        rsyncAvailable: true,
        remotePath: path.join(dir, 'src', name, 'f'),
        localPath: path.join(dir, 'one'),
      });
      expect(await read('one')).toBe('right');
      expect(await exists('pwned')).toBe(false);
    });
  }

  test('server to server uses the quoting of the source server’s rsync', async () => {
    for (const [probe, operand] of [
      ['lb-args: lbprobe rsync --server -n . /lb\\ probe', 'u@h:/srv/a\\[1\\]'],
      ['lb-args: lbprobe rsync --server -n . /lb probe', "u@h:'/srv/a[1]'"],
    ]) {
      const commands: string[] = [];
      await runEphemeralDirectRsync({
        sourceSsh: {
          execCommand: async (command: string) => {
            commands.push(command);
            return {
              code: 0,
              signal: null,
              stdout: command.includes('lbprobe') ? probe! : 'ok',
              stderr: '',
            };
          },
        } as unknown as SshSession,
        sourcePath: '/data',
        destUsername: 'u',
        destHost: 'h',
        destPort: 22,
        destPath: '/srv/a[1]',
        ephemeralPrivateKeyPath: '/k',
        remoteCredentials: { keyPath: '/k', knownHostsPath: '/kh' },
      });
      const echoed = spawnSync('sh', ['-c', `printf %s ${commands.at(-1)!.split(' ').at(-1)}`], {
        encoding: 'utf8',
      });
      expect(echoed.stdout).toBe(operand!);
    }
  });
});

describe('server without rsync', () => {
  async function sampleTree(): Promise<string> {
    await write('src/keep/a.txt', 'aaa');
    await write('src/skip/b.txt', 'bbb');
    await write('src/deep/skip.log', 'log');
    await write('src/new\nline [x]', 'nl');
    await fs.mkdir(path.join(dir, 'src/empty'));
    await fs.symlink('keep/a.txt', path.join(dir, 'src/good'));
    await fs.symlink('/etc/hostname', path.join(dir, 'src/bad'));
    await fs.chmod(path.join(dir, 'src/keep/a.txt'), 0o640);
    await fs.utimes(path.join(dir, 'src/keep/a.txt'), 1_600_000_000, 1_600_000_000);
    return path.join(dir, 'src');
  }

  async function expectCopied(base: string, stdout: string): Promise<void> {
    expect((await fs.readdir(path.join(dir, base))).sort()).toEqual(
      ['deep', 'empty', 'good', 'keep', 'new\nline [x]'].sort()
    );
    expect(await read(`${base}/keep/a.txt`)).toBe('aaa');
    expect(await fs.readlink(path.join(dir, base, 'good'))).toBe('keep/a.txt');
    const stat = await fs.stat(path.join(dir, base, 'keep/a.txt'));
    expect(stat.mode & 0o777).toBe(0o640);
    expect(stat.mtimeMs).toBe(1_600_000_000_000);
    expect(await fs.readdir(path.join(dir, base, 'deep'))).toEqual([]);
    // root + keep + deep + empty, 2 files, 2 links; sizes include link targets.
    expect(stdout).toContain('Number of files: 8 (reg: 2, dir: 4, link: 2)');
    expect(parseRsyncOutput(stdout)).toEqual({
      fileCount: 8,
      totalSize: 5 + 'keep/a.txt'.length + '/etc/hostname'.length,
      transferredSize: 5,
    });
    expect(parseBackupSkippedSymlinks(combineBackupLog('', stdout, 'ssh')).count).toBe(1);
    expect(stdout).toContain('nothing was deleted');
  }

  const excludePatterns = ['/skip', '*.log'];

  test('push copies the folder contents with excludes and links, no extra level', async () => {
    const source = await sampleTree();
    const result = await pushPathToServer({
      ...common(),
      excludePatterns,
      ssh: session({ rsync: false }),
      localSource: source,
      remoteDestination: path.join(dir, 'dst'),
      deleteExtraneous: true,
    });
    expect(result.method).toBe('ssh');
    await expectCopied('dst', result.stdout);
  });

  test('pull copies the same tree', async () => {
    const source = await sampleTree();
    await fs.mkdir(path.join(dir, 'dst'));
    const result = await pullPathFromServer({
      ...common(),
      excludePatterns,
      ssh: session({ rsync: false }),
      remotePath: source,
      localDestination: path.join(dir, 'dst'),
      deleteExtraneous: true,
    });
    expect(result.method).toBe('ssh');
    await expectCopied('dst', result.stdout);
  });

  test('neither direction writes through a symlink at the destination', async () => {
    await write('src/d/f', 'new');
    for (const base of ['pushed', 'pulled']) {
      await write(`${base}-outside/f`, 'untouched');
      await fs.mkdir(path.join(dir, base));
      await fs.symlink(path.join(dir, `${base}-outside`), path.join(dir, base, 'd'));
    }
    const commands: string[] = [];
    const ssh = session({ rsync: false, commands });
    await pushPathToServer({
      ...common(),
      ssh,
      localSource: path.join(dir, 'src'),
      remoteDestination: path.join(dir, 'pushed'),
    });
    await pullPathFromServer({
      ...common(),
      ssh,
      remotePath: path.join(dir, 'src'),
      localDestination: path.join(dir, 'pulled'),
    });
    // GNU tar replaces such a link itself; BusyBox tar extracts through it.
    expect(commands.some((command) => command.includes("rm -f -- './d'"))).toBe(true);
    for (const base of ['pushed', 'pulled']) {
      expect(await read(`${base}/d/f`)).toBe('new');
      expect(await read(`${base}-outside/f`)).toBe('untouched');
    }
  });

  test('pull keeps hard-linked files, also when the first name is excluded', async () => {
    await write('src/a-skip', 'shared');
    await fs.link(path.join(dir, 'src/a-skip'), path.join(dir, 'src/b'));
    await fs.link(path.join(dir, 'src/a-skip'), path.join(dir, 'src/c'));
    await fs.mkdir(path.join(dir, 'dst'));
    const result = await pullPathFromServer({
      ...common(),
      // Not literal, so tar still sends the first name.
      excludePatterns: ['a-sk?p'],
      ssh: session({ rsync: false }),
      remotePath: path.join(dir, 'src'),
      localDestination: path.join(dir, 'dst'),
    });
    expect(await fs.readdir(path.join(dir, 'dst'))).toEqual(['b', 'c']);
    expect(await read('dst/b')).toBe('shared');
    expect(await read('dst/c')).toBe('shared');
    expect(parseRsyncOutput(result.stdout).fileCount).toBe(3);
  });

  test('a restore of a tree without modes keeps those already on the server', async () => {
    const source = path.join(dir, 'staged');
    const dest = path.join(dir, 'app data');
    await fs.mkdir(path.join(source, 'sub'), { recursive: true });
    await fs.mkdir(path.join(dest, 'sub'), { recursive: true });
    for (const name of ['run.sh', 'sub/secret', 'new']) {
      await fs.writeFile(path.join(source, name), `restored ${name}`, { mode: 0o644 });
    }
    await fs.writeFile(path.join(dest, 'run.sh'), 'old');
    await fs.chmod(path.join(dest, 'run.sh'), 0o755);
    await fs.writeFile(path.join(dest, 'sub', 'secret'), 'old');
    await fs.chmod(path.join(dest, 'sub', 'secret'), 0o600);
    await fs.chmod(path.join(dest, 'sub'), 0o700);
    const push = {
      ssh: session({ rsync: false }),
      server,
      remoteDestination: dest,
      keyPath: '/dev/null',
      excludePatterns: [],
      restore: true,
      keepExistingModes: true,
    };
    await pushPathToServer({ ...push, localSource: source });
    const mode = async (name: string) => (await fs.stat(path.join(dest, name))).mode & 0o777;
    expect(await mode('run.sh')).toBe(0o755);
    expect(await mode('sub/secret')).toBe(0o600);
    expect(await mode('sub')).toBe(0o700);
    expect(await mode('new')).toBe(0o644);
    expect(await fs.readFile(path.join(dest, 'sub', 'secret'), 'utf8')).toBe('restored sub/secret');

    await pushFileOverSsh({
      target: { username: 'backup', host: 'box', port: 22, identityKeyPath: '/dev/null' },
      localPath: path.join(source, 'new'),
      remotePath: path.join(dest, 'run.sh'),
      keepExistingMode: true,
    });
    expect(await mode('run.sh')).toBe(0o755);
    expect(await fs.readFile(path.join(dest, 'run.sh'), 'utf8')).toBe('restored new');
  });

  test('without tar too, push fails with what to install', async () => {
    await write('src/f');
    await expect(
      pushPathToServer({
        ...common(),
        ssh: session({ rsync: false, tar: false }),
        localSource: path.join(dir, 'src'),
        remoteDestination: path.join(dir, 'dst'),
      })
    ).rejects.toThrow('neither rsync nor tar. Install rsync');
  });

  test('an empty source folder on the server fails', async () => {
    await fs.mkdir(path.join(dir, 'src'));
    await fs.mkdir(path.join(dir, 'dst'));
    await expect(
      pullPathFromServer({
        ...common(),
        ssh: session({ rsync: false }),
        remotePath: path.join(dir, 'src'),
        localDestination: path.join(dir, 'dst'),
      })
    ).rejects.toThrow('No files found');
  });

  test('a file push that arrives short keeps the previous file', async () => {
    const local = await write('new', 'new content');
    await write('dst/file', 'old');
    // `wc` stands for a disk that lost bytes. The remote PATH is fixed, so shadow it in the shell.
    await fs.writeFile(
      path.join(dir, 'bin', 'ssh'),
      `#!/bin/sh\nfor last; do :; done\nexec sh -c "wc() { cat >/dev/null; echo 3; }; $last"\n`,
      { mode: 0o755 }
    );
    await expect(
      pushFileToRemote({
        username: 'u',
        host: 'h',
        port: 22,
        identityKeyPath: 'k',
        rsyncAvailable: false,
        scpAvailable: true,
        localPath: local,
        remotePath: path.join(dir, 'dst/file'),
      })
    ).rejects.toThrow('wrote 3 of 11 bytes');
    expect(await fs.readdir(path.join(dir, 'dst'))).toEqual(['file']);
    expect(await read('dst/file')).toBe('old');
  });

  test('scp fallback rejects a short file and accepts one that grew', async () => {
    await write('src/f', '12345');
    const run = (body: string, sourceNow = '12345') =>
      pullTreeWithScp({
        ssh: session({ rsync: false }),
        server,
        remotePath: path.join(dir, 'src'),
        localDestination: path.join(dir, 'dst'),
        keyPath: 'k',
        excludePatterns: [],
        deps: {
          runScp: async (argv) => {
            await fs.writeFile(argv.at(-1)!, body);
            await write('src/f', sourceNow);
            return { stdout: '', stderr: '' };
          },
        },
      });
    await expect(run('123')).rejects.toThrow('Incomplete copy of f: 3 of 5 bytes');
    expect((await run('12345')).stdout).toContain('Total file size: 5');
    expect((await run('1234567', '12345678')).stdout).toContain('1 file(s) changed');
  });

  test('only excludes tar reads like rsync are sent to the server', () => {
    expect(literalTarExcludes(['/a/b', 'node_modules', '*.log', 'dir/', 'x/y', '/w*'])).toEqual([
      './a/b',
      'node_modules',
      '*.log',
    ]);
    // `./x` matches nothing in rsync, and a keep rule can override what follows it.
    expect(literalTarExcludes(['./cache', '- tmp'])).toEqual(['tmp']);
    expect(literalTarExcludes(['+ keep.log', '*.log'])).toEqual([]);
  });
});

describe('rsync output and exit codes', () => {
  const STATS = 'Number of files: 1,000 (reg: 900, dir: 100)\nTotal file size: 5 bytes';

  test('40 MiB of output keeps the statistics and every skipped link', async () => {
    await fakeRsync(
      `echo 'ignoring unsafe symlink "first" -> "/x"'
awk 'BEGIN { for (i = 0; i < 400000; i++) printf "%0100d\\n", i }'
printf '%s\\n' '${STATS.replace('\n', "' '")}'`
    );
    const result = await runRsync(['a', 'b']);
    expect(parseRsyncOutput(result.stdout)).toMatchObject({ fileCount: 1000, totalSize: 5 });
    expect(result.stdout.length).toBeLessThan(2 * 1024 * 1024);
    expect(parseBackupSkippedSymlinks(combineBackupLog('', result.stdout, 'rsync')).count).toBe(1);
  });

  const vanished = (count: number, code: number) =>
    fakeRsync(
      `i=0; while [ $i -lt ${count} ]; do echo "file has vanished: \\"/s/f$i\\"" >&2; i=$((i+1)); done
printf '%s\\n' '${STATS.replace('\n', "' '")}'
exit ${code}`
    );

  test('exit 24 warns for a backup and fails for a restore', async () => {
    await vanished(30, 24);
    const { stdout } = await runRsync(['a', 'b'], { allowVanished: true });
    expect(stdout).toContain('WARNING: 30 file(s) vanished');
    expect(stdout).toContain('- … and 10 more');
    await expect(runRsync(['a', 'b'])).rejects.toThrow('exit 24');
  });

  test('exit 24 fails when most of the source vanished; 23 always fails', async () => {
    await vanished(600, 24);
    await expect(runRsync(['a', 'b'], { allowVanished: true })).rejects.toThrow('unmounted');
    await vanished(1, 23);
    await expect(runRsync(['a', 'b'], { allowVanished: true })).rejects.toThrow('exit 23');
  });
});

describe('restores compare contents', () => {
  withRsync('a damaged file with the same size and date is written again', async () => {
    const when = 1_700_000_000;
    await write('backup/f', 'good');
    for (const target of ['local', 'remote', 'selected']) await write(`${target}/f`, 'BAAD');
    for (const file of ['backup/f', 'local/f', 'remote/f', 'selected/f']) {
      await fs.utimes(path.join(dir, file), when, when);
    }
    const source = path.join(dir, 'backup');
    await localPathCopy(
      source,
      path.join(dir, 'local'),
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      { restore: true }
    );
    await pushPathToServer({
      ...common(),
      ssh: session(),
      localSource: source,
      remoteDestination: path.join(dir, 'remote'),
      restore: true,
    });
    await runRsyncSelected({
      sourcePath: source,
      destinationPath: path.join(dir, 'selected'),
      paths: ['f'],
    });
    for (const target of ['local', 'remote', 'selected']) {
      expect(await read(`${target}/f`)).toBe('good');
    }
  });
});

describe('single-file source', () => {
  for (const rsync of hasRsync ? [true, false] : [false]) {
    test(`push puts the file in the destination folder (rsync: ${rsync})`, async () => {
      await write('real', 'data');
      await fs.symlink('real', path.join(dir, 'conf[1]'));
      await pushPathToServer({
        ...common(),
        ssh: session({ rsync }),
        localSource: path.join(dir, 'conf[1]'),
        remoteDestination: path.join(dir, 'dst'),
        sourceIsFile: true,
      });
      expect((await fs.lstat(path.join(dir, 'dst/conf[1]'))).isFile()).toBe(true);
      expect(await read('dst/conf[1]')).toBe('data');
    });
  }

  withRsync('pull puts the file in the destination folder', async () => {
    await write('conf[1]', 'data');
    await fs.mkdir(path.join(dir, 'dst'));
    const result = await pullPathFromServer({
      ...common(),
      ssh: session(),
      remotePath: path.join(dir, 'conf[1]'),
      localDestination: path.join(dir, 'dst'),
      sourceIsFile: true,
    });
    expect(await read('dst/conf[1]')).toBe('data');
    expect(parseRsyncOutput(result.stdout)).toMatchObject({ fileCount: 1, totalSize: 4 });
  });
});
