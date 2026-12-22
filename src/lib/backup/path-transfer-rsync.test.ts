import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { ServerRow } from '@/lib/db/schema';
import type { SshSession } from '@/lib/ssh/session';

process.env.NEXT_RUNTIME = 'nodejs';
const { pullPathFromServer, pushPathToServer } = await import(
  `./index.ts?real=${Date.now()}`
);

const GOOD_VERSION =
  'rsync  version 3.2.8  protocol version 31\nCapabilities:\n  ACLs, xattrs, hardlinks';

function fakeServer(overrides: Partial<ServerRow> = {}): ServerRow {
  return {
    id: 'srv-1',
    name: 'box',
    host: '10.0.0.5',
    port: 22,
    username: 'backup',
    authType: 'key',
    password: null,
    privateKey: null,
    sshKeyId: null,
    systemKeyPath: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as ServerRow;
}

function fakeSsh(options: {
  rsyncAvailable?: boolean;
  versionOutput?: string;
  commands?: string[];
} = {}): SshSession {
  const commands = options.commands ?? [];
  return {
    execCommand: async (command: string) => {
      commands.push(command);
      if (command.includes('command -v rsync')) {
        return options.rsyncAvailable === false
          ? { code: 127, stdout: '', stderr: '' }
          : { code: 0, stdout: '/usr/bin/rsync\n', stderr: '' };
      }
      if (command.includes('rsync --version')) {
        return { code: 0, stdout: options.versionOutput ?? GOOD_VERSION, stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    dispose: () => {},
  } as unknown as SshSession;
}

describe('pull/push preserveMetadata rsync args', () => {
  let dir = '';
  const previousPath = process.env.PATH;
  const previousKnownHosts = process.env.LAZYBACKUP_KNOWN_HOSTS;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-path-rsync-'));
    process.env.LAZYBACKUP_KNOWN_HOSTS = path.join(dir, 'known_hosts');
    const bin = path.join(dir, 'bin');
    await fs.mkdir(bin);
    const logFile = path.join(dir, 'args.log');
    await fs.writeFile(
      path.join(bin, 'rsync'),
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' 'rsync  version 3.2.8  protocol version 31' 'Capabilities:' '  ACLs, xattrs, hardlinks'
  exit 0
fi
printf '%s\\n' "$@" >> ${JSON.stringify(logFile)}
exit 0
`,
      { mode: 0o755 }
    );
    process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`;
  });

  afterEach(async () => {
    process.env.PATH = previousPath;
    if (previousKnownHosts === undefined) delete process.env.LAZYBACKUP_KNOWN_HOSTS;
    else process.env.LAZYBACKUP_KNOWN_HOSTS = previousKnownHosts;
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function loggedArgs(): Promise<string[]> {
    const raw = await fs.readFile(path.join(dir, 'args.log'), 'utf8').catch(() => '');
    return raw.split('\n').filter(Boolean);
  }

  test('pull passes -H -A -X -S --numeric-ids to the local rsync', async () => {
    const destination = path.join(dir, 'dest');
    await fs.mkdir(destination);
    await pullPathFromServer({
      ssh: fakeSsh(),
      server: fakeServer(),
      remotePath: '/srv/data',
      localDestination: destination,
      keyPath: path.join(dir, 'id'),
      excludePatterns: [],
      preserveMetadata: true,
    });
    const args = await loggedArgs();
    for (const flag of ['-H', '-A', '-X', '-S', '--numeric-ids']) {
      expect(args).toContain(flag);
    }
    expect(args).toContain('backup@10.0.0.5:/srv/data/');
  });

  test('push passes -H -A -X -S --numeric-ids to the local rsync', async () => {
    const source = path.join(dir, 'src');
    await fs.mkdir(source);
    await pushPathToServer({
      ssh: fakeSsh(),
      server: fakeServer(),
      localSource: source,
      remoteDestination: '/srv/backups',
      keyPath: path.join(dir, 'id'),
      excludePatterns: [],
      preserveMetadata: true,
    });
    const args = await loggedArgs();
    for (const flag of ['-H', '-A', '-X', '-S', '--numeric-ids']) {
      expect(args).toContain(flag);
    }
    expect(args).toContain('backup@10.0.0.5:/srv/backups');
  });

  test('pull fails instead of falling back to scp when rsync is missing', async () => {
    const destination = path.join(dir, 'dest-missing');
    const error = await pullPathFromServer({
      ssh: fakeSsh({ rsyncAvailable: false }),
      server: fakeServer({ name: 'source-box' }),
      remotePath: '/srv/data',
      localDestination: destination,
      keyPath: path.join(dir, 'id'),
      excludePatterns: [],
      preserveMetadata: true,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(
      /preserveMetadata requires rsync on source server source-box.*SCP fallback cannot preserve/
    );
  });

  test('push fails with an actionable error when remote rsync lacks ACLs/xattrs', async () => {
    const source = path.join(dir, 'src');
    await fs.mkdir(source);
    const error = await pushPathToServer({
      ssh: fakeSsh({
        versionOutput:
          'rsync  version 3.0.9  protocol version 30\nCapabilities:\n  no ACLs, xattrs',
      }),
      server: fakeServer({ name: 'dest-box' }),
      localSource: source,
      remoteDestination: '/srv/backups',
      keyPath: path.join(dir, 'id'),
      excludePatterns: [],
      preserveMetadata: true,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/destination server dest-box does not support ACLs/);
    expect((error as Error).message).toMatch(/preserveMetadata/);
  });
});
