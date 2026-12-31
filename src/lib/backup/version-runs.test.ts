import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { eq } from 'drizzle-orm';
import * as sshModule from '@/lib/ssh';
import { useMigratedTestDb } from '@/lib/db/test-db';
import { backupConfigs, backupHistory, servers } from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';
// Whole runs against a real SQLite file and rsync: slow on a busy disk.
setDefaultTimeout(30_000);

const testDb = await useMigratedTestDb(mock);
const { db } = testDb;

/** Sessions that run their commands in a local shell and can be closed or dropped. */
type FakeSession = { closed: boolean; id: number };
const sessions: FakeSession[] = [];
let connectError: string | null = null;
const restrictedHosts = new Set<string>();
const realSsh = { ...sshModule };
mock.module('@/lib/ssh', () => ({
  ...realSsh,
  connectToServer: async (server?: { host?: string }) => {
    if (connectError) throw new Error(connectError);
    if (server?.host && restrictedHosts.has(server.host)) {
      const session = {
        id: sessions.length,
        closed: false,
        async execCommand(command: string) {
          return { code: 127, signal: null, stdout: '', stderr: `Command not found: ${command}` };
        },
        dispose() {
          session.closed = true;
        },
      };
      sessions.push(session);
      return session;
    }
    const session = {
      id: sessions.length,
      closed: false,
      execCommand(command: string) {
        if (session.closed) return Promise.reject(new Error('Not connected to server'));
        return new Promise((resolve, reject) => {
          const child = spawn('sh', ['-c', command]);
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => (stdout += chunk));
          child.stderr.on('data', (chunk) => (stderr += chunk));
          child.on('error', reject);
          child.on('close', (code) => resolve({ code, signal: null, stdout, stderr }));
        });
      },
      dispose() {
        session.closed = true;
      },
    };
    sessions.push(session);
    return session;
  },
}));

const { executeBackup, restorePathBackup, transferServerToServer } = await import(
  `./index.ts?real=${Date.now()}`
);
const { createBackupHistoryEntry } = await import('./history');
const { prepareBackupDestination, runFailedVersionCleanup } = await import('./destination-prep');
const { runEphemeralDirectRsync } = await import('@/lib/ssh/ephemeral');

const previousEnv = {
  storage: process.env.BACKUP_STORAGE_PATH,
  knownHosts: process.env.LAZYBACKUP_KNOWN_HOSTS,
};
let root: string;
let source: string;
let dest: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-version-runs-'));
  process.env.BACKUP_STORAGE_PATH = path.join(root, 'storage');
  process.env.LAZYBACKUP_KNOWN_HOSTS = path.join(root, 'known_hosts');
  source = path.join(root, 'src');
  dest = path.join(root, 'storage', 'dest');
  await fs.mkdir(source);
  sessions.length = 0;
  connectError = null;
  restrictedHosts.clear();
  await db.delete(backupHistory);
  await db.delete(backupConfigs);
  await db.delete(servers);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

afterAll(async () => {
  mock.module('@/lib/ssh', () => realSsh);
  if (previousEnv.storage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousEnv.storage;
  if (previousEnv.knownHosts === undefined) delete process.env.LAZYBACKUP_KNOWN_HOSTS;
  else process.env.LAZYBACKUP_KNOWN_HOSTS = previousEnv.knownHosts;
  await testDb.close();
});

async function saveConfig(values: Partial<typeof backupConfigs.$inferInsert> = {}) {
  await db
    .insert(backupConfigs)
    .values({
      id: 'cfg',
      name: 'Site',
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: source,
      destinationKind: 'local',
      destinationPath: dest,
      schedule: '0 2 * * *',
      ...values,
    })
    .onConflictDoUpdate({ target: backupConfigs.id, set: values });
}

/** Run the saved backup like the app does; returns its finished history row. */
async function run() {
  const config = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, 'cfg'),
    with: {
      server: true,
      destinationServer: true,
      sourceS3Profile: true,
      destinationS3Profile: true,
      destinationPeer: true,
    },
  });
  const entry = await createBackupHistoryEntry('cfg');
  await executeBackup(config, entry!.id).catch(() => {});
  return (await db.query.backupHistory.findFirst({ where: eq(backupHistory.id, entry!.id) }))!;
}

async function exists(target: string): Promise<boolean> {
  return fs.lstat(target).then(
    () => true,
    () => false
  );
}

