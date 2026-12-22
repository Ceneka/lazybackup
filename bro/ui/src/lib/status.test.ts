import { describe, expect, test } from 'bun:test';
import type { BroStatus, SyncStatus } from './types';
import {
  activityView,
  backupsSummary,
  backupsView,
  classifySync,
  connectionView,
  humanizeSyncError,
  usageView,
} from './status';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');

function sync(overrides: Partial<SyncStatus> = {}): SyncStatus {
  return {
    lastPingAt: null,
    lastSyncAt: null,
    lastError: null,
    hostReachable: true,
    authRevoked: false,
    needsAttention: false,
    pendingPulls: 0,
    pendingRecalls: 0,
    usedBytes: 0,
    quotaBytes: 0,
    consecutiveFailures: 0,
    nextAttemptAt: null,
    activity: { kind: 'idle' },
    ...overrides,
  };
}

function status(syncOverrides: Partial<SyncStatus> = {}, extra: Partial<BroStatus> = {}): BroStatus {
  return {
    version: '0.5.2',
    logPath: '/data/lazybro.log',
    config: {
      shareDir: '/share',
      label: 'Alex',
      hostBaseUrl: 'http://host',
      remoteLabel: 'Sam',
      quotaBytes: 10 * 1024 ** 3,
      folderBackupPath: null,
      lastFolderBackupAt: null,
      autostartPrompted: true,
      onboardingDone: true,
      pollIntervalMs: 45000,
      maxTransferKBps: 0,
      port: 3789,
    },
    sync: sync(syncOverrides),
    objects: [],
    autostart: { supported: true, enabled: false, path: null, hint: '' },
    desktop: false,
    diskFreeBytes: 50 * 1024 ** 3,
    ...extra,
  };
}

describe('classifySync', () => {
  test('a 401/403 or authRevoked means the friend removed the connection', () => {
    expect(classifySync(sync({ authRevoked: true }), 'Sam').revoked).toBe(true);
    expect(classifySync(sync({ lastError: 'HTTP 403 from host' }), 'Sam').revoked).toBe(true);
  });

  test('an unreachable host is offline, not an attention item', () => {
    const issue = classifySync(sync({ hostReachable: false, needsAttention: true, lastError: 'quota' }), 'Sam');
    expect(issue.offline).toBe(true);
    expect(issue.attention).toBe('');
  });

  test('quota, disk and object-limit errors get plain-language attention text', () => {
    expect(humanizeSyncError('quota exceeded', 'Sam')).toContain('need more space than you agreed to lend');
    expect(humanizeSyncError('write failed: ENOSPC', 'Sam')).toContain('This disk is full');
    expect(humanizeSyncError('object limit reached', 'Sam')).toContain('too many files');
    expect(humanizeSyncError('socket hang up', 'Sam')).toBe("Can't reach Sam's LazyBackup — we'll keep trying.");
    expect(humanizeSyncError('???', 'Sam')).toContain("couldn't finish the last check-in");
  });
});

describe('usageView', () => {
  test('within quota shows free space', () => {
    const usage = usageView(sync({ usedBytes: 2 * 1024 ** 3, quotaBytes: 10 * 1024 ** 3 }), false, 'Sam');
    expect(usage.text).toBe("You're lending 10 GB. 2 GB used — 8 GB free.");
    expect(usage.percent).toBe(20);
    expect(usage.over).toBe(false);
  });

  test('over quota is flagged and the bar is full', () => {
    const usage = usageView(sync({ usedBytes: 12 * 1024 ** 3, quotaBytes: 10 * 1024 ** 3 }), false, 'Sam');
    expect(usage.over).toBe(true);
    expect(usage.percent).toBe(100);
    expect(usage.text).toContain('over the limit');
  });

  test('without a quota the folder is described by usage alone', () => {
    expect(usageView(sync({ usedBytes: 0 }), false, 'Sam').text).toBe("You're lending this folder. 0 B used.");
  });
});

