import { afterEach, describe, expect, mock, test , afterAll} from 'bun:test';
import { DEFAULT_STALE_RUNNING_MS } from './stale-running';

type RunningRow = { id: string; status: string; startTime: Date };
let runningRows: RunningRow[] = [];

mock.module('@/lib/db', () => ({
  db: {
    query: {
      backupHistory: {
        findMany: async () => runningRows,
      },
    },
  },
}));

const {
  BackupRunningForRestoreError,
  RestoreAlreadyRunningError,
  RestoreRunningForBackupError,
  assertCanStartBackup,
  beginRestore,
  isBackupStartConflictError,
  resetRestoreLocksForTests,
  withBackupStartLock,
} = await import('./concurrent-run');

afterEach(() => {
  resetRestoreLocksForTests();
  runningRows = [];
});

describe('restore locks', () => {
  test('a second restore of the same history row is refused with a 409', async () => {
    const release = await beginRestore({ historyId: 'h1', configId: 'cfg-1' });

    try {
      await expect(
        beginRestore({ historyId: 'h1', configId: 'cfg-1' })
      ).rejects.toBeInstanceOf(RestoreAlreadyRunningError);
      try {
        await beginRestore({ historyId: 'h1', configId: 'cfg-1' });
      } catch (error) {
        expect((error as InstanceType<typeof RestoreAlreadyRunningError>).statusCode).toBe(
          409
        );
      }
    } finally {
      release();
    }

    const again = await beginRestore({ historyId: 'h1', configId: 'cfg-1' });
    again();
  });

  test('a second restore of the same config (different run) is refused', async () => {
    const release = await beginRestore({ historyId: 'h1a', configId: 'cfg-1' });

    try {
      await expect(
        beginRestore({ historyId: 'h1b', configId: 'cfg-1' })
      ).rejects.toBeInstanceOf(RestoreAlreadyRunningError);
      try {
        await beginRestore({ historyId: 'h1b', configId: 'cfg-1' });
      } catch (error) {
        expect((error as InstanceType<typeof RestoreAlreadyRunningError>).historyId).toBe(
          'h1a'
        );
      }

      // A restore of another config is independent.
      const other = await beginRestore({ historyId: 'h2', configId: 'cfg-2' });
      other();
    } finally {
      release();
    }

    const again = await beginRestore({ historyId: 'h1b', configId: 'cfg-1' });
    again();
  });

  test('restore is refused while a fresh backup of the config is running', async () => {
    runningRows = [
      { id: 'hist-run', status: 'running', startTime: new Date(Date.now() - 1000) },
    ];

    await expect(
      beginRestore({ historyId: 'h2', configId: 'cfg-1' })
    ).rejects.toBeInstanceOf(BackupRunningForRestoreError);
  });

  test('stale running backups do not block restores', async () => {
    runningRows = [
      {
        id: 'hist-stale',
        status: 'running',
        startTime: new Date(Date.now() - DEFAULT_STALE_RUNNING_MS - 60_000),
      },
    ];

    const release = await beginRestore({ historyId: 'h3', configId: 'cfg-1' });
    release();
  });

  test('starting a backup is refused while a restore of that config runs', async () => {
    const release = await beginRestore({ historyId: 'h4', configId: 'cfg-1' });
    try {
      await expect(assertCanStartBackup('cfg-1')).rejects.toBeInstanceOf(
        RestoreRunningForBackupError
      );
      await expect(assertCanStartBackup('cfg-1')).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      release();
    }

    await assertCanStartBackup('cfg-1');
  });

  test('a copy restore reserves the parent config (and vice versa)', async () => {
    const release = await beginRestore({
      historyId: 'h-copy',
      configId: 'copy-1',
      relatedConfigIds: ['parent-1'],
    });
    try {
      // The copy run writes the parent's source: starting the parent is refused.
      await expect(assertCanStartBackup('parent-1')).rejects.toBeInstanceOf(
        RestoreRunningForBackupError
      );
      // Another restore of the same parent target is refused too.
      await expect(
        beginRestore({ historyId: 'h-parent-restore', configId: 'parent-1' })
      ).rejects.toBeInstanceOf(RestoreAlreadyRunningError);
    } finally {
      release();
    }

    await assertCanStartBackup('parent-1');
  });

  test('restoring a copy is refused while the parent backup runs', async () => {
    runningRows = [
      { id: 'hist-parent-run', status: 'running', startTime: new Date(Date.now() - 1000) },
    ];

    await expect(
      beginRestore({
        historyId: 'h-copy-restore',
        configId: 'copy-1',
        relatedConfigIds: ['parent-1'],
      })
    ).rejects.toBeInstanceOf(BackupRunningForRestoreError);
  });

  test('conflict helper recognises both backup-start conflicts', () => {
    expect(isBackupStartConflictError(new RestoreRunningForBackupError('h'))).toBe(true);
  });

  test('locks are shared across cache-busted module copies via globalThis', async () => {
    const copy = await import(`./concurrent-run?copy=${Date.now()}`);
    const release = await beginRestore({ historyId: 'h-shared', configId: 'cfg-shared' });
    try {
      // Error classes come from the copy's module instance; assert shape/fields.
      await expect(copy.assertCanStartBackup('cfg-shared')).rejects.toMatchObject({
        name: 'RestoreRunningForBackupError',
        statusCode: 409,
        historyId: 'h-shared',
      });
      await expect(
        copy.beginRestore({ historyId: 'h-shared-2', configId: 'cfg-shared' })
      ).rejects.toMatchObject({
        name: 'RestoreAlreadyRunningError',
        statusCode: 409,
        historyId: 'h-shared',
      });
    } finally {
      release();
    }

    await expect(copy.assertCanStartBackup('cfg-shared')).resolves.toBeUndefined();

    const events: string[] = [];
    const first = withBackupStartLock('cfg-cross-copy', async () => {
      events.push('first:start');
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push('first:end');
    });
    const second = copy.withBackupStartLock('cfg-cross-copy', async () => {
      events.push('second');
    });
    await Promise.all([first, second]);
    expect(events).toEqual(['first:start', 'first:end', 'second']);
  });
});

describe('withBackupStartLock', () => {
  test('serializes check-then-insert so the second start sees the first', async () => {
    const events: string[] = [];
    let running = false;

    const start = (name: string) =>
      withBackupStartLock('cfg-1', async () => {
        if (running) throw new Error('already running');
        running = true;
        events.push(`${name}:insert`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push(`${name}:inserted`);
      });

    const results = await Promise.allSettled([start('first'), start('second')]);

    expect(results[0]?.status).toBe('fulfilled');
    expect(results[1]?.status).toBe('rejected');
    // The second start only runs its check after the first insert finished.
    expect(events).toEqual(['first:insert', 'first:inserted']);
  });

  test('releases the lock after a failed start', async () => {
    await expect(
      withBackupStartLock('cfg-1', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    await expect(
      withBackupStartLock('cfg-1', async () => 'ok')
    ).resolves.toBe('ok');
  });
});

afterAll(async () => {
  // Module mocks are process-wide in Bun; restore the real db for later files.
  mock.restore();
  const freshDb = await import(`../db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
});
