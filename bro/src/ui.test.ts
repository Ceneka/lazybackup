import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { embeddedUiHash, uiSourceFiles, uiSourceHash, UI_OUTPUT_FILE, UI_SOURCE_DIR } from '../scripts/ui-source';

const html = readFileSync(UI_OUTPUT_FILE, 'utf8');
const BRO_DIR = path.resolve(import.meta.dir, '..');

function allUiSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return allUiSources(full);
    return /\.(tsx?|css|html)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

describe('LazyBro UI — build output', () => {
  test('the committed page is built from the current sources', () => {
    // Fails when ui/ changed without `bun run build:ui`.
    expect(embeddedUiHash(html)).toBe(uiSourceHash());
  });

  test('every source the hash covers exists and is inside bro/', () => {
    for (const rel of uiSourceFiles()) {
      expect(existsSync(path.join(BRO_DIR, rel))).toBe(true);
    }
    expect(uiSourceFiles().some((rel) => rel.startsWith('ui/src/'))).toBe(true);
  });

  test('keeps the exact token line the agent rewrites when serving the page', () => {
    expect(html).toContain('const localApiToken = "__LAZYBRO_API_TOKEN__";');
    expect(html.split('__LAZYBRO_API_TOKEN__').length - 1).toBe(1);
    expect(html.indexOf('__LAZYBRO_API_TOKEN__')).toBeLessThan(html.indexOf('id="root"'));
  });

  test('inlines its CSS and JS: no external scripts, stylesheets, frames or network URLs', () => {
    expect(html).not.toMatch(/<script[^>]*\bsrc=/i);
    expect(html).not.toMatch(/<link[^>]*rel=["']?stylesheet/i);
    expect(html).not.toMatch(/<iframe/i);
    expect(html).not.toMatch(/(?:src|href|action)=["']?https?:/i);
    expect(html).not.toMatch(/@import\s+url\(\s*["']?https?:/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
    expect(html).toContain('<style>');
  });

  test('closes exactly the two inline scripts and the one style block (escaped inside the bundle)', () => {
    // Code strings may spell "<script>" (React does), but never a raw end tag.
    expect(html.match(/<\/script>/g)?.length).toBe(2);
    expect(html.match(/<\/style>/g)?.length).toBe(1);
  });

  test('is a document with a root element and a noscript fallback', () => {
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<div id="root">');
    expect(html).toContain('<noscript>');
  });
});

describe('LazyBro UI — sources', () => {
  test('never injects HTML: no innerHTML or dangerouslySetInnerHTML in our code', () => {
    for (const file of allUiSources(UI_SOURCE_DIR)) {
      const source = readFileSync(file, 'utf8');
      expect({ file, hit: /innerHTML|dangerouslySetInnerHTML/.test(source) }).toEqual({ file, hit: false });
    }
  });

  test('sends the token and CSRF headers through the one API helper', () => {
    const api = readFileSync(path.join(UI_SOURCE_DIR, 'src/lib/api.ts'), 'utf8');
    expect(api).toContain("'X-LazyBro-Token'");
    expect(api).toContain("headers['X-LazyBro-CSRF'] = '1'");
    expect(api).toContain('localApiToken');
  });

  test('reads the desktop bridge only through window.__TAURI__ and the three commands', () => {
    const desktop = readFileSync(path.join(UI_SOURCE_DIR, 'src/lib/desktop.ts'), 'utf8');
    expect(desktop).toContain('window.__TAURI__?.core?.invoke');
    expect(desktop).toContain("'pick_folder'");
    expect(desktop).toContain("'get_update'");
    expect(desktop).toContain("'install_update'");
  });
});

describe('LazyBro UI — built flows and copy', () => {
  test('first run: name, invite and a folder step after connecting', () => {
    for (const text of [
      'Set up in 3 steps',
      'Paste the invite your friend sent you',
      'It starts with lb1.',
      "Add your name first, so your friend knows it's you.",
      'Choose a folder',
      'You’ll pick the folder to share right after you connect.',
      'About LazyBro & quit',
      '/api/pair',
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('value="LazyBro"');
  });

  test('guided onboarding: four steps, finishes through the config and autostart APIs', () => {
    for (const text of [
      'Choose the folder',
      'Start LazyBro when I log in',
      'Limit the speed (optional)',
      'You’re all set',
      'onboardingDone',
      'prompted',
      '/api/autostart',
    ]) {
      expect(html).toContain(text);
    }
  });

  test('status header: connection, usage, live activity, check-in and sync alerts', () => {
    for (const text of [
      "You’re lending",
      'used — over the limit',
      'Waiting to reconnect',
      "Can't reach ",
      'Last check-in: ',
      'Downloading a backup from ',
      'Removing an old backup…',
      'Receiving ',
      'Keep LazyBro open until it finishes.',
      'This disk is full',
      'Your disk has less free space than you promised to lend',
      'your stored copies are kept until you disconnect',
      'need more space than you agreed to lend',
      '/api/sync',
      'Retry now',
      'Shared space used',
      'Download progress',
    ]) {
      expect(html).toContain(text);
    }
  });

  test('polls the agent every second while busy and every five seconds otherwise', () => {
    const live = readFileSync(path.join(UI_SOURCE_DIR, 'src/lib/live.ts'), 'utf8');
    expect(live).toContain('POLL_BUSY_MS = 1000');
    expect(live).toContain('POLL_IDLE_MS = 5000');
    expect(live).toContain("'focus'");
    expect(live).toContain("'visibilitychange'");
  });

  test('settings: folder suggestions, typed path, copy, speed presets, name, disconnect', () => {
    for (const text of [
      '/api/folders',
      'Folder',
      'Copy folder path',
      'Changing folders is locked while backups are stored here. Disconnect first',
      'Transfer speed',
      'Unlimited',
      '1 MB/s',
      '5 MB/s',
      '10 MB/s',
      '25 MB/s',
      '50 MB/s',
      'Custom limit in MB/s',
      'Enter a speed between ',
      'Change name',
      'Disconnect from ',
      'Are you sure? This can’t be undone without a new invite.',
      '/api/unpair',
      'Disconnected. You can connect again with a new invite.',
    ]) {
      expect(html).toContain(text);
    }
  });

  test('about: version, update state, log path, quit with confirmation', () => {
    for (const text of [
      'Version ',
      'You’re up to date.',
      'Log file (for errors):',
      'Quit LazyBro',
      "Quit LazyBro? Your friend's backups stop arriving until you open LazyBro again.",
      'Closing this browser tab does not stop LazyBro. Quit it here to stop it.',
      'Closing this window does not stop LazyBro — it keeps running in your tray.',
      '/api/quit',
      'LazyBro stopped. Open it again from the app to restart.',
    ]) {
      expect(html).toContain(text);
    }
  });

  test('update notices: desktop install with confirm, browser download link', () => {
    expect(html).toContain('Install update');
    expect(html).toContain('Browse…');
    expect(html).toContain('Download version');
  });

  test('the unfinished hidden "Your folder backup" form is gone', () => {
    expect(html).not.toContain('Your folder backup');
    expect(html).not.toContain('runBackup');
  });

  test('uses the local storage key for the remembered section, behind try/catch', () => {
    const sections = readFileSync(path.join(UI_SOURCE_DIR, 'src/sections.ts'), 'utf8');
    expect(sections).toContain("'lazybro.tab'");
    expect(sections).toMatch(/try \{[\s\S]*?getItem[\s\S]*?\} catch/);
    expect(sections).toMatch(/try \{[\s\S]*?setItem[\s\S]*?\} catch/);
  });

  test('exposes sections as accessible tabs and switches as role=switch (source)', () => {
    const components = ['components/Shell.tsx', 'components/primitives.tsx'].map((f) =>
      readFileSync(path.join(UI_SOURCE_DIR, 'src', f), 'utf8')
    );
    const all = components.join('\n');
    expect(all).toContain('role="tablist"');
    expect(all).toContain('role="tab"');
    expect(all).toContain('role="tabpanel"');
    expect(all).toContain('role="switch"');
    expect(all).toContain('role="progressbar"');
    expect(all).toContain('aria-selected');
  });

  test('responsive layout: sidebar from 768px, container queries for the cards', () => {
    expect(html).toContain('@media (min-width:48rem)');
    expect(html).toContain('@container (min-width:42rem)');
  });

  test('dark mode follows prefers-color-scheme', () => {
    expect(html).toContain('prefers-color-scheme:dark');
  });
});