describe('connectionView', () => {
  test('a healthy connection', () => {
    const view = connectionView(status({ lastPingAt: new Date(NOW).toISOString() }));
    expect(view.kicker).toBe('Connected');
    expect(view.tone).toBe('ok');
    expect(view.heroTitle).toBe('Connected to Sam');
    expect(view.alert).toBeNull();
  });

  test('offline is a soft state with a warning, never an error', () => {
    const view = connectionView(status({ hostReachable: false }));
    expect(view.kicker).toBe('Waiting to reconnect');
    expect(view.tone).toBe('warn');
    expect(view.alert).toEqual({ tone: 'warn', text: "Can't reach Sam's LazyBackup — we'll keep trying." });
  });

  test('a revoked connection is an error with the disconnect path', () => {
    const view = connectionView(status({ authRevoked: true }));
    expect(view.revoked).toBe(true);
    expect(view.kicker).toBe('Disconnected');
    expect(view.tone).toBe('error');
    expect(view.heroTitle).toBe('Connection removed');
    expect(view.alert?.tone).toBe('error');
  });

  test('a disk with less free space than promised warns', () => {
    const view = connectionView(
      status(
        { usedBytes: 9 * 1024 ** 3, quotaBytes: 10 * 1024 ** 3 },
        { diskFreeBytes: 512 * 1024 ** 2 }
      )
    );
    expect(view.alert?.text).toContain('Your disk has less free space than you promised to lend');
  });

  test('over quota turns into the needs-attention wording', () => {
    const view = connectionView(status({ usedBytes: 11 * 1024 ** 3, quotaBytes: 10 * 1024 ** 3 }));
    expect(view.kicker).toBe('Needs attention');
    expect(view.attention).toContain('need more space than you agreed to lend');
  });
});

describe('activityView', () => {
  test('downloads show bytes and a percentage', () => {
    const st = status({ activity: { kind: 'downloading', bytesDone: 512, bytesTotal: 1024 } });
    const act = activityView(st, connectionView(st), NOW);
    expect(act.activity).toBe('Downloading a backup from Sam…');
    expect(act.hint).toBe('512 B of 1 KB. Keep LazyBro open until it finishes.');
    expect(act.progress).toBe(50);
  });

  test('idle with nothing pending says all caught up, and offers retry only after failures', () => {
    const quiet = status();
    expect(activityView(quiet, connectionView(quiet), NOW)).toMatchObject({
      activity: 'All caught up.',
      progress: null,
      retryAvailable: false,
    });
    const failing = status({ consecutiveFailures: 2, lastError: 'timeout', nextAttemptAt: new Date(NOW + 120000).toISOString() });
    const act = activityView(failing, connectionView(failing), NOW);
    expect(act.retryAvailable).toBe(true);
    expect(act.hint).toContain('Next try in 2 min.');
  });

  test('verifying stored backups has its own activity line', () => {
    const st = status({ activity: { kind: 'verifying', key: 'packs/a.pack' } });
    const act = activityView(st, connectionView(st), NOW);
    expect(act.activity).toBe('Verifying stored backups…');
    expect(act.hint).toContain('confirm they are intact');
  });

  test('pending pulls are counted in the backups', () => {
    const st = status({ pendingPulls: 2 });
    expect(activityView(st, connectionView(st), NOW).activity).toBe('Receiving 2 backups…');
  });
});

describe('backups', () => {
  test('newest first, then by key', () => {
    const view = backupsView([
      { key: 'b', size: 1, mtime: '2026-12-01T00:00:00Z' },
      { key: 'a', size: 2, mtime: '2026-12-03T00:00:00Z' },
      { key: 'c', size: 3, mtime: '2026-12-01T00:00:00Z' },
    ]);
    expect(view.sorted.map((o) => o.key)).toEqual(['a', 'b', 'c']);
    expect(view.totalBytes).toBe(6);
    expect(backupsSummary(view)).toBe('3 backups · 6 B');
  });

  test('an empty list has no summary', () => {
    expect(backupsSummary(backupsView([]))).toBe('');
  });
});
