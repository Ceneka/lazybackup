import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { FolderCard } from './components/own/FolderCard';
import { FolderForm } from './components/own/FolderForm';
import { KeyWizard } from './components/own/KeyWizard';
import { OwnSummaryCard, newestRun } from './components/own/OwnSummaryCard';
import { SectionTabs } from './components/Shell';
import { StatusHeader } from './components/StatusHeader';
import { LiveContext, type LiveState } from './lib/live';
import { connectionView } from './lib/status';
import type { OwnFolder, OwnState } from './lib/own';
import { MyBackupsView } from './screens/MyBackups';
import { Overview } from './screens/Overview';
import type { BroStatus } from './lib/types';

function status(overrides: Partial<BroStatus> = {}): BroStatus {
  return {
    version: '0.6.0',
    logPath: '/data/lazybro.log',
    config: {
      shareDir: '/share',
      label: 'Alex',
      hostBaseUrl: 'http://host',
      remoteLabel: 'Sam',
      quotaBytes: 0,
      folderBackupPath: null,
      lastFolderBackupAt: null,
      autostartPrompted: true,
      onboardingDone: true,
      pollIntervalMs: 45000,
      maxTransferKBps: 0,
      port: 3789,
    },
    sync: {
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
    },
    objects: [],
    autostart: { supported: true, enabled: false, path: null, hint: '' },
    desktop: false,
    diskFreeBytes: null,
    ...overrides,
  };
}

function live(st: BroStatus | null): LiveState {
  return {
    status: st,
    refresh: async () => {},
    desktopUpdate: null,
    refreshDesktopUpdate: async () => {},
    inDesktopApp: false,
  };
}

function render(node: React.ReactNode, value: LiveState): string {
  return renderToStaticMarkup(<LiveContext.Provider value={value}>{node}</LiveContext.Provider>);
}

const GB = 1024 * 1024 * 1024;

function folder(overrides: Partial<OwnFolder> = {}): OwnFolder {
  return {
    id: 'f1',
    label: 'Photos',
    path: '/home/alex/Pictures/Photos',
    keep: 3,
    schedule: { kind: 'daily', time: '03:00' },
    enabled: true,
    nextDueAt: null,
    lastRunAt: null,
    lastError: null,
    versions: { count: 0, latestAt: null, bytes: 0 },
    ...overrides,
  };
}

function own(overrides: Partial<OwnState> = {}): OwnState {
  return {
    connected: true,
    host: { name: 'Sam', usedBytes: 1 * GB, quotaBytes: 0, storeLimitBytes: 2 * GB, acceptBackups: true },
    key: { exists: true, recipient: 'age1x', confirmedAt: '2026-12-01T10:00:00Z' },
    folders: [],
    jobs: [],
    ...overrides,
  };
}

const NOOP = () => {};

describe('My backups screen', () => {
  test('before the first load it says so instead of showing an empty page', () => {
    expect(renderToStaticMarkup(<MyBackupsView state={null} />)).toContain('Loading…');
  });

  test('host usage reads “On {host}: X of Y” and the key wizard blocks backups until it is saved', () => {
    const markup = renderToStaticMarkup(
      <MyBackupsView state={own({ key: { exists: false, recipient: null, confirmedAt: null }, folders: [folder()] })} />
    );
    expect(markup).toContain('On Sam: 1 GB of 2 GB');
    expect(markup).toContain('Save your backup key first');
    expect(markup).toContain('Without this key nobody — not even you — can open your backups.');
    expect(markup).toContain('Save your backup key first, then backups can start.');
  });

  test('a paused host and an unreachable host are each explained', () => {
    const paused = renderToStaticMarkup(<MyBackupsView state={own({ host: { name: 'Sam', usedBytes: 0, quotaBytes: 0, storeLimitBytes: 0, acceptBackups: false } })} />);
    expect(paused).toContain('Sam paused backups');
    const offline = renderToStaticMarkup(<MyBackupsView state={own({ connected: false })} />);
    expect(offline).toContain('You’re not connected to Sam right now.');
  });

  test('an empty folder list invites the first folder', () => {
    expect(renderToStaticMarkup(<MyBackupsView state={own()} />)).toContain('Nothing here yet.');
  });

  test('a fresh install (key created by the agent, never saved) starts the wizard at the intro, not the check', () => {
    // The agent creates the key on the first state read, so key.exists is true here.
    const markup = renderToStaticMarkup(
      <MyBackupsView state={own({ key: { exists: true, recipient: 'age1x', confirmedAt: null } })} />
    );
    expect(markup).toContain('If this computer dies, you need it.');
    expect(markup).not.toContain('Confirm the key is saved');
  });
});

describe('folder card', () => {
  test('shows the schedule, keep count, last run, versions and the actions', () => {
    const markup = renderToStaticMarkup(
      <FolderCard
        folder={folder({ versions: { count: 2, latestAt: null, bytes: 3 * 1024 * 1024 }, lastError: 'disk full on Sam' })}
        hostName="Sam"
        blockedReason=""
        activeJob={null}
        jobs={{}}
        track={NOOP}
        onChanged={NOOP}
      />
    );
    expect(markup).toContain('Photos');
    expect(markup).toContain('Every day at 03:00');
    expect(markup).toContain('Keep 3 versions');
    expect(markup).toContain('Last backup');
    expect(markup).toContain('2 versions · 3 MB');
    expect(markup).toContain('The last backup didn’t finish: disk full on Sam');
    for (const label of ['Back up now', 'Edit', 'Versions', 'Remove']) expect(markup).toContain(label);
  });

  test('a running backup shows its progress and disables starting another', () => {
    const markup = renderToStaticMarkup(
      <FolderCard
        folder={folder()}
        hostName="Sam"
        blockedReason=""
        activeJob={{ jobId: 'j1', kind: 'backup', folderId: 'f1', versionId: null, state: 'running', phase: 'Uploading', bytesDone: 50, bytesTotal: 200, error: null, startedAt: null, finishedAt: null }}
        jobs={{}}
        track={NOOP}
        onChanged={NOOP}
      />
    );
    expect(markup).toContain('Backing up · Uploading · 25%');
    expect(markup).toMatch(/<button[^>]*disabled[^>]*>Backing up…<\/button>/);
  });

  test('a paused folder says automatic backups are off', () => {
    const markup = renderToStaticMarkup(
      <FolderCard folder={folder({ enabled: false })} hostName="Sam" blockedReason="" activeJob={null} jobs={{}} track={NOOP} onChanged={NOOP} />
    );
    expect(markup).toContain('Paused');
    expect(markup).toContain('Automatic backups are off');
  });
});

