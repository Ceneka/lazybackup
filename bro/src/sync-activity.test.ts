import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { BroConfig } from './config';
import { closeDb } from './db';
import {
  getSyncStatus,
  resetSyncActivity,
  setSyncActivityProgress,
  withSyncActivity,
} from './sync';

let dir = '';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-activity-'));
});

afterEach(async () => {
  resetSyncActivity();
  closeDb();
  await fs.rm(dir, { recursive: true, force: true });
});

function cfg(): BroConfig {
  return {
    dataDir: dir,
    shareDir: path.join(dir, 'share'),
    quotaBytes: 0,
  } as BroConfig;
}

describe('sync activity', () => {
  test('starts idle', () => {
    expect(getSyncStatus(cfg()).activity).toEqual({ kind: 'idle' });
  });

  test('shows the activity while the work runs, with its key and progress', async () => {
    let seen: unknown = null;
    await withSyncActivity(
      { kind: 'downloading', key: 'docs/2026.tar.gz.age', bytesDone: 0, bytesTotal: 10 },
      async () => {
        setSyncActivityProgress(4, 10);
        seen = getSyncStatus(cfg()).activity;
      }
    );
    expect(seen).toEqual({
      kind: 'downloading',
      key: 'docs/2026.tar.gz.age',
      bytesDone: 4,
      bytesTotal: 10,
    });
  });

  test('puts the previous activity back when the work succeeds', async () => {
    await withSyncActivity({ kind: 'checking' }, async () => {
      await withSyncActivity({ kind: 'deleting', key: 'old' }, async () => {});
      expect(getSyncStatus(cfg()).activity).toEqual({ kind: 'checking' });
    });
    expect(getSyncStatus(cfg()).activity).toEqual({ kind: 'idle' });
  });

  test('resets to the previous activity even when the transfer fails', async () => {
    await withSyncActivity({ kind: 'checking' }, async () => {
      await expect(
        withSyncActivity({ kind: 'downloading', key: 'broken', bytesDone: 0, bytesTotal: 9 }, async () => {
          throw new Error('connection reset');
        })
      ).rejects.toThrow('connection reset');
      expect(getSyncStatus(cfg()).activity).toEqual({ kind: 'checking' });
    });
    expect(getSyncStatus(cfg()).activity).toEqual({ kind: 'idle' });
  });

  test('progress is only recorded while a download is in flight', async () => {
    setSyncActivityProgress(5, 10);
    expect(getSyncStatus(cfg()).activity).toEqual({ kind: 'idle' });

    await withSyncActivity({ kind: 'deleting', key: 'x' }, async () => {
      setSyncActivityProgress(5, 10);
      expect(getSyncStatus(cfg()).activity).toEqual({ kind: 'deleting', key: 'x' });
    });
  });

  test('resetSyncActivity clears an activity left behind by a finished pass', async () => {
    await withSyncActivity({ kind: 'uploading', key: 'restore' }, async () => {
      resetSyncActivity();
      expect(getSyncStatus(cfg()).activity).toEqual({ kind: 'idle' });
    });
  });

  test('status hands out a copy, so callers cannot change the live activity', () => {
    const status = getSyncStatus(cfg());
    (status.activity as { kind: string }).kind = 'deleting';
    expect(getSyncStatus(cfg()).activity).toEqual({ kind: 'idle' });
  });
});
