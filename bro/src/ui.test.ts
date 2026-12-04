import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import path from 'path';

const html = readFileSync(path.join(import.meta.dir, 'ui', 'index.html'), 'utf8');
const setupHtml = html.slice(html.indexOf('<section id="setup"'), html.indexOf('<section id="onboarding"'));
const onboardingHtml = html.slice(html.indexOf('<section id="onboarding"'), html.indexOf('<section id="paired"'));
const pairedHtml = html.slice(html.indexOf('<section id="paired"'), html.indexOf('Your folder backup'));
const overviewHtml = html.slice(html.indexOf('id="panel-overview"'), html.indexOf('id="panel-settings"'));
const settingsHtml = html.slice(html.indexOf('id="panel-settings"'), html.indexOf('id="panel-about"'));
const aboutHtml = html.slice(html.indexOf('id="panel-about"'), html.indexOf('<section hidden>'));

describe('LazyBro UI — unpaired setup', () => {
  test('is one 3-step card: name, invite, folder after pairing', () => {
    expect(setupHtml).toContain('Set up in 3 steps');
    expect(setupHtml).toContain('Your name');
    expect(setupHtml).toContain('placeholder="e.g. Alex"');
    expect(setupHtml).toContain('Paste the invite your friend sent you');
    expect(setupHtml).toContain('It starts with lb1.');
    expect(setupHtml).toContain('Choose a folder');
    expect(setupHtml).toContain('after you connect');
    expect(setupHtml).toContain('>Connect<');
  });

  test('never defaults the name to the product name', () => {
    expect(setupHtml).not.toContain('value="LazyBro"');
    expect(setupHtml).not.toContain('value="lazybro"');
  });

  test('shows no status grid, autostart prompt, or sync button before pairing', () => {
    expect(setupHtml).not.toContain('not paired yet');
    expect(setupHtml).not.toContain('Space used');
    expect(setupHtml).not.toContain('autostart');
    expect(setupHtml).not.toContain('/api/sync');
  });

  test('keeps About and Quit reachable from a footer link before pairing', () => {
    expect(setupHtml).toContain('id="setupAboutToggle"');
    expect(setupHtml).toContain('About LazyBro &amp; quit');
    expect(setupHtml).toContain('id="setupAbout"');
  });
});

describe('LazyBro UI — paired state', () => {
  test('renders the hero, usage, progress, and encrypted-files copy', () => {
    expect(pairedHtml).toContain('Connected to ');
    expect(pairedHtml).toContain('Last check-in:');
    expect(pairedHtml).toContain('encrypted');
    expect(pairedHtml).toContain('role="progressbar"');
    expect(html).toContain("You're lending");
    expect(html).toContain('used — ');
    expect(html).toContain('aria-valuetext');
  });

  test('consumes the optional sync classification fields', () => {
    expect(html).toContain('hostReachable');
    expect(html).toContain('authRevoked');
    expect(html).toContain('needsAttention');
    expect(html).toContain("doesn't recognise this connection");
    expect(html).toContain("your stored copies are kept until you disconnect");
    expect(html).toContain("we'll keep trying");
    expect(html).toContain('need more space than you agreed to lend');
    expect(html).toContain('This disk is full');
    expect(html).toContain('Your disk has less free space than you promised to lend');
    expect(html).toContain('diskFreeBytes');
    expect(html).toContain('over the limit');
  });

  test('offers folder suggestions, an autostart switch, and a guarded disconnect', () => {
    expect(html).toContain('/api/folders');
    expect(pairedHtml).toContain('Pick a folder with enough free space');
    expect(pairedHtml).toContain('role="switch"');
    expect(pairedHtml).toContain('Start LazyBro when I log in');
    expect(pairedHtml).toContain('Disconnect');
    expect(html).toContain('/api/unpair');
    expect(html).toContain('confirm: true');
    expect(html).toContain('Disconnect first');
  });

  test('keeps the disconnect danger zone at the bottom of Settings', () => {
    expect(settingsHtml).toContain('id="disconnectBox"');
    expect(settingsHtml.lastIndexOf('id="disconnectBox"')).toBeGreaterThan(
      settingsHtml.indexOf('id="speedCard"')
    );
    expect(settingsHtml.lastIndexOf('id="disconnectBox"')).toBeGreaterThan(
      settingsHtml.indexOf('class="card identity"')
    );
  });

  test('humanizes sizes and relative times client-side', () => {
    expect(html).toContain('function formatBytes');
    expect(html).toContain('function timeAgo');
    expect(html).toContain('minutes ago');
  });
});