describe('mirror deletes after versioning or dedup was switched off', () => {
  test('keep older versions, the dedup store and archives; drop files gone at the source', async () => {
    await fs.writeFile(path.join(source, 'a.txt'), 'one');
    await saveConfig({ enableVersioning: true, versionsToKeep: 5 });
    const versioned = await run();
    expect(versioned.status).toBe('success');
    expect(versioned.versionPath).toBe(versioned.artifactPath);

    await saveConfig({ enableVersioning: false, enableDedup: true });
    const deduplicated = await run();
    expect(deduplicated.status).toBe('success');

    // An earlier encrypted run left a packed archive only history knows about.
    const archive = path.join(dest, 'site[1].tar.gz.age');
    await fs.writeFile(archive, 'packed');
    await db.insert(backupHistory).values({
      id: 'packed',
      configId: 'cfg',
      startTime: new Date(0),
      status: 'success',
      artifactPath: archive,
      configSnapshot: versioned.configSnapshot,
    });
    await fs.writeFile(path.join(dest, 'stale.txt'), 'gone at the source');

    await saveConfig({ enableDedup: false, deleteExtraneous: true });
    await fs.writeFile(path.join(source, 'a.txt'), 'two');
    const mirrored = await run();
    expect(mirrored.status).toBe('success');

    expect(await fs.readFile(path.join(versioned.artifactPath!, 'a.txt'), 'utf8')).toBe('one');
    expect(await exists(deduplicated.artifactPath!)).toBe(true);
    expect((await fs.readdir(path.join(dest, '.lazybackup-chunks', 'packs'))).length).toBe(1);
    expect(await exists(archive)).toBe(true);
    expect(await exists(path.join(dest, 'stale.txt'))).toBe(false);
    expect(mirrored.logOutput).toContain('Mirror deletes: kept 4 older backup item(s)');

    // What an interrupted deletion and an interrupted upload leave behind.
    await fs.mkdir(path.join(dest, '.deleting-2025-01-01_00-00-00.0a1b'));
    await fs.writeFile(path.join(dest, '.site.tar.gz.age.0123456789abcdef.partial'), 'cut');

    // Those older items are not part of the mirrored run.
    const target = path.join(root, 'restored');
    await restorePathBackup(mirrored.id, { confirm: true, targetPath: target, allowRetarget: true });
    expect(await fs.readdir(target)).toEqual(['a.txt']);
    const older = path.join(root, 'restored-old');
    await restorePathBackup(versioned.id, { confirm: true, targetPath: older, allowRetarget: true });
    expect(await fs.readFile(path.join(older, 'a.txt'), 'utf8')).toBe('one');
  });

  test('a mirror of a backup folder still drops versions that expired at the source', async () => {
    const expired = '2026-01-01_00-00-00';
    const live = '2026-01-02_00-00-00';
    for (const name of [expired, live]) {
      await fs.mkdir(path.join(source, name));
      await fs.writeFile(path.join(source, name, 'f'), name);
    }
    await saveConfig({ deleteExtraneous: true });
    expect((await run()).status).toBe('success');
    await fs.rm(path.join(source, expired), { recursive: true });
    const second = await run();
    expect(second.status).toBe('success');
    expect(await fs.readdir(dest)).toEqual([live]);
    expect(second.logOutput).not.toContain('kept');
  });

  const rules = ['P /[0-9][0-9]/', "P /it's here.tar.gz"];

  test('direct server to server rsync gets the same rules, quoted for the remote shell', async () => {
    const commands: string[] = [];
    await runEphemeralDirectRsync({
      sourceSsh: {
        putFile: async () => undefined,
        execCommand: async (command: string) => {
          commands.push(command);
          return { code: 0, stdout: '', stderr: '' };
        },
      } as never,
      sourcePath: '/srv/data',
      destUsername: 'backup',
      destHost: '10.0.0.2',
      destPort: 22,
      destPath: '/srv/backups',
      ephemeralPrivateKeyPath: path.join(root, 'id'),
      deleteExtraneous: true,
      protectFilters: rules,
    });
    const command = commands.find((entry) => entry.includes('rsync -avz'))!;
    expect(command).toContain(
      `--delete '--filter=P /[0-9][0-9]/' '--filter=P /it'\\''s here.tar.gz' `
    );
  });

  test('both server to server modes receive the rules', async () => {
    const seen: Record<string, unknown> = {};
    const ssh = { execCommand: async () => ({ code: 0, stdout: '', stderr: '' }), dispose() {} };
    const server = { host: '10.0.0.1', port: 22, username: 'u' };
    for (const mode of ['direct', 'relay']) {
      await transferServerToServer(
        {
          sourceServer: { id: 'a', name: 'a', ...server },
          destServer: { id: 'b', name: 'b', ...server },
          sourcePath: '/srv/data',
          destPath: '/srv/backups',
          excludePatterns: [],
          deleteExtraneous: true,
          protectFilters: rules,
        } as never,
        {
          connectToServer: async () => ssh,
          generateKeyPair: async () => ({
            marker: 'm',
            privateKeyPath: '/k',
            publicKey: 'p',
            cleanup: async () => {},
          }),
          installKey: async () => {},
          removeKey: async () => {},
          probeReachable: async () => ({ ok: mode === 'direct', detail: '' }),
          uploadCredentials: async () => ({ keyPath: '/k', knownHostsPath: '/h' }),
          cleanupCredentials: async () => {},
          handshake: async () => ({ ok: true, detail: '' }),
          ensureDir: async () => {},
          resolveKey: async () => 'KEY',
          writeIdentity: async () => ({ path: '/i', cleanup: async () => {} }),
          pullPath: async () => ({ stdout: '', stderr: '' }),
          directRsync: async (options: { protectFilters?: string[] }) => {
            seen.direct = options.protectFilters;
            return { stdout: '', stderr: '' };
          },
          pushPath: async (options: { protectFilters?: string[] }) => {
            seen.relay = options.protectFilters;
            return { stdout: '', stderr: '', method: 'rsync' };
          },
        } as never
      );
    }
    expect(seen).toEqual({ direct: rules, relay: rules });
  });
});

