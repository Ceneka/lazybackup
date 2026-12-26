import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { selectFilesToDelete, isBackupArtifactFileName } from './file-retention';
import { useMigratedTestDb } from '@/lib/db/test-db';
import type { RetentionPreviewConfig } from './retention-preview';
import {
  cleanupLocalVersionDirs,
  selectVersionDirNamesToDeleteByPolicy,
} from './version-dirs';

const testDb = await useMigratedTestDb(mock);
afterAll(() => testDb.close());

const { previewRetention } = await import('./retention-preview');

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-retention-preview-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function makeVersionDirs(names: string[]): Promise<void> {
  for (const name of names) {
    await fs.mkdir(path.join(root, name));
  }
}

function versionConfig(overrides: Partial<RetentionPreviewConfig> = {}): RetentionPreviewConfig {
  return {
    id: 'cfg-1',
    destinationKind: 'local',
    destinationPath: root,
    enableVersioning: true,
    versionRetentionMode: 'count',
    versionsToKeep: 2,
    gfsKeepDaily: 7,
    gfsKeepWeekly: 4,
    gfsKeepMonthly: 12,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMaxAgeUnit: 'days',
    retentionMinKeep: 5,
    ...overrides,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

describe('previewRetention (local destination)', () => {
  test('count mode: delete set matches what retention would delete', async () => {
    const names = [
      '2026-01-01_00-00-00',
      '2026-01-02_00-00-00',
      '2026-01-03_00-00-00',
      '2026-01-04_00-00-00',
      'notes.txt',
    ];
    await makeVersionDirs(names.slice(0, 4));
    await fs.writeFile(path.join(root, 'notes.txt'), 'not a version');

    const preview = await previewRetention(versionConfig({ versionsToKeep: 2 }), {
      timeZone: 'UTC',
    });

    expect(preview.supported).toBe(true);
    expect(preview.mode).toBe('count');
    expect(preview.destinationKind).toBe('local');
    expect(preview.timeZone).toBe('UTC');
    expect(preview.items.filter((item) => !item.keep).map((item) => item.name)).toEqual(
      selectVersionDirNamesToDeleteByPolicy(names.slice(0, 4), 2)
    );
    expect(preview.deleteCount).toBe(2);
    expect(preview.keepCount).toBe(2);
    expect(preview.items[0]!.reasons).toEqual(['within newest 2']);
    expect(preview.truncated).toBe(false);

    // Read-only: the preview never touches the folders.
    expect((await fs.readdir(root)).sort()).toEqual(
      ['2026-01-01_00-00-00', '2026-01-02_00-00-00', '2026-01-03_00-00-00', '2026-01-04_00-00-00', 'notes.txt'].sort()
    );

    // Parity: the real cleanup (what applyDestinationRetention runs) removes
    // exactly the set the preview flagged as `keep: false`.
    const deleted = (await cleanupLocalVersionDirs(root, 2)).removed.map((entry) => path.basename(entry));
    expect(deleted.sort()).toEqual(
      preview.items.filter((item) => !item.keep).map((item) => item.name).sort()
    );
    expect((await fs.readdir(root)).sort()).toEqual(
      [
        ...preview.items.filter((item) => item.keep).map((item) => item.name),
        'notes.txt',
      ].sort()
    );
  });

  test('gfs mode: delete set and reasons match the smart selection', async () => {
    const names = [
      '2026-12-06_10-00-00',
      '2026-12-07_10-00-00',
      '2026-12-08_10-00-00',
      '2026-12-09_10-00-00',
      '2026-12-10_10-00-00',
      '2026-12-11_10-00-00',
      '2026-12-12_10-00-00',
      '2026-12-13_10-00-00',
    ];
    await makeVersionDirs(names);

    const policy = { mode: 'gfs' as const, keepDaily: 2, keepWeekly: 1, keepMonthly: 1 };
    const preview = await previewRetention(
      versionConfig({
        versionRetentionMode: 'gfs',
        gfsKeepDaily: 2,
        gfsKeepWeekly: 1,
        gfsKeepMonthly: 1,
      }),
      { timeZone: 'America/Argentina/Buenos_Aires' }
    );

    expect(preview.mode).toBe('gfs');
    expect(preview.timeZone).toBe('America/Argentina/Buenos_Aires');
    expect(preview.items.filter((item) => !item.keep).map((item) => item.name)).toEqual(
      selectVersionDirNamesToDeleteByPolicy(names, policy, {
        timeZone: 'America/Argentina/Buenos_Aires',
      })
    );
    expect(preview.items.find((item) => item.name === '2026-12-13_10-00-00')!.reasons).toContain(
      'newest'
    );
    expect(preview.items.find((item) => item.name === '2026-12-12_10-00-00')!.reasons).toContain(
      'daily 2026-12-12'
    );
    expect(preview.keepCount + preview.deleteCount).toBe(names.length);

    // Parity with the cleanup pass for the same policy and timezone.
    const deleted = (
      await cleanupLocalVersionDirs(root, { mode: 'gfs', ...policy }, {
        timeZone: 'America/Argentina/Buenos_Aires',
      })
    ).removed.map((entry) => path.basename(entry));
    expect(deleted.sort()).toEqual(
      preview.items.filter((item) => !item.keep).map((item) => item.name).sort()
    );
  });

  test('file retention: lists archives only and matches the age-based selection', async () => {
    const nowMs = Date.now();
    const entries = [
      { name: 'app-2026.tar.gz', ageDays: 90 },
      { name: 'app-2026.sql.gz', ageDays: 45 },
      { name: 'vol.tar.gz', ageDays: 2 },
      { name: 'readme.txt', ageDays: 120 },
    ];
    for (const entry of entries) {
      const filePath = path.join(root, entry.name);
      await fs.writeFile(filePath, 'x');
      const mtime = new Date(nowMs - entry.ageDays * DAY_MS);
      await fs.utimes(filePath, mtime, mtime);
    }

    const preview = await previewRetention(
      versionConfig({
        enableVersioning: false,
        enableFileRetention: true,
        retentionMaxAge: 30,
        retentionMaxAgeUnit: 'days',
        retentionMinKeep: 1,
      }),
      { timeZone: 'UTC' }
    );

    const artifacts = (
      await fs.readdir(root, { withFileTypes: true })
    )
      .filter((entry) => entry.isFile() && isBackupArtifactFileName(entry.name))
      .map((entry) => entry.name);
    expect(preview.mode).toBe('files');
    expect(preview.items.map((item) => item.name).sort()).toEqual(artifacts.sort());
    expect(preview.items.filter((item) => !item.keep).map((item) => item.name).sort()).toEqual(
      selectFilesToDelete(
        await Promise.all(
          artifacts.map(async (name) => ({
            name,
            mtimeMs: (await fs.stat(path.join(root, name))).mtimeMs,
          }))
        ),
        { maxAge: 30, unit: 'days', minKeep: 1 }
      ).sort()
    );
    expect(preview.deleteCount).toBe(2);
    expect(preview.items.find((item) => item.name === 'vol.tar.gz')!.reasons).toEqual([
      'within newest 1',
    ]);
    // `date` is the file mtime for age-based retention.
    expect(preview.items[0]!.date).not.toBeNull();
  });

  test('nothing configured: mode none explains that nothing would be deleted', async () => {
    const preview = await previewRetention(
      versionConfig({
        enableVersioning: false,
        enableFileRetention: false,
        versionsToKeep: null,
      }),
      { timeZone: 'UTC' }
    );

    expect(preview.supported).toBe(true);
    expect(preview.mode).toBe('none');
    expect(preview.items).toEqual([]);
    expect(preview.reason).toMatch(/no retention policy/i);
  });

  test('a missing destination directory warns instead of failing', async () => {
    const preview = await previewRetention(
      versionConfig({ destinationPath: path.join(root, 'not-created-yet') }),
      { timeZone: 'UTC' }
    );

    expect(preview.supported).toBe(true);
    expect(preview.deleteCount).toBe(0);
    expect(preview.warnings.join(' ')).toMatch(/does not exist/i);
  });

  test('unsupported destination endpoints return supported:false with a reason', async () => {
    const preview = await previewRetention(
      versionConfig({ destinationKind: 'server', destinationServer: null }),
      { timeZone: 'UTC' }
    );

    expect(preview.supported).toBe(false);
    expect(preview.mode).toBeNull();
    expect(preview.reason).toMatch(/server/i);

    const s3 = await previewRetention(
      versionConfig({ destinationKind: 's3', destinationS3ProfileConfig: null }),
      { timeZone: 'UTC' }
    );
    expect(s3.supported).toBe(false);
    expect(s3.reason).toMatch(/S3/i);
  });

  test('caps items at 2000 while totals stay exact', async () => {
    const names = Array.from({ length: 2005 }, (_, index) => {
      const day = String((index % 28) + 1).padStart(2, '0');
      const hour = String(Math.floor(index / 28)).padStart(2, '0');
      return `2026-01-${day}_${hour}-00-00`;
    });
    await makeVersionDirs(names);

    const preview = await previewRetention(versionConfig({ versionsToKeep: 1 }), {
      timeZone: 'UTC',
    });

    expect(preview.items).toHaveLength(2000);
    expect(preview.truncated).toBe(true);
    expect(preview.keepCount).toBe(1);
    expect(preview.deleteCount).toBe(2004);
  });
});
