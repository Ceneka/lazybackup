import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { getUpdate, installUpdate, isDesktopApp, openTextFile, pickFolder } from './desktop';

type Call = { command: string; args?: Record<string, unknown> };
let calls: Call[] = [];
let answers: Record<string, unknown> = {};
let hadWindow = false;
const previousWindow = (globalThis as { window?: unknown }).window;

beforeEach(() => {
  calls = [];
  answers = {};
  hadWindow = 'window' in globalThis;
});

afterEach(() => {
  if (hadWindow) (globalThis as { window?: unknown }).window = previousWindow;
  else delete (globalThis as { window?: unknown }).window;
});

function withTauri(): void {
  (globalThis as { window?: unknown }).window = {
    __TAURI__: {
      core: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          calls.push({ command, args });
          return answers[command];
        },
      },
    },
  };
}

describe('desktop bridge outside the desktop app', () => {
  test('reports no desktop and every helper stays quiet', async () => {
    expect(isDesktopApp()).toBe(false);
    expect(await pickFolder('/home')).toBeNull();
    expect(await getUpdate()).toBeNull();
    await expect(openTextFile()).rejects.toThrow(/file picker/);
  });
});

describe('desktop bridge inside the Tauri shell', () => {
  test('pickFolder passes the default path and returns the chosen folder', async () => {
    withTauri();
    expect(isDesktopApp()).toBe(true);
    answers.pick_folder = '/mnt/disk/share';
    expect(await pickFolder('/home/me')).toBe('/mnt/disk/share');
    expect(calls).toEqual([{ command: 'pick_folder', args: { defaultPath: '/home/me' } }]);
  });

  test('a cancelled dialog gives null', async () => {
    withTauri();
    answers.pick_folder = null;
    expect(await pickFolder('/home/me')).toBeNull();
  });

  test('openTextFile asks the shell for the chosen key file text, or null when cancelled', async () => {
    withTauri();
    answers.open_text_file = '-----BEGIN AGE ENCRYPTED FILE-----';
    expect(await openTextFile()).toBe('-----BEGIN AGE ENCRYPTED FILE-----');
    expect(calls.at(-1)).toEqual({ command: 'open_text_file', args: undefined });
    answers.open_text_file = null;
    expect(await openTextFile()).toBeNull();
  });

  test('getUpdate normalises the updater answer', async () => {
    withTauri();
    answers.get_update = { available: true, version: '0.6.0', current: '0.5.2' };
    expect(await getUpdate()).toEqual({ available: true, version: '0.6.0', current: '0.5.2' });
    answers.get_update = { available: 'yes' };
    expect(await getUpdate()).toEqual({ available: false, version: null, current: null });
  });

  test('installUpdate invokes the install command', async () => {
    withTauri();
    await installUpdate();
    expect(calls.map((c) => c.command)).toEqual(['install_update']);
  });
});