describe('folder form', () => {
  test('adding asks for the folder, a name, when to back up and how many versions to keep', () => {
    const markup = renderToStaticMarkup(<FolderForm mode="add" onSubmit={NOOP} onCancel={NOOP} />);
    expect(markup).toContain('Folder to back up');
    expect(markup).toContain('Name (optional)');
    expect(markup).toContain('When to back up');
    expect(markup).toContain('Every day at');
    expect(markup).toContain('value="03:00"');
    expect(markup).toContain('Versions to keep');
    expect(markup).toContain('value="3"');
    expect(markup).toContain('Add folder');
  });

  test('editing does not ask for the path again', () => {
    const markup = renderToStaticMarkup(<FolderForm mode="edit" folder={folder()} onSubmit={NOOP} onCancel={NOOP} />);
    expect(markup).not.toContain('Folder to back up');
    expect(markup).toContain('value="Photos"');
    expect(markup).toContain('Save changes');
  });
});

describe('backup key wizard', () => {
  test('a first-time user gets the plain-language explanation and the way in', () => {
    const markup = renderToStaticMarkup(<KeyWizard onDone={NOOP} />);
    expect(markup).toContain('Your backup key');
    expect(markup).toContain('If this computer dies, you need it.');
    expect(markup).toContain('Continue');
    expect(markup).not.toContain('age');
  });

  test('a key that exists but was never confirmed starts at the choice, not the intro', () => {
    const markup = renderToStaticMarkup(<KeyWizard resume onDone={NOOP} />);
    expect(markup).toContain('How do you want to keep it?');
    expect(markup).toContain('Save an encrypted key file');
    expect(markup).not.toContain('If this computer dies, you need it.');
    expect(markup).not.toContain('Show my key');
  });

  test('Settings offers “Not now”, the first-backup flow does not', () => {
    expect(renderToStaticMarkup(<KeyWizard onDone={NOOP} onClose={NOOP} />)).toContain('Not now');
    expect(renderToStaticMarkup(<KeyWizard onDone={NOOP} />)).not.toContain('Not now');
  });
});

describe('overview summary card', () => {
  test('is hidden when the agent does not report My backups', () => {
    expect(render(<OwnSummaryCard onOpen={NOOP} />, live(status()))).toBe('');
  });

  test('warns about an unsaved key and offers the way into the wizard', () => {
    const markup = render(
      <OwnSummaryCard onOpen={NOOP} />,
      live(status({ own: { folders: 2, keyConfirmed: false, runningJob: null } }))
    );
    expect(markup).toContain('2 folders');
    expect(markup).toContain('Your backup key isn’t saved yet.');
    expect(markup).toContain('Save my backup key');
  });

  test('the newest finished run wins', () => {
    expect(newestRun([{ lastRunAt: '2026-12-01T10:00:00Z' }, { lastRunAt: '2026-12-03T10:00:00Z' }, { lastRunAt: null }])).toBe(
      '2026-12-03T10:00:00Z'
    );
    expect(newestRun([])).toBeNull();
  });

  test('Overview carries the summary card above the stored backups', () => {
    const markup = render(<Overview onOpenMyBackups={NOOP} />, live(status({ own: { folders: 0, keyConfirmed: true, runningJob: null } })));
    expect(markup.indexOf('My backups')).toBeLessThan(markup.indexOf('Stored backups'));
  });
});

describe('status header', () => {
  test('compact headers on other sections drop the usage bar but keep the status line', () => {
    const st = status({ sync: { ...status().sync, usedBytes: 1 * GB, quotaBytes: 2 * GB } });
    const view = connectionView(st);
    const full = render(<StatusHeader status={st} view={view} onDisconnect={NOOP} />, live(st));
    const compact = render(<StatusHeader status={st} view={view} compact onDisconnect={NOOP} />, live(st));
    expect(full).toContain('Shared space used');
    expect(compact).not.toContain('Shared space used');
    expect(compact).toContain('Connected to Sam');
  });

  test('a waiting connection says the last check-in once, not twice', () => {
    const st = status({ sync: { ...status().sync, hostReachable: false, lastPingAt: null } });
    const markup = render(<StatusHeader status={st} view={connectionView(st)} onDisconnect={NOOP} />, live(st));
    expect(markup.match(/Last check-in:/g)?.length).toBe(1);
    expect(markup).toContain('Backups already here are safe.');
  });
});

describe('section tabs', () => {
  test('My backups sits between Overview and Settings', () => {
    const markup = renderToStaticMarkup(<SectionTabs active="own" onSelect={NOOP} />);
    expect(markup.match(/role="tab"/g)?.length).toBe(4);
    const order = ['Overview', 'My backups', 'Settings', 'About'].map((label) => markup.indexOf(`>${label}<`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(markup).toContain('id="tab-own" aria-controls="panel-own" aria-selected="true"');
  });
});
