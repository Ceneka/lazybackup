import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { useMigratedTestDb } from '@/lib/db/test-db';
import { backupConfigs, backupHistory, settings } from '@/lib/db/schema';
import { buildRestoreSnapshot } from './restore-snapshot';

process.env.NEXT_RUNTIME = 'nodejs';

const testDb = await useMigratedTestDb(mock);
const { db } = testDb;

const { applyDestinationRetention } = await import('./retention-apply');
const { previewRetention } = await import('./retention-preview');
const { loadVersionFolderStates } = await import('./version-folders');
const { clearTimezoneCache, TIMEZONE_SETTING_KEY } = await import('@/lib/settings/timezone');

type Config = typeof backupConfigs.$inferSelect;

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-retention-tz-'));
  await db.delete(backupHistory);
  await db.delete(backupConfigs);
  await db.delete(settings);
  clearTimezoneCache();
});

afterEach(async () => {
  clearTimezoneCache();
  await fs.rm(root, { recursive: true, force: true });
});

afterAll(async () => {
  clearTimezoneCache();
  await testDb.close();
});

async function setTimezone(timeZone: string): Promise<void> {
  await db.insert(settings).values({
    id: TIMEZONE_SETTING_KEY,
    key: TIMEZONE_SETTING_KEY,
    value: timeZone,
  });
  clearTimezoneCache();
}

async function makeConfig(overrides: Partial<typeof backupConfigs.$inferInsert> = {}) {
  const [config] = await db
    .insert(backupConfigs)
    .values({
      id: 'cfg-tz',
      name: 'Site',
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: path.join(root, 'src'),
      destinationKind: 'local',
      destinationPath: path.join(root, 'dest'),
      schedule: '0 2 * * *',
      enableVersioning: true,
      versionRetentionMode: 'count',
      versionsToKeep: 2,
      ...overrides,
    })
    .returning();
  return config!;
}

type RunValues = Partial<typeof backupHistory.$inferInsert>;

async function addFolder(
  config: Config,
  name: string,
  startedAt: string,
  options: { history?: boolean; values?: RunValues } = {}
) {
  const dir = path.join(config.destinationPath, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'data.txt'), name);
  if (options.history !== false) {
    await db.insert(backupHistory).values({
      id: name,
      configId: config.id,
      startTime: new Date(startedAt),
      endTime: new Date(startedAt),
      status: 'success',
      versionPath: dir,
      artifactPath: dir,
      configSnapshot: JSON.stringify(buildRestoreSnapshot(config)),
      ...options.values,
    });
  }
  return dir;
}

async function apply(config: Config, current: string, historyId: string) {
  return applyDestinationRetention({
    config,
    localDestination: current,
    artifactPath: current,
    historyId,
  });
}

