import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  LocalDestinationInvalidError,
  allowArbitraryLocalPaths,
  assertLocalDestinationPath,
  assertRestorableLocalTarget,
  assertRestorableRemoteTarget,
  assertSafePathString,
  assertSavableLocalDestination,
  confineRelativePath,
  expandLocalPath,
  getAllowedLocalStorageRoots,
  isPathInside,
  localSourceChangeRequiresRemoteExec,
  localSourceRequiresRemoteExec,
  normalizeRestoreTargetPath,
} from './local-paths';

describe('assertSafePathString', () => {
  test('rejects newlines and NUL', () => {
    expect(() => assertSafePathString('a\nb', 'Path')).toThrow(/invalid characters/);
    expect(() => assertSafePathString('a\0b', 'Path')).toThrow(/invalid characters/);
  });
});

describe('confineRelativePath', () => {
  const root = '/backups/job';

  test('joins nested relative segments', () => {
    expect(confineRelativePath(root, 'a/b.txt')).toBe(path.resolve(root, 'a/b.txt'));
  });

  test('rejects .. traversal', () => {
    expect(() => confineRelativePath(root, '../etc/passwd')).toThrow(/traversal/i);
    expect(() => confineRelativePath(root, 'ok/../../etc')).toThrow(/traversal/i);
  });

  test('strips a leading slash so the path stays under root', () => {
    expect(confineRelativePath(root, '/etc/passwd')).toBe(path.resolve(root, 'etc/passwd'));
  });
});

describe('assertLocalDestinationPath', () => {
  const prevStorage = process.env.BACKUP_STORAGE_PATH;
  const prevAllow = process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
  let tmp: string;

  afterEach(async () => {
    if (prevStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prevStorage;
    if (prevAllow === undefined) delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
    else process.env.ALLOW_ARBITRARY_LOCAL_PATHS = prevAllow;
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  test('allows destinations under BACKUP_STORAGE_PATH', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-storage-'));
    process.env.BACKUP_STORAGE_PATH = tmp;
    delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
    const dest = path.join(tmp, 'job');
    expect(assertLocalDestinationPath(dest)).toBe(path.resolve(dest));
  });

  test('rejects /etc/cron.d by default', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-storage-'));
    process.env.BACKUP_STORAGE_PATH = tmp;
    delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
    expect(() => assertLocalDestinationPath('/etc/cron.d')).toThrow(/BACKUP_STORAGE_PATH/);
  });

  test('ALLOW_ARBITRARY_LOCAL_PATHS permits outside dest', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-storage-'));
    process.env.BACKUP_STORAGE_PATH = tmp;
    process.env.ALLOW_ARBITRARY_LOCAL_PATHS = 'true';
    expect(allowArbitraryLocalPaths()).toBe(true);
    expect(assertLocalDestinationPath('/tmp/outside-lb')).toBe(path.resolve('/tmp/outside-lb'));
  });

  test('isPathInside does not treat sibling prefixes as nested', () => {
    expect(isPathInside('/backups/a', '/backups/ab')).toBe(false);
    expect(isPathInside('/backups/a', '/backups/a/b')).toBe(true);
  });

  test('docker aliases include /backups', () => {
    const roots = getAllowedLocalStorageRoots('./backups');
    expect(roots).toContain('/backups');
    expect(roots).toContain('/app/backups');
    expect(isPathInside('/backups', '/backups/foo')).toBe(true);
  });
});

describe('expandLocalPath', () => {
  test('resolves relative paths', () => {
    expect(path.isAbsolute(expandLocalPath('./backups/x'))).toBe(true);
  });
});