describe('LazyBro UI — safety', () => {
  test('renders untrusted status fields without innerHTML and authenticates API calls', () => {
    expect(html).not.toContain('.innerHTML');
    expect(html).not.toContain('innerHTML');
    expect(html).toContain('textContent');
    expect(html).toContain('X-LazyBro-Token');
    expect(html).toContain('X-LazyBro-CSRF');
    expect(html).toContain('__LAZYBRO_API_TOKEN__');
  });

  test('keeps the reverse folder-backup API form hidden', () => {
    expect(html).toContain('Your folder backup');
    expect(html).toMatch(/<section[^>]*\bhidden\b[\s\S]{0,120}Your folder backup/);
    expect(html).toContain('/api/backup');
  });

  test('has accessible labels and mobile layout rules', () => {
    expect(html).toContain('for="label"');
    expect(html).toContain('for="invite"');
    expect(html).toContain('for="folderManual"');
    expect(html).toContain('aria-describedby');
    expect(html).toContain('@media (max-width: 460px)');
    expect(html).toContain('prefers-color-scheme: dark');
  });

  test('keeps the hidden attribute stronger than component display rules', () => {
    expect(html).toContain('[hidden] {');
    expect(html).toContain('display: none !important;');
  });
});

describe('LazyBro UI — transfer speed and retry', () => {
  test('offers the speed presets and a custom limit in Settings', () => {
    const speed = html.slice(html.indexOf('id="speedCard"'), html.indexOf('class="card identity"'));
    expect(speed).toContain('Transfer speed');
    expect(speed).toContain("Limit how much of your internet your friend's backups use.");
    for (const label of ['Unlimited', '1 MB/s', '5 MB/s', '10 MB/s', '25 MB/s', '50 MB/s']) {
      expect(speed).toContain(label);
    }
    expect(speed).toContain('id="speedCustomInput"');
    expect(settingsHtml).toContain('id="speedCard"');
  });

  test('retry now posts to the existing sync endpoint and sits in the status header', () => {
    const header = html.slice(html.indexOf('class="card statusHeader"'), html.indexOf('role="tablist"'));
    expect(header).toContain('id="retryNow"');
    expect(html).toContain('"/api/sync"');
    expect(html).toContain('sync.consecutiveFailures');
    expect(html).toContain('sync.nextAttemptAt');
  });
});

