import { describe, expect, test } from 'bun:test';
import { isBusy, updateView } from './live';
import type { BroStatus } from './types';

function status(kind: 'idle' | 'downloading', update?: BroStatus['update']): BroStatus {
  return {
    version: '0.5.2',
    logPath: '',
    config: {} as BroStatus['config'],
    sync: { activity: { kind } } as BroStatus['sync'],
    objects: [],
    autostart: { supported: false, enabled: false, path: null, hint: '' },
    desktop: false,
    diskFreeBytes: null,
    update,
  };
}

describe('busy detection drives the poll cadence', () => {
  test('anything but idle is busy', () => {
    expect(isBusy(status('downloading'))).toBe(true);
    expect(isBusy(status('idle'))).toBe(false);
    expect(isBusy(null)).toBe(false);
  });
});

describe('updateView', () => {
  test('no update source answered yet: nothing shown, not "up to date"', () => {
    expect(updateView(status('idle'), null, false)).toEqual({
      available: false,
      latest: null,
      inApp: false,
      downloadUrl: null,
      checked: false,
    });
  });

  test('an agent update offers a download link in the browser', () => {
    const view = updateView(
      status('idle', { current: '0.5.2', latest: '0.6.0', available: true, checkedAt: null, downloadUrl: 'https://example.invalid/r' }),
      null,
      false
    );
    expect(view).toMatchObject({ available: true, latest: '0.6.0', inApp: false, downloadUrl: 'https://example.invalid/r' });
  });

  test('the desktop updater wins for the version and installs in place', () => {
    const view = updateView(
      status('idle', { current: '0.5.2', latest: '0.5.9', available: false, checkedAt: null, downloadUrl: null }),
      { available: true, version: '0.6.0', current: '0.5.2' },
      true
    );
    expect(view).toMatchObject({ available: true, latest: '0.6.0', inApp: true, checked: true });
  });

  test('up to date when a source answered without an update', () => {
    const view = updateView(
      status('idle', { current: '0.5.2', latest: '0.5.2', available: false, checkedAt: null, downloadUrl: null }),
      null,
      false
    );
    expect(view.available).toBe(false);
    expect(view.checked).toBe(true);
  });
});
