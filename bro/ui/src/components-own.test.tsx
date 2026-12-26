import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { FolderCard } from './components/own/FolderCard';
import { FolderForm } from './components/own/FolderForm';
import { JobWarnings } from './components/own/JobWarnings';
import { KeyWizard } from './components/own/KeyWizard';
import { OwnSummaryCard, newestRun } from './components/own/OwnSummaryCard';
import { RecoverButton } from './components/own/RecoverButton';
import { RemoveFolder } from './components/own/RemoveFolder';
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
    lastErrorCode: null,
    lastWarning: null,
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
    expect(markup).toContain('Set up your backup key first');
    expect(markup).toContain('Without this key nobody — not even you — can open your backups.');
    expect(markup).toContain('Set up your backup key first, then backups can start.');
  });

  test('a key that exists but was never saved asks to save it, not to set one up', () => {
    const markup = renderToStaticMarkup(
      <MyBackupsView state={own({ key: { exists: true, recipient: 'age1x', confirmedAt: null }, folders: [folder()] })} />
    );
    expect(markup).toContain('Save your backup key first, then backups can start.');
    expect(markup).not.toContain('Set up your backup key first, then');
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

  test('with a key and no folders, My backups offers to look for backups on the host', () => {
    const markup = renderToStaticMarkup(<MyBackupsView state={own()} />);
    expect(markup).toContain('Look for my backups on Sam');
  });

  test('without a key there is nothing to look for yet', () => {
    const markup = renderToStaticMarkup(
      <MyBackupsView state={own({ key: { exists: false, recipient: null, confirmedAt: null } })} />
    );
    expect(markup).not.toContain('Look for my backups');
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

describe('recovered and retrying folders', () => {
  test('a folder the host brought back is paused until its path is checked and it is turned on', () => {
    const markup = renderToStaticMarkup(
      <FolderCard folder={folder({ enabled: false, nextDueAt: null })} hostName="Sam" blockedReason="" activeJob={null} jobs={{}} track={NOOP} onChanged={NOOP} />
    );
    expect(markup).toContain('Paused: check the folder path and turn it on.');
    expect(markup).toContain('LazyBro found this folder on Sam after a reinstall.');
    expect(markup).toContain('Back up automatically');
  });

  test('a folder the person paused keeps its normal wording', () => {
    const markup = renderToStaticMarkup(
      <FolderCard folder={folder({ enabled: false, nextDueAt: '2026-12-05T03:00:00Z' })} hostName="Sam" blockedReason="" activeJob={null} jobs={{}} track={NOOP} onChanged={NOOP} />
    );
    expect(markup).not.toContain('found this folder');
  });

  test('after a failed run the next backup line says when the retry is', () => {
    const soon = new Date(Date.now() + 20 * 60_000).toISOString();
    const markup = renderToStaticMarkup(
      <FolderCard folder={folder({ lastError: 'disk full on Sam', nextDueAt: soon })} hostName="Sam" blockedReason="" activeJob={null} jobs={{}} track={NOOP} onChanged={NOOP} />
    );
    expect(markup).toMatch(/Will retry (at \d\d:\d\d|\S+ .+ at \d\d:\d\d)/);
  });

  test('an emptied folder can be accepted on purpose; other failures do not offer it', () => {
    const card = (over: Partial<OwnFolder>) =>
      renderToStaticMarkup(
        <FolderCard folder={folder(over)} hostName="Sam" blockedReason="" activeJob={null} jobs={{}} track={NOOP} onChanged={NOOP} />
      );
    const emptied = card({ lastError: 'has no files now', lastErrorCode: 'source_empty' });
    expect(emptied).toContain('Back up the empty folder');
    expect(emptied).toContain('Only do this if you emptied the folder yourself.');
    expect(card({ lastError: 'cannot read', lastErrorCode: 'source_unreadable' })).not.toContain('Back up the empty folder');
  });

  test('a backup that left files out keeps saying so', () => {
    const markup = renderToStaticMarkup(
      <FolderCard folder={folder({ lastWarning: 'The last backup left out 2 files.' })} hostName="Sam" blockedReason="" activeJob={null} jobs={{}} track={NOOP} onChanged={NOOP} />
    );
    expect(markup).toContain('The last backup left out 2 files.');
  });

  test('a finished backup with warnings says so, and lists them', () => {
    const job = {
      jobId: 'j9', kind: 'backup' as const, folderId: 'f1', versionId: null, state: 'done' as const, phase: 'Done',
      bytesDone: 10, bytesTotal: 10, error: null, warnings: ['Skipped Photos/a.jpg: file cannot be read (EACCES)', 'Skipped sock: not a regular file'],
      startedAt: null, finishedAt: '2026-12-04T03:00:00Z',
    };
    const markup = renderToStaticMarkup(
      <FolderCard folder={folder()} hostName="Sam" blockedReason="" activeJob={null} finishedJob={job} jobs={{}} track={NOOP} onChanged={NOOP} />
    );
    expect(markup).toContain('Done, with 2 warnings');
    expect(markup).toContain('Skipped Photos/a.jpg: file cannot be read (EACCES)');
  });

  test('a warnings list is cut at 20 with a count of the rest', () => {
    const warnings = Array.from({ length: 25 }, (_, i) => `Skipped file ${i + 1}`);
    const markup = renderToStaticMarkup(<JobWarnings warnings={warnings} done />);
    expect(markup.match(/<li>/g)?.length).toBe(20);
    expect(markup).toContain('Skipped file 20<');
    expect(markup).not.toContain('Skipped file 21<');
    expect(markup).toContain('…and 5 more.');
  });

  test('a job without warnings shows nothing', () => {
    expect(renderToStaticMarkup(<JobWarnings warnings={[]} done />)).toBe('');
  });

  test('a failed job names its warnings without claiming success', () => {
    const markup = renderToStaticMarkup(<JobWarnings warnings={['Restore note: skipped link a']} done={false} />);
    expect(markup).toContain('1 warning<');
    expect(markup).not.toContain('Done, with');
  });
});

describe('remove folder dialog', () => {
  test('a folder with copies on the host offers both choices, deleting by default', () => {
    const markup = renderToStaticMarkup(
      <RemoveFolder title="Photos" hostName="Sam" copies={2} busy={false} error="" onRemove={NOOP} onCancel={NOOP} />
    );
    expect(markup).toContain('Remove and delete its backups on Sam');
    expect(markup).toContain('Remove from this list but keep the backups on Sam');
    expect(markup).toContain('Frees the space they use there.');
    expect(markup).toMatch(/<input type="radio"[^>]*checked=""[^>]*\/>/);
    expect(markup.match(/type="radio"/g)?.length).toBe(2);
  });

  test('a folder with no copies on the host has no choice to make', () => {
    const markup = renderToStaticMarkup(
      <RemoveFolder title="Photos" hostName="Sam" copies={0} busy={false} error="" onRemove={NOOP} onCancel={NOOP} />
    );
    expect(markup).toContain('It has no backups on Sam.');
    expect(markup).not.toContain('type="radio"');
  });

  test('an error from a refused removal is shown in the dialog', () => {
    const markup = renderToStaticMarkup(
      <RemoveFolder title="Photos" hostName="Sam" copies={1} busy={false} error="A backup of this folder is running. Try again when it finishes." onRemove={NOOP} onCancel={NOOP} />
    );
    expect(markup).toContain('A backup of this folder is running. Try again when it finishes.');
  });
});

describe('recover button', () => {
  test('names the host and says what it does', () => {
    const markup = renderToStaticMarkup(<RecoverButton host="Sam" onResult={NOOP} />);
    expect(markup).toContain('Look for my backups on Sam');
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
        activeJob={{ jobId: 'j1', kind: 'backup', folderId: 'f1', versionId: null, state: 'running', phase: 'Uploading', bytesDone: 50, bytesTotal: 200, error: null, warnings: [], startedAt: null, finishedAt: null }}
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
    // Without the loaded state the card cannot tell a key that was never made from one never saved.
    expect(markup).toContain('Set up your backup key before the first backup.');
    expect(markup).toContain('Set up my backup key');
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
