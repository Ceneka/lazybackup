import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { AboutCard } from './components/AboutCard';
import { SectionTabs } from './components/Shell';
import { StatusHeader } from './components/StatusHeader';
import { connectionView } from './lib/status';
import { LiveContext, type LiveState } from './lib/live';
import { SetupScreen } from './screens/Setup';
import { Overview } from './screens/Overview';
import type { BroStatus } from './lib/types';

function status(overrides: Partial<BroStatus> = {}): BroStatus {
  return {
    version: '0.5.2',
    logPath: '/data/lazybro.log',
    config: {
      shareDir: '/share',
      label: 'LazyBro',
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

function live(st: BroStatus | null, extra: Partial<LiveState> = {}): LiveState {
  return {
    status: st,
    refresh: async () => {},
    desktopUpdate: null,
    refreshDesktopUpdate: async () => {},
    inDesktopApp: false,
    ...extra,
  };
}

function render(node: React.ReactNode, value: LiveState): string {
  return renderToStaticMarkup(<LiveContext.Provider value={value}>{node}</LiveContext.Provider>);
}

describe('first-run screen', () => {
  test('shows the three steps, the connect button and the About footer', () => {
    const markup = render(<SetupScreen notice="" onConnected={() => {}} onStopped={() => {}} />, live(status({ config: { ...status().config, hostBaseUrl: null, label: 'LazyBro' } })));
    expect(markup).toContain('Set up in 3 steps');
    expect(markup).toContain('Connect');
    expect(markup).toContain('About LazyBro &amp; quit');
    // The product name is never pre-filled as the friend's name.
    expect(markup).not.toContain('value="LazyBro"');
  });

  test('a notice from a disconnect is shown', () => {
    const markup = render(
      <SetupScreen notice="Disconnected. You can connect again with a new invite." onConnected={() => {}} onStopped={() => {}} />,
      live(status())
    );
    expect(markup).toContain('Disconnected. You can connect again with a new invite.');
  });
});

describe('section tabs', () => {
  test('four tabs, the active one selected and the rest roving-tabindex out', () => {
    const markup = renderToStaticMarkup(<SectionTabs active="settings" onSelect={() => {}} />);
    expect(markup.match(/role="tab"/g)?.length).toBe(4);
    expect(markup).toContain('id="tab-settings" aria-controls="panel-settings" aria-selected="true" tabindex="0"');
    expect(markup).toContain('id="tab-overview" aria-controls="panel-overview" aria-selected="false" tabindex="-1"');
  });
});

describe('overview', () => {
  test('lists stored backups with a show-all control past the preview count', () => {
    const objects = Array.from({ length: 9 }, (_, i) => ({
      key: `backup-${i}.bin`,
      size: 1024,
      mtime: `2026-12-0${(i % 9) + 1}T00:00:00Z`,
    }));
    const markup = render(<Overview onOpenMyBackups={() => {}} />, live(status({ objects })));
    expect(markup).toContain('9 backups · 9 KB');
    expect(markup).toContain('Show all 9');
    expect(markup.match(/<li class="grid gap-1/g)?.length).toBe(8);
  });

  test('an empty folder explains where backups will appear', () => {
    const markup = render(<Overview onOpenMyBackups={() => {}} />, live(status()));
    expect(markup).toContain('Your friend’s backups will appear here after their next backup.');
  });
});

describe('about', () => {
  test('shows the version and says so when up to date', () => {
    const markup = render(
      <AboutCard onStopped={() => {}} />,
      live(status({ update: { current: '0.5.2', latest: '0.5.2', available: false, checkedAt: null, downloadUrl: null } }))
    );
    expect(markup).toContain('v0.5.2');
    expect(markup).toContain('You’re up to date.');
    expect(markup).toContain('Quit LazyBro');
    expect(markup).toContain('Closing this browser tab does not stop LazyBro.');
  });

  test('offers the download link in the browser when an update exists', () => {
    const markup = render(
      <AboutCard onStopped={() => {}} />,
      live(status({ update: { current: '0.5.2', latest: '0.6.0', available: true, checkedAt: null, downloadUrl: 'https://example.invalid/dl' } }))
    );
    expect(markup).toContain('New version 0.6.0 is available.');
    expect(markup).toContain('href="https://example.invalid/dl"');
  });

  test('says the tray keeps running in the desktop app', () => {
    const markup = render(<AboutCard onStopped={() => {}} />, live(status({ desktop: true })));
    expect(markup).toContain('keeps running in your tray');
  });
});

describe('update banner', () => {
  const offer = { current: '0.5.2', latest: '0.6.0', available: true, checkedAt: null, downloadUrl: 'https://example.invalid/dl' };

  test('in the browser: a download link to the release', () => {
    const st = status({ update: offer });
    const markup = render(<StatusHeader status={st} view={connectionView(st)} onDisconnect={() => {}} />, live(st));
    expect(markup).toContain('LazyBro 0.6.0 is available.');
    expect(markup).toContain('Download version 0.6.0');
    expect(markup).toContain('href="https://example.invalid/dl"');
    expect(markup).not.toContain('Install update');
  });

  test('in the desktop app: an install button, from the desktop updater', () => {
    const st = status();
    const markup = render(
      <StatusHeader status={st} view={connectionView(st)} onDisconnect={() => {}} />,
      live(st, { inDesktopApp: true, desktopUpdate: { available: true, version: '0.6.0', current: '0.5.2' } })
    );
    expect(markup).toContain('Install update 0.6.0');
    expect(markup).not.toContain('Download version');
  });

  test('no update: no banner', () => {
    const st = status({ update: { ...offer, available: false, latest: '0.5.2', downloadUrl: null } });
    const markup = render(<StatusHeader status={st} view={connectionView(st)} onDisconnect={() => {}} />, live(st));
    expect(markup).not.toContain('is available.');
  });
});