describe('assertRestorableLocalTarget', () => {
  const prevStorage = process.env.BACKUP_STORAGE_PATH;
  const prevDb = process.env.DATABASE_URL;
  const prevHome = process.env.HOME;
  let tmp: string | null = null;

  afterEach(async () => {
    if (prevStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prevStorage;
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
    tmp = null;
  });

  test('allows ordinary application paths (restores target the original source)', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    expect(assertRestorableLocalTarget('/srv/app/data')).toBe(
      path.resolve('/srv/app/data')
    );
  });

  test('refuses the filesystem root and system directories', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    expect(() => assertRestorableLocalTarget('/')).toThrow(/Refusing to restore/);
    expect(() => assertRestorableLocalTarget('/boot/efi')).toThrow(
      /Refusing to restore/
    );
    expect(() => assertRestorableLocalTarget('/proc/self')).toThrow(
      /Refusing to restore/
    );
  });

  test('still allows /etc and application trees (config / app recovery)', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    expect(assertRestorableLocalTarget('/etc/nginx')).toBe(
      path.resolve('/etc/nginx')
    );
    expect(assertRestorableLocalTarget('/usr/local/share/app')).toBe(
      path.resolve('/usr/local/share/app')
    );
  });

  test('refuses whole system directories but not their subfolders', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    for (const target of ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64']) {
      expect(() => assertRestorableLocalTarget(target)).toThrow(
        /system directory/
      );
    }
    expect(assertRestorableLocalTarget('/usr/local/share/app')).toBe(
      path.resolve('/usr/local/share/app')
    );
    expect(assertRestorableLocalTarget('/etc/nginx')).toBe(
      path.resolve('/etc/nginx')
    );
  });

  test('refuses the storage root and the backup\'s own destination, not other subfolders', () => {
    tmp = path.join(os.tmpdir(), `lbtest-storage-${Date.now()}`);
    process.env.BACKUP_STORAGE_PATH = tmp;
    const ownDest = path.join(tmp, 'server', 'job');
    expect(() => assertRestorableLocalTarget(tmp)).toThrow(/storage root/);
    // Docker: /backups is often the only host mount, so a restore subfolder is fine.
    expect(assertRestorableLocalTarget(path.join(tmp, 'restores', 'app'))).toBe(
      path.join(tmp, 'restores', 'app')
    );
    expect(() =>
      assertRestorableLocalTarget(ownDest, { protectedPaths: [ownDest] })
    ).toThrow(/Refusing to restore/);
    expect(() =>
      assertRestorableLocalTarget(path.join(ownDest, '2026-01-01_00-00-00'), {
        protectedPaths: [ownDest],
      })
    ).toThrow(/Refusing to restore/);
  });

  test('refuses the instance database and its directory', () => {
    tmp = path.join(os.tmpdir(), `lbtest-instance-${Date.now()}`);
    process.env.BACKUP_STORAGE_PATH = '/backups';
    process.env.DATABASE_URL = `file:${path.join(tmp, 'data.db')}`;
    expect(() => assertRestorableLocalTarget(path.join(tmp, 'data.db'))).toThrow(
      /Refusing to restore/
    );
    expect(() => assertRestorableLocalTarget(`${path.join(tmp, 'data.db')}-wal`)).toThrow(
      /Refusing to restore/
    );
    expect(() => assertRestorableLocalTarget(tmp)).toThrow(/data directory/);
    expect(() => assertRestorableLocalTarget(path.dirname(tmp))).toThrow(/Refusing to restore/);
    // A subfolder cannot overwrite the database next to it (bare-metal installs
    // often keep data.db in the working directory).
    expect(assertRestorableLocalTarget(path.join(tmp, 'other'))).toBe(path.join(tmp, 'other'));
  });

  test('refuses the SSH directory', () => {
    tmp = path.join(os.tmpdir(), `lbtest-home-${Date.now()}`);
    process.env.BACKUP_STORAGE_PATH = '/backups';
    process.env.HOME = tmp;
    expect(() => assertRestorableLocalTarget(path.join(tmp, '.ssh'))).toThrow(
      /Refusing to restore/
    );
  });

  test('refuses a parent of the instance data directory', () => {
    tmp = path.join(os.tmpdir(), `lbtest-inst-parent-${Date.now()}`);
    process.env.BACKUP_STORAGE_PATH = '/backups';
    process.env.DATABASE_URL = `file:${path.join(tmp, 'instance', 'data.db')}`;
    // The tree can contain instance/data.db and overwrite the live database.
    expect(() => assertRestorableLocalTarget(tmp)).toThrow(/Refusing to restore/);
  });

  test('refuses a parent of the backup storage root', () => {
    tmp = path.join(os.tmpdir(), `lbtest-storage-parent-${Date.now()}`);
    process.env.BACKUP_STORAGE_PATH = path.join(tmp, 'backups');
    // The tree can contain backups/<every artifact> and overwrite them.
    expect(() => assertRestorableLocalTarget(tmp)).toThrow(/contains backup storage/);
  });

  test('refuses a home directory that contains ~/.ssh', () => {
    tmp = path.join(os.tmpdir(), `lbtest-home-parent-${Date.now()}`);
    process.env.BACKUP_STORAGE_PATH = '/backups';
    process.env.HOME = tmp;
    // Restoring a home tree onto $HOME would overwrite .ssh/authorized_keys.
    expect(() => assertRestorableLocalTarget(tmp)).toThrow(/Refusing to restore/);
  });
});