describe('restricted SSH servers (no full shell)', () => {
  async function addRestrictedServer(id: string, host: string) {
    await db.insert(servers).values({
      id,
      name: id,
      host,
      port: 23,
      username: 'u',
      authType: 'key',
    });
    restrictedHosts.add(host);
  }

  test('stops a run before writing when the destination has no shell', async () => {
    await fs.writeFile(path.join(source, 'a.txt'), 'hello');
    await addRestrictedServer('storagebox', 'restricted-dest.test');
    await saveConfig({
      destinationKind: 'server',
      destinationServerId: 'storagebox',
      destinationPath: '/home/backups/site',
      enableVersioning: true,
    });
    const failed = await run();
    expect(failed.status).toBe('failed');
    expect(failed.errorMessage).toContain('gives SSH access without a full shell');
    expect(failed.errorMessage).toContain('Mount it on a machine');
    expect(sessions.every((session) => session.closed)).toBe(true);
  });

  test('stops a run before reading when the source has no shell', async () => {
    await addRestrictedServer('rsyncnet', 'restricted-src.test');
    await saveConfig({
      sourceKind: 'server',
      serverId: 'rsyncnet',
      sourcePath: '/home/data',
    });
    const failed = await run();
    expect(failed.status).toBe('failed');
    expect(failed.errorMessage).toContain('gives SSH access without a full shell');
    expect(sessions.every((session) => session.closed)).toBe(true);
  });
});

describe('cleanup of a failed versioned run on a server', () => {
  async function prepare() {
    await saveConfig({ enableVersioning: true });
    const entry = await createBackupHistoryEntry('cfg');
    const server = { id: 'nas', name: 'NAS', host: 'nas', port: 22, username: 'u' } as never;
    const prepared = await prepareBackupDestination(
      {
        id: 'cfg',
        destinationKind: 'server',
        destinationPath: dest,
        enableVersioning: true,
        destinationServer: server,
      },
      '2026-01-05_02-00-00',
      { historyId: entry!.id }
    );
    const versionPath = async () =>
      (await db.query.backupHistory.findFirst({ where: eq(backupHistory.id, entry!.id) }))!
        .versionPath;
    return { prepared, versionPath };
  }

  test('works after the run closed its own session', async () => {
    const { prepared, versionPath } = await prepare();
    const folder = path.join(dest, '2026-01-05_02-00-00');
    expect(prepared.remoteDestination).toBe(folder);
    expect(await versionPath()).toBe(folder);
    await fs.writeFile(path.join(folder, 'partial'), 'x');

    // Direct server-to-server transfers dispose it before the error surfaces.
    prepared.destSsh!.dispose();
    expect(await runFailedVersionCleanup(prepared.failedVersionCleanup)).toBe('');
    expect(await fs.readdir(dest)).toEqual([]);
    expect(await versionPath()).toBeNull();
    expect(sessions).toHaveLength(2);
    expect(sessions.every((session) => session.closed)).toBe(true);
  });

  test('says so in the run log when the folder stays, and keeps it marked', async () => {
    const { prepared, versionPath } = await prepare();
    connectError = 'connect ETIMEDOUT nas:22';
    const log = await runFailedVersionCleanup(prepared.failedVersionCleanup);
    expect(log).toContain(
      'WARNING: the incomplete version folder of this run could not be removed: connect ETIMEDOUT nas:22'
    );
    expect(await versionPath()).toBe(path.join(dest, '2026-01-05_02-00-00'));
  });

  test('a failed run writes that warning to its history log', async () => {
    await db.insert(servers).values({
      id: 'nas',
      name: 'NAS',
      host: '127.0.0.1',
      port: 1,
      username: 'u',
      authType: 'key',
      privateKey: 'not a usable key',
    });
    await saveConfig({
      enableVersioning: true,
      destinationKind: 'server',
      destinationServerId: 'nas',
    });
    // The first session prepares the folder; nothing can connect afterwards.
    const drop = setInterval(() => {
      if (sessions.length > 0) connectError = 'connect ETIMEDOUT nas:22';
    }, 0);
    const row = await run().finally(() => clearInterval(drop));
    expect(row.status).toBe('failed');
    expect(row.logOutput).toContain('the incomplete version folder of this run could not be removed');
    expect(row.versionPath).toBe(path.join(dest, (await fs.readdir(dest))[0]!));
  });
});