describe('LazyBro UI — status header and tabs', () => {
  test('header answers connection state, live activity, last check-in and space', () => {
    const header = html.slice(html.indexOf('class="card statusHeader"'), html.indexOf('role="tablist"'));
    expect(header).toContain('id="connState"');
    expect(header).toContain('id="activity"');
    expect(header).toContain('id="activityBar"');
    expect(header).toContain('id="lastCheckin"');
    expect(header).toContain('id="usageBar"');
    expect(header).toContain('id="revokedRow"');
    expect(header).toContain('id="syncAlert"');
  });

  test('exposes Overview, Settings and About as accessible tabs', () => {
    expect(html).toContain('role="tablist"');
    for (const name of ['overview', 'settings', 'about']) {
      expect(html).toContain(`id="tab-${name}" aria-controls="panel-${name}"`);
      expect(html).toContain(`id="panel-${name}" aria-labelledby="tab-${name}"`);
    }
    expect(html.match(/<button[^>]*role="tab"/g)?.length).toBe(3);
    expect(html.match(/role="tabpanel"/g)?.length).toBe(3);
  });

  test('moves between tabs with arrow, Home and End keys', () => {
    expect(html).toContain('ArrowRight');
    expect(html).toContain('ArrowLeft');
    expect(html).toContain('"Home"');
    expect(html).toContain('"End"');
    expect(html).toContain('tabIndex = selected ? 0 : -1');
  });

  test('remembers the selected tab in localStorage behind try/catch', () => {
    expect(html).toContain('window.localStorage.getItem(TAB_STORAGE_KEY)');
    expect(html).toMatch(/try \{\s*window\.localStorage\.setItem\(TAB_STORAGE_KEY/);
    expect(html).toMatch(/catch \{[\s\S]{0,80}storage/);
  });

  test('Overview lists stored backups with an empty state and a plain explainer', () => {
    expect(overviewHtml).toContain('Stored backups');
    expect(overviewHtml).toContain('id="backupList"');
    expect(overviewHtml).toContain('id="backupEmpty"');
    expect(overviewHtml).toContain('Your friend’s backups will appear here after their next backup.');
    expect(overviewHtml).toContain('Don’t put your own files in it');
    expect(overviewHtml).toContain('encrypted');
    expect(html).toContain('function renderBackups');
    expect(html).toContain('"Received " + formatDate');
  });

  test('Settings holds folder, speed, login start, name and disconnect', () => {
    for (const marker of [
      'id="shareDir"',
      'id="copyPath"',
      'id="autostartToggle"',
      'id="speedCard"',
      'id="changeName"',
      'id="disconnectBox"',
    ]) {
      expect(settingsHtml).toContain(marker);
    }
  });

  test('About shows the version and log path, and can quit', () => {
    expect(aboutHtml).toContain('id="appVersion"');
    expect(aboutHtml).toContain('id="logPath"');
    expect(aboutHtml).toContain('Quit LazyBro');
    expect(aboutHtml).toContain('Closing this browser tab does not stop LazyBro.');
    expect(aboutHtml).toContain('id="aboutBlock"');
  });

  test('moves the About card between the About tab and the setup footer', () => {
    expect(html).toContain('function placeAbout(paired)');
    expect(html).toContain('"panel-about"');
    expect(html).toContain('"setupAbout"');
  });

  test('the status header and tab panels contain no innerHTML', () => {
    expect(html).not.toContain('innerHTML');
  });
});

describe('LazyBro UI — first-run onboarding', () => {
  test('has four one-per-screen steps with a progress count and Back/Next/Skip', () => {
    for (let step = 1; step <= 4; step += 1) {
      expect(onboardingHtml).toContain(`data-step="${step}"`);
    }
    expect(onboardingHtml).toContain('id="onbCount"');
    expect(onboardingHtml.match(/class="onbDot"/g)?.length).toBe(4);
    expect(onboardingHtml).toContain('id="onbBack"');
    expect(onboardingHtml).toContain('id="onbNext"');
    expect(onboardingHtml).toContain('id="onbSkip"');
    expect(html).toContain('You’re all set');
  });

  test('walks through connection, folder choice, login start and speed', () => {
    expect(onboardingHtml).toContain('id="onbTitle1"');
    expect(onboardingHtml).toContain('Connected to ');
    expect(onboardingHtml).toContain('you can’t open what’s stored there');
    expect(onboardingHtml).toContain('Choose the folder');
    expect(onboardingHtml).toContain('It’s only for your friend’s backups');
    expect(onboardingHtml).toContain('id="onbFolderList"');
    expect(onboardingHtml).toContain('id="onbAutostartToggle"');
    expect(onboardingHtml).toContain('Recommended.');
    expect(onboardingHtml).toContain('Limit the speed (optional)');
    expect(onboardingHtml).toContain('id="onbSpeedSelect"');
  });

  test('persists completion via the config and autostart APIs', () => {
    expect(html).toContain('onboardingDone: true');
    expect(html).toContain('prompted: true');
    expect(html).toContain('"/api/autostart"');
    expect(html).toContain('"/api/config"');
    expect(html).toContain('selectTab("overview")');
  });

  test('is shown only when the config says onboarding is not done', () => {
    expect(html).toContain('s.config.onboardingDone === false');
    expect(html).not.toContain('chooserAfterPair');
  });
});

describe('LazyBro UI — live activity', () => {
  test('renders the activity kinds the sync loop reports', () => {
    expect(html).toContain('sync.activity');
    expect(html).toContain('"downloading"');
    expect(html).toContain('"deleting"');
    expect(html).toContain('"checking"');
    expect(html).toContain('"uploading"');
    expect(html).toContain('act.bytesDone');
    expect(html).toContain('act.bytesTotal');
  });

  test('polls every second while busy and every 5 seconds otherwise', () => {
    expect(html).toContain('POLL_BUSY_MS = 1000');
    expect(html).toContain('POLL_IDLE_MS = 5000');
    expect(html).toContain('view.sync.activity.kind');
  });
});

describe('LazyBro UI — quit, version and log file', () => {
  test('offers Quit behind a confirm, posting to the token-guarded API', () => {
    expect(html).toContain('id="quitApp"');
    expect(html).toContain('Quit LazyBro');
    expect(html).toContain('confirm("Quit LazyBro?');
    expect(html).toContain('"/api/quit"');
  });

  test('says what happens after quitting, and that closing the tab does not stop LazyBro', () => {
    expect(html).toContain('LazyBro stopped. Open it again from the app to restart.');
    expect(html).toContain('Closing this browser tab does not stop LazyBro.');
    expect(html).toContain('id="stopped"');
  });

  test('switches the close hint to the tray wording in desktop mode', () => {
    expect(html).toContain('id="quitHint"');
    expect(html).toContain(
      'Closing this window does not stop LazyBro — it keeps running in your tray. Quit it here or from the tray icon.'
    );
    expect(html).toContain('s.desktop');
  });

  test('shows the version and the log file path from /api/status', () => {
    expect(html).toContain('id="logPath"');
    expect(html).toContain('id="appVersion"');
    expect(html).toContain('s.logPath');
  });
});