describe('local source permission helpers', () => {
  const prevStorage = process.env.BACKUP_STORAGE_PATH;
  const prevAllow = process.env.ALLOW_ARBITRARY_LOCAL_PATHS;

  afterEach(() => {
    if (prevStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prevStorage;
    if (prevAllow === undefined) delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
    else process.env.ALLOW_ARBITRARY_LOCAL_PATHS = prevAllow;
  });

  test('a local path inside BACKUP_STORAGE_PATH is allowed', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    expect(
      localSourceRequiresRemoteExec({ sourceKind: 'local', sourcePath: '/backups/restore-src' })
    ).toBe(false);
  });

  test('a local path outside BACKUP_STORAGE_PATH needs remote_exec', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    expect(
      localSourceRequiresRemoteExec({ sourceKind: 'local', sourcePath: '/srv/app/data' })
    ).toBe(true);
    expect(
      localSourceRequiresRemoteExec({ sourceKind: 'local', sourcePath: '/root/.ssh' })
    ).toBe(true);
  });

  test('sibling prefixes are not considered inside storage', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    expect(
      localSourceRequiresRemoteExec({ sourceKind: 'local', sourcePath: '/backups-other/x' })
    ).toBe(true);
  });

  test('non-local sources and linked copies are ignored', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    expect(
      localSourceRequiresRemoteExec({ sourceKind: 'server', sourcePath: '/srv/app' })
    ).toBe(false);
    expect(
      localSourceRequiresRemoteExec({
        sourceKind: 'local',
        sourcePath: 'linked-copy',
        copyOfConfigId: 'parent-1',
      })
    ).toBe(false);
  });

  test('PUT merge: only a changed local source is checked', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    const previous = { sourceKind: 'local', sourcePath: '/srv/app' };
    // Unrelated edit (source unchanged): no new permission needed.
    expect(
      localSourceChangeRequiresRemoteExec({
        previous,
        next: { ...previous, sourceKind: 'local' },
      })
    ).toBe(false);
    // Same unchanged source, even though it is outside storage.
    expect(
      localSourceChangeRequiresRemoteExec({
        previous,
        next: { sourceKind: 'local', sourcePath: '/srv/app' },
      })
    ).toBe(false);
    // Switching to a new outside path is a new read.
    expect(
      localSourceChangeRequiresRemoteExec({
        previous,
        next: { sourceKind: 'local', sourcePath: '/etc' },
      })
    ).toBe(true);
    // Moving from a server source to an outside local one is a new read too.
    expect(
      localSourceChangeRequiresRemoteExec({
        previous: { sourceKind: 'server', sourcePath: '/srv/app' },
        next: { sourceKind: 'local', sourcePath: '/srv/app' },
      })
    ).toBe(true);
    // Moving into storage is allowed.
    expect(
      localSourceChangeRequiresRemoteExec({
        previous,
        next: { sourceKind: 'local', sourcePath: '/backups/src' },
      })
    ).toBe(false);
  });
});

describe('assertRestorableRemoteTarget', () => {
  test('normalizes trailing slashes, dot segments and duplicate slashes', () => {
    expect(normalizeRestoreTargetPath('/srv/app/')).toBe('/srv/app');
    expect(normalizeRestoreTargetPath('//srv///app/./data')).toBe('/srv/app/data');
    expect(normalizeRestoreTargetPath('/srv/app/../data')).toBe('/srv/data');
    expect(normalizeRestoreTargetPath('/')).toBe('/');
  });

  test('refuses exact system targets and the remote SSH directory', () => {
    for (const target of [
      '/',
      '//',
      '/dev/',
      '/proc',
      '/sys',
      '/boot',
      '/run',
      '/etc/',
      '/usr',
      '/bin',
      '/sbin',
      '/lib',
      '/lib64',
      '/var',
      '/home',
      '/root',
      '/root/.ssh/',
    ]) {
      expect(() => assertRestorableRemoteTarget(target)).toThrow(/running system/);
    }
  });

  test('allows subfolders of system trees (real recovery targets)', () => {
    expect(assertRestorableRemoteTarget('/etc/nginx')).toBe('/etc/nginx');
    expect(assertRestorableRemoteTarget('/usr/local/share/app')).toBe(
      '/usr/local/share/app'
    );
    expect(assertRestorableRemoteTarget('/home/app/data')).toBe('/home/app/data');
    expect(assertRestorableRemoteTarget('/srv/app//data/')).toBe('/srv/app/data');
  });

  test('rejects control characters', () => {
    expect(() => assertRestorableRemoteTarget('/srv/app\nrm -rf /')).toThrow(
      /invalid characters/
    );
  });
});

describe('assertSavableLocalDestination', () => {
  const prevStorage = process.env.BACKUP_STORAGE_PATH;
  const prevAllow = process.env.ALLOW_ARBITRARY_LOCAL_PATHS;

  afterEach(() => {
    if (prevStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prevStorage;
    if (prevAllow === undefined) delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
    else process.env.ALLOW_ARBITRARY_LOCAL_PATHS = prevAllow;
  });

  test('accepts a local destination under storage and remote destinations', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    expect(() =>
      assertSavableLocalDestination({
        destinationKind: 'local',
        destinationPath: '/backups/job',
      })
    ).not.toThrow();
    expect(() =>
      assertSavableLocalDestination({
        destinationKind: 's3',
        destinationPath: 'any/prefix',
      })
    ).not.toThrow();
  });

  test('rejects an outside local destination with a 400-shaped error', () => {
    process.env.BACKUP_STORAGE_PATH = '/backups';
    expect(() =>
      assertSavableLocalDestination({ destinationKind: 'local', destinationPath: '/etc/cron.d' })
    ).toThrow(LocalDestinationInvalidError);
    try {
      assertSavableLocalDestination({ destinationKind: 'local', destinationPath: '/etc/cron.d' });
    } catch (error) {
      expect((error as { status?: number }).status).toBe(400);
      expect((error as Error).message).toMatch(/BACKUP_STORAGE_PATH/);
    }
  });
});