describe('retention ordering by real start time', () => {
  test('count: moving UTC -> America/Los_Angeles keeps the newest real versions', async () => {
    const config = await makeConfig({ versionsToKeep: 2 });
    await setTimezone('America/Los_Angeles');
    await addFolder(config, '2026-12-13_02-30-00', '2026-12-13T02:30:00Z');
    await addFolder(config, '2026-12-13_03-30-00', '2026-12-13T03:30:00Z');
    // Written after moving west: the local name looks older than both above.
    await addFolder(config, '2026-12-12_20-30-00', '2026-12-13T04:30:00Z');
    const current = await addFolder(
      config,
      '2026-12-12_21-30-00',
      '2026-12-13T05:30:00Z'
    );

    const preview = await previewRetention(config);
    expect(preview.items.filter((item) => item.keep).map((item) => item.name).sort()).toEqual(
      ['2026-12-12_20-30-00', '2026-12-12_21-30-00'].sort()
    );
    expect(preview.items.filter((item) => !item.keep).map((item) => item.name).sort()).toEqual(
      ['2026-12-13_02-30-00', '2026-12-13_03-30-00'].sort()
    );

    await apply(config, current, '2026-12-12_21-30-00');
    expect((await fs.readdir(config.destinationPath)).sort()).toEqual(
      ['2026-12-12_20-30-00', '2026-12-12_21-30-00'].sort()
    );
  });

  test('a folder that reuses the name of a deleted version keeps its own time', async () => {
    const config = await makeConfig();
    const name = '2026-12-13_02-30-00';
    await addFolder(config, name, '2026-12-13T10:30:00Z');
    await addFolder(config, name, '2026-12-13T02:30:00Z', {
      values: { id: 'deleted-run', artifactRemoved: true, versionPath: null },
    });
    const { folderTimes } = await loadVersionFolderStates(config);
    expect(folderTimes.get(name)).toBe(Date.parse('2026-12-13T10:30:00Z'));
  });

  test('gfs: moving UTC -> America/Los_Angeles buckets by the real instant', async () => {
    const config = await makeConfig({
      versionRetentionMode: 'gfs',
      versionsToKeep: null,
      gfsKeepDaily: 1,
      gfsKeepWeekly: 0,
      gfsKeepMonthly: 0,
    });
    await setTimezone('America/Los_Angeles');
    // All three are Dec 12 in Los Angeles; only the UTC-named ones say Dec 13.
    await addFolder(config, '2026-12-13_02-30-00', '2026-12-13T02:30:00Z');
    await addFolder(config, '2026-12-12_19-30-00', '2026-12-13T03:30:00Z');
    const current = await addFolder(
      config,
      '2026-12-12_20-30-00',
      '2026-12-13T04:30:00Z'
    );

    const preview = await previewRetention(config);
    expect(preview.items.filter((item) => item.keep).map((item) => item.name)).toEqual([
      '2026-12-12_20-30-00',
    ]);
    expect(preview.items.filter((item) => !item.keep).map((item) => item.name).sort()).toEqual(
      ['2026-12-13_02-30-00', '2026-12-12_19-30-00'].sort()
    );

    await apply(config, current, '2026-12-12_20-30-00');
    expect(await fs.readdir(config.destinationPath)).toEqual(['2026-12-12_20-30-00']);
  });

  test('gfs: moving east buckets by the real instant in the current timezone', async () => {
    const config = await makeConfig({
      versionRetentionMode: 'gfs',
      versionsToKeep: null,
      gfsKeepDaily: 2,
      gfsKeepWeekly: 0,
      gfsKeepMonthly: 0,
    });
    await setTimezone('Pacific/Auckland');
    // Both are Dec 14 in Auckland; the UTC name says Dec 13.
    await addFolder(config, '2026-12-13_20-00-00', '2026-12-13T20:00:00Z');
    const current = await addFolder(
      config,
      '2026-12-14_10-00-00',
      '2026-12-13T21:00:00Z'
    );

    const preview = await previewRetention(config);
    expect(preview.items.filter((item) => item.keep).map((item) => item.name)).toEqual([
      '2026-12-14_10-00-00',
    ]);
    expect(preview.deleteCount).toBe(1);

    await apply(config, current, '2026-12-14_10-00-00');
    expect(await fs.readdir(config.destinationPath)).toEqual(['2026-12-14_10-00-00']);
  });

  test('mixed folders with and without history rows use one consistent ordering', async () => {
    const config = await makeConfig({ versionsToKeep: 2 });
    await setTimezone('America/Los_Angeles');
    // No row: its name is read in the current timezone (10:30Z).
    await addFolder(config, '2026-12-13_02-30-00', '2026-12-13T00:00:00Z', {
      history: false,
    });
    // Row: written in UTC before the move, so its real instant is 03:00Z.
    await addFolder(config, '2026-12-13_03-00-00', '2026-12-13T03:00:00Z');
    const current = await addFolder(
      config,
      '2026-12-13_03-00-01',
      '2026-12-13T11:00:00Z'
    );

    const preview = await previewRetention(config);
    expect(preview.items.map((item) => item.name)).toEqual([
      '2026-12-13_03-00-01',
      '2026-12-13_02-30-00',
      '2026-12-13_03-00-00',
    ]);
    expect(preview.items.filter((item) => !item.keep).map((item) => item.name)).toEqual([
      '2026-12-13_03-00-00',
    ]);

    await apply(config, current, '2026-12-13_03-00-01');
    expect((await fs.readdir(config.destinationPath)).sort()).toEqual([
      '2026-12-13_02-30-00',
      '2026-12-13_03-00-01',
    ]);
  });

  test('uploadSkipped reuses an older folder: the folder keeps its writer instant', async () => {
    const config = await makeConfig({ versionsToKeep: 1 });
    await setTimezone('America/Los_Angeles');
    const oldFolder = await addFolder(config, '2026-12-13_03-00-00', '2026-12-13T03:00:00Z', {
      history: false,
    });
    const olderName = path.basename(oldFolder);
    await db.insert(backupHistory).values({
      id: 'legacy-writer',
      configId: config.id,
      startTime: new Date('2026-12-13T03:00:00Z'),
      endTime: new Date('2026-12-13T03:00:00Z'),
      status: 'success',
      // Rows older than version_path: the folder comes from artifact_path.
      versionPath: null,
      artifactPath: oldFolder,
      configSnapshot: JSON.stringify(buildRestoreSnapshot(config)),
    });
    await addFolder(config, '2026-12-13_01-30-00', '2026-12-13T09:00:00Z');
    await db.insert(backupHistory).values({
      id: 'skip-row',
      configId: config.id,
      startTime: new Date('2026-12-13T10:00:00Z'),
      endTime: new Date('2026-12-13T10:00:00Z'),
      status: 'success',
      uploadSkipped: true,
      // The skip run allocated a fresh prefix but points at the old folder.
      versionPath: path.join(config.destinationPath, '2026-12-13_04-00-00'),
      artifactPath: oldFolder,
      configSnapshot: JSON.stringify(buildRestoreSnapshot(config)),
    });

    const states = await loadVersionFolderStates(config);
    expect(states.folderTimes.get(olderName)).toBe(Date.parse('2026-12-13T03:00:00Z'));

    const preview = await previewRetention(config);
    expect(preview.items.find((item) => item.name === '2026-12-13_01-30-00')?.keep).toBe(true);
    expect(preview.items.find((item) => item.name === olderName)?.keep).toBe(false);

    const current = path.join(config.destinationPath, '2026-12-13_01-30-00');
    await applyDestinationRetention({
      config,
      localDestination: current,
      artifactPath: current,
      uploadSkipped: true,
      historyId: 'skip-row',
    });
    expect(await fs.readdir(config.destinationPath)).toEqual(['2026-12-13_01-30-00']);
  });

  test('DST fall-back: moving west across the repeated hour orders by real time', async () => {
    const config = await makeConfig({ versionsToKeep: 1 });
    await setTimezone('America/New_York');
    // 2026-11-01: US DST ends at 02:00 EDT (06:00Z).
    await addFolder(config, '2026-11-01_05-30-00', '2026-11-01T05:30:00Z');
    await addFolder(config, '2026-11-01_01-30-00', '2026-11-01T06:30:00Z');
    const current = await addFolder(
      config,
      '2026-11-01_02-30-00',
      '2026-11-01T07:30:00Z'
    );

    const preview = await previewRetention(config);
    expect(preview.items.filter((item) => item.keep).map((item) => item.name)).toEqual([
      '2026-11-01_02-30-00',
    ]);

    await apply(config, current, '2026-11-01_02-30-00');
    expect(await fs.readdir(config.destinationPath)).toEqual(['2026-11-01_02-30-00']);
  });
});
