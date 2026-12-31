import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { eq } from 'drizzle-orm';
import { useMigratedTestDb } from '@/lib/db/test-db';
import { backupConfigs, backupHistory, s3Profiles } from '@/lib/db/schema';
import { buildRestoreSnapshot } from './restore-snapshot';

process.env.NEXT_RUNTIME = 'nodejs';
const previousAllowPrivate = process.env.ALLOW_PRIVATE_S3_ENDPOINTS;
process.env.ALLOW_PRIVATE_S3_ENDPOINTS = 'true';

const testDb = await useMigratedTestDb(mock);
const { db } = testDb;

const { applyDestinationRetention } = await import('./retention-apply');
const { previewRetention } = await import('./retention-preview');
const { incompleteVersionNames } = await import('./version-folders');
const { findLocalLinkDest } = await import('./version-dirs');
const {
  ARTIFACT_PARTLY_REMOVED,
  ARTIFACT_REMOVED_BY_VERSION_RETENTION,
  markArtifactsRemoved,
  markSupersededArtifacts,
} = await import('./artifact-retention');
const { deleteHistoryEntry } = await import('./delete-history');

type Config = typeof backupConfigs.$inferSelect;
type Status = 'running' | 'success' | 'failed';

/** Small S3 stand-in: enough of ListObjectsV2 and DeleteObjects for retention. */
const objects = new Set<string>();
let refuse: (key: string) => boolean = () => false;
const s3 = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    const url = new URL(request.url);
    const xml = (body: string) =>
      new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
        headers: { 'content-type': 'application/xml' },
      });
    if (request.method === 'POST' && url.searchParams.has('delete')) {
      const keys = [...(await request.text()).matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]!);
      const errors = keys.filter(refuse);
      for (const key of keys) if (!errors.includes(key)) objects.delete(key);
      return xml(
        `<DeleteResult>${errors
          .map((key) => `<Error><Key>${key}</Key><Code>AccessDenied</Code></Error>`)
          .join('')}</DeleteResult>`
      );
    }
    const prefix = url.searchParams.get('prefix') ?? '';
    const delimiter = url.searchParams.get('delimiter');
    const contents: string[] = [];
    const prefixes = new Set<string>();
    for (const key of [...objects].sort()) {
      if (!key.startsWith(prefix)) continue;
      const slash = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      if (slash >= 0) prefixes.add(key.slice(0, slash + 1));
      else contents.push(key);
    }
    return xml(
      `<ListBucketResult><IsTruncated>false</IsTruncated>${contents
        .map(
          (key) =>
            `<Contents><Key>${key}</Key><Size>1</Size><LastModified>2020-01-01T00:00:00.000Z</LastModified></Contents>`
        )
        .join('')}${[...prefixes]
        .map((value) => `<CommonPrefixes><Prefix>${value}</Prefix></CommonPrefixes>`)
        .join('')}</ListBucketResult>`
    );
  },
});
const profile = {
  endpoint: `http://127.0.0.1:${s3.port}`,
  region: 'us-east-1',
  bucket: 'bucket',
  accessKeyId: 'access',
  secretAccessKey: 'secret',
  forcePathStyle: true,
  allowPrivateEndpoint: true,
};

let root: string;
let clock = Date.UTC(2026, 0, 1);

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-version-states-'));
  objects.clear();
  refuse = () => false;
  await db.delete(backupHistory);
  await db.delete(backupConfigs);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

afterAll(async () => {
  if (previousAllowPrivate === undefined) delete process.env.ALLOW_PRIVATE_S3_ENDPOINTS;
  else process.env.ALLOW_PRIVATE_S3_ENDPOINTS = previousAllowPrivate;
  s3.stop(true);
  await testDb.close();
});

async function makeConfig(overrides: Partial<typeof backupConfigs.$inferInsert> = {}) {
  const [config] = await db
    .insert(backupConfigs)
    .values({
      id: 'cfg',
      name: 'Site',
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: path.join(root, 'src'),
      destinationKind: 'local',
      destinationPath: path.join(root, 'dest'),
      schedule: '0 2 * * *',
      enableVersioning: true,
      versionsToKeep: 2,
      ...overrides,
    })
    .returning();
  return config!;
}

async function addRun(
  config: Config,
  id: string,
  status: Status,
  values: Partial<typeof backupHistory.$inferInsert> = {}
) {
  await db.insert(backupHistory).values({
    id,
    configId: config.id,
    startTime: new Date((clock += 60_000)),
    status,
    configSnapshot: JSON.stringify(buildRestoreSnapshot(config)),
    ...values,
  });
}

/** A version folder plus the history row of the run that made it. */
async function addVersion(config: Config, name: string, status: Status | null) {
  const dir = path.join(config.destinationPath, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'data.txt'), name);
  if (status) {
    // A folder's real write instant matches its name when the zone did not
    // change: 2026-01-02_02-00-00 was written at 2026-01-02T02:00:00Z.
    const startedAt = new Date(
      `${name.slice(0, 10)}T${name.slice(11, 13)}:${name.slice(14, 16)}:${name.slice(17, 19)}Z`
    );
    await addRun(config, name, status, {
      startTime: startedAt,
      versionPath: dir,
      artifactPath: status === 'success' ? dir : null,
    });
  }
  return dir;
}

async function historyRow(id: string) {
  return (await db.query.backupHistory.findFirst({ where: eq(backupHistory.id, id) }))!;
}

const DAYS = [1, 2, 3, 4, 5, 6].map((day) => `2026-01-0${day}_02-00-00`);

describe('incomplete version folders and retention', () => {
  for (const policy of [
    { versionRetentionMode: 'count' as const, versionsToKeep: 2 },
    {
      versionRetentionMode: 'gfs' as const,
      versionsToKeep: null,
      gfsKeepDaily: 2,
      gfsKeepWeekly: 0,
      gfsKeepMonthly: 0,
    },
  ]) {
    test(`${policy.versionRetentionMode}: failed runs never push out good versions`, async () => {
      const config = await makeConfig(policy);
      await addVersion(config, DAYS[0]!, 'success');
      await addVersion(config, DAYS[1]!, 'success');
      await addVersion(config, DAYS[2]!, 'failed');
      await addVersion(config, DAYS[3]!, 'failed');
      const current = await addVersion(config, DAYS[4]!, 'success');

      const preview = await previewRetention(config, { timeZone: 'UTC' });
      expect(preview.items.filter((item) => !item.keep).map((item) => item.name)).toEqual([
        DAYS[3]!,
        DAYS[2]!,
        DAYS[0]!,
      ]);
      expect(preview.items.find((item) => item.name === DAYS[2])!.reasons).toEqual([
        'incomplete: left by a failed or interrupted run',
      ]);

      const { fileRetentionLog } = await applyDestinationRetention({
        config,
        localDestination: current,
        artifactPath: current,
        historyId: DAYS[4],
      });

      // Without the fix the two failed folders fill the keep slots.
      expect((await fs.readdir(config.destinationPath)).sort()).toEqual([DAYS[1]!, DAYS[4]!]);
      expect(fileRetentionLog).toContain(
        `Removed 2 incomplete version folder(s) left by failed or interrupted runs: ${DAYS[3]}, ${DAYS[2]}`
      );
      expect(await historyRow(DAYS[2]!)).toMatchObject({ status: 'failed', versionPath: null });
      expect(await historyRow(DAYS[0]!)).toMatchObject({ artifactRemoved: true });
      expect(await historyRow(DAYS[1]!)).toMatchObject({ artifactRemoved: false });
    });
  }

  test('a folder without a history row counts as a version, not a leftover', async () => {
    const config = await makeConfig();
    await addVersion(config, DAYS[0]!, 'success');
    await addVersion(config, DAYS[1]!, null);
    const current = await addVersion(config, DAYS[2]!, 'success');
    await applyDestinationRetention({
      config,
      localDestination: current,
      artifactPath: current,
      historyId: DAYS[2],
    });
    expect((await fs.readdir(config.destinationPath)).sort()).toEqual([DAYS[1]!, DAYS[2]!]);
  });

  test('a running version is neither counted nor touched', async () => {
    const config = await makeConfig({ versionsToKeep: 1 });
    await addVersion(config, DAYS[0]!, 'running');
    await addVersion(config, DAYS[1]!, 'success');
    const current = await addVersion(config, DAYS[2]!, 'success');
    const preview = await previewRetention(config, { timeZone: 'UTC' });
    expect(preview.items.find((item) => item.name === DAYS[0])).toMatchObject({
      keep: true,
      reasons: ['run in progress'],
    });
    await applyDestinationRetention({
      config,
      localDestination: current,
      artifactPath: current,
      historyId: DAYS[2],
    });
    expect((await fs.readdir(config.destinationPath)).sort()).toEqual([DAYS[0]!, DAYS[2]!]);
  });

  test('a failed run on another destination says nothing about this folder', async () => {
    const config = await makeConfig();
    const dir = await addVersion(config, DAYS[0]!, null);
    await addRun(config, 'elsewhere', 'failed', {
      versionPath: dir,
      configSnapshot: JSON.stringify(
        buildRestoreSnapshot({ ...config, destinationKind: 'server', destinationServerId: 'srv' })
      ),
    });
    const current = await addVersion(config, DAYS[1]!, 'success');
    await applyDestinationRetention({
      config,
      localDestination: current,
      artifactPath: current,
      historyId: DAYS[1],
    });
    expect((await fs.readdir(config.destinationPath)).sort()).toEqual([DAYS[0]!, DAYS[1]!]);
  });

  test('--link-dest skips incomplete folders', async () => {
    const config = await makeConfig();
    await addVersion(config, DAYS[0]!, 'success');
    await addVersion(config, DAYS[1]!, 'failed');
    const current = await addVersion(config, DAYS[2]!, 'running');
    const skip = await incompleteVersionNames(config, DAYS[2]!);
    expect(await findLocalLinkDest(current, skip)).toBe(`../${DAYS[0]}`);
  });

  test('deleting a failed run also removes the folder only its row knew about', async () => {
    const config = await makeConfig();
    const dir = await addVersion(config, DAYS[0]!, 'failed');
    await deleteHistoryEntry(DAYS[0]!);
    // Removal runs in the background: a rename, then the delete.
    for (let i = 0; i < 200 && (await fs.readdir(path.dirname(dir))).length > 0; i += 1) {
      await Bun.sleep(20);
    }
    expect(await fs.readdir(config.destinationPath)).toEqual([]);
  });
});

describe('S3 version retention with refused deletes', () => {
  async function s3Setup() {
    await db
      .insert(s3Profiles)
      .values({ id: 's3', name: 'S3', ...profile, allowPrivateEndpoint: undefined } as never)
      .onConflictDoNothing();
    const config = await makeConfig({
      destinationKind: 's3',
      destinationPath: 'site',
      destinationS3ProfileId: 's3',
      versionsToKeep: 1,
    });
    for (const name of [DAYS[0]!, DAYS[1]!]) {
      objects.add(`site/${name}/a.txt`).add(`site/${name}/b.txt`);
      const versionPath = `s3://bucket/site/${name}`;
      await addRun(config, name, 'success', { versionPath, artifactPath: versionPath });
    }
    return {
      config,
      apply: () =>
        applyDestinationRetention({
          config,
          s3DestProfile: profile,
          s3DestinationPrefix: `site/${DAYS[1]}`,
          artifactPath: `s3://bucket/site/${DAYS[1]}`,
          historyId: DAYS[1],
        }),
    };
  }

  test('nothing deleted: the version stays restorable and the log says why', async () => {
    const { apply } = await s3Setup();
    refuse = () => true;
    const { fileRetentionLog } = await apply();
    expect(fileRetentionLog).toContain(
      `Retention failed: could not delete version ${DAYS[0]}: S3 refused to delete site/${DAYS[0]}/a.txt: AccessDenied (and 1 more)`
    );
    expect(objects.size).toBe(4);
    expect((await historyRow(DAYS[0]!)).artifactRemoved).toBe(false);
  });

  test('half deleted: the version is no longer offered as complete', async () => {
    const { apply } = await s3Setup();
    refuse = (key) => key.endsWith('/b.txt');
    const { fileRetentionLog } = await apply();
    expect(fileRetentionLog).toContain('Retention failed: could not delete version');
    expect(await historyRow(DAYS[0]!)).toMatchObject({
      artifactRemoved: true,
      artifactRemovedReason: ARTIFACT_PARTLY_REMOVED,
    });
  });

  test('fully deleted: marked as removed by retention', async () => {
    const { apply } = await s3Setup();
    const { fileRetentionLog } = await apply();
    expect(fileRetentionLog).not.toContain('failed');
    expect([...objects].sort()).toEqual([`site/${DAYS[1]}/a.txt`, `site/${DAYS[1]}/b.txt`]);
    expect(await historyRow(DAYS[0]!)).toMatchObject({
      artifactRemoved: true,
      artifactRemovedReason: ARTIFACT_REMOVED_BY_VERSION_RETENTION,
    });
  });

  test('orders prefix versions by history start time after a timezone move west', async () => {
    await db
      .insert(s3Profiles)
      .values({ id: 's3', name: 'S3', ...profile, allowPrivateEndpoint: undefined } as never)
      .onConflictDoNothing();
    const config = await makeConfig({
      destinationKind: 's3',
      destinationPath: 'site',
      destinationS3ProfileId: 's3',
      versionsToKeep: 2,
    });
    const versions = [
      { name: '2026-12-13_02-30-00', start: '2026-12-13T02:30:00Z' },
      { name: '2026-12-13_03-30-00', start: '2026-12-13T03:30:00Z' },
      { name: '2026-12-12_20-30-00', start: '2026-12-13T04:30:00Z' },
    ];
    for (const version of versions) {
      objects.add(`site/${version.name}/a.txt`);
      const versionPath = `s3://bucket/site/${version.name}`;
      await addRun(config, version.name, 'success', {
        startTime: new Date(version.start),
        versionPath,
        artifactPath: versionPath,
      });
    }

    const current = versions[2]!.name;
    const preview = await previewRetention({ ...config, destinationS3ProfileConfig: profile });
    expect(preview.items.filter((item) => item.keep).map((item) => item.name).sort()).toEqual(
      [versions[1]!.name, current].sort()
    );

    await applyDestinationRetention({
      config,
      s3DestProfile: profile,
      s3DestinationPrefix: `site/${current}`,
      artifactPath: `s3://bucket/site/${current}`,
      historyId: current,
    });
    expect([...objects].sort()).toEqual(
      [`site/${versions[1]!.name}/a.txt`, `site/${current}/a.txt`].sort()
    );
  });

  test('age-based retention only reports the files S3 really deleted', async () => {
    const config = await makeConfig({
      destinationKind: 's3',
      destinationPath: 'dumps',
      enableVersioning: false,
      enableFileRetention: true,
      retentionMaxAge: 1,
      retentionMaxAgeUnit: 'days',
      retentionMinKeep: 1,
      sourceType: 'database',
    });
    for (const name of ['a.sql.gz', 'b.sql.gz', 'c.sql.gz']) objects.add(`dumps/${name}`);
    refuse = (key) => key === 'dumps/b.sql.gz' || key === 'dumps/c.sql.gz';
    for (const name of ['a.sql.gz', 'b.sql.gz', 'c.sql.gz']) {
      await addRun(config, name, 'success', { artifactPath: `s3://bucket/dumps/${name}` });
    }
    const before = [...objects];
    const { fileRetentionLog } = await applyDestinationRetention({
      config,
      s3DestProfile: profile,
      s3DestinationPrefix: 'dumps',
      artifactPath: 's3://bucket/dumps/a.sql.gz',
    });
    expect(fileRetentionLog).toContain('Retention failed: S3 refused to delete dumps/');
    for (const key of before) {
      const removed = (await historyRow(path.basename(key))).artifactRemoved;
      expect({ key, removed }).toEqual({ key, removed: !objects.has(key) });
    }
  });
});

describe('file retention of a folder backup', () => {
  async function folderSetup(names: string[]) {
    const config = await makeConfig({
      enableVersioning: false,
      enableFileRetention: true,
      retentionMaxAge: 30,
      retentionMaxAgeUnit: 'days',
      retentionMinKeep: 1,
    });
    await fs.mkdir(config.destinationPath, { recursive: true });
    await fs.mkdir(config.sourcePath, { recursive: true });
    const old = new Date(Date.now() - 400 * 86_400_000);
    for (const [index, name] of names.entries()) {
      const file = path.join(config.destinationPath, name);
      await fs.writeFile(file, name);
      const time = new Date(old.getTime() - index * 1000);
      await fs.utimes(file, time, time);
    }
    const apply = () =>
      applyDestinationRetention({
        config,
        localDestination: config.destinationPath,
        artifactPath: config.destinationPath,
      });
    return { config, apply };
  }

  test('keeps old files the source still has and deletes the rest', async () => {
    const { config, apply } = await folderSetup(['newest.tar.gz', 'live.tar.gz', 'gone.tar.gz']);
    await fs.writeFile(path.join(config.sourcePath, 'live.tar.gz'), 'live');
    const preview = await previewRetention(config, { timeZone: 'UTC' });
    expect(preview.items.map((item) => [item.name, item.keep, item.reasons])).toEqual([
      ['newest.tar.gz', true, ['within newest 1']],
      ['live.tar.gz', true, ['still at the source']],
      ['gone.tar.gz', false, []],
    ]);
    await apply();
    expect((await fs.readdir(config.destinationPath)).sort()).toEqual([
      'live.tar.gz',
      'newest.tar.gz',
    ]);
  });

  test('deletes nothing when the source cannot be read', async () => {
    const { config, apply } = await folderSetup(['newest.tar.gz', 'live.tar.gz']);
    await fs.rm(config.sourcePath, { recursive: true });
    const preview = await previewRetention(config, { timeZone: 'UTC' });
    expect(preview.deleteCount).toBe(0);
    expect(preview.warnings.join(' ')).toContain('Nothing would be deleted');
    const { fileRetentionLog } = await apply();
    expect(fileRetentionLog).toContain(
      'Retention failed: could not check which files the source still has'
    );
    expect((await fs.readdir(config.destinationPath)).sort()).toEqual([
      'live.tar.gz',
      'newest.tar.gz',
    ]);
  });
});

describe('history rows of another endpoint with the same path', () => {
  test('stay restorable after retention or a newer run here', async () => {
    const config = await makeConfig();
    const onServer = JSON.stringify(
      buildRestoreSnapshot({ ...config, destinationKind: 'server', destinationServerId: 'nas' })
    );
    const artifactPath = '/backups/site/app.sql.gz';
    await addRun(config, 'nas-run', 'success', { artifactPath, configSnapshot: onServer });
    await addRun(config, 'legacy-run', 'success', { artifactPath, configSnapshot: null });
    await addRun(config, 'local-old', 'success', { artifactPath });
    await addRun(config, 'local-new', 'success', { artifactPath });

    expect(
      await markSupersededArtifacts({
        configId: config.id,
        artifactPath,
        currentHistoryId: 'local-new',
      })
    ).toBe(2);
    expect((await historyRow('nas-run')).artifactRemoved).toBe(false);
    expect((await historyRow('local-old')).artifactRemoved).toBe(true);
    expect((await historyRow('legacy-run')).artifactRemoved).toBe(true);

    await markArtifactsRemoved(config.id, [artifactPath], 'gone', config);
    expect((await historyRow('nas-run')).artifactRemoved).toBe(false);
    expect((await historyRow('local-new')).artifactRemoved).toBe(true);
  });
});


describe('version retention on a destination shared with another config', () => {
  test('S3: foreign versions are neither counted nor deleted, and the preview matches', async () => {
    await db
      .insert(s3Profiles)
      .values([
        {
          id: 'p1',
          name: 'S3 A',
          endpoint: profile.endpoint,
          region: profile.region,
          bucket: profile.bucket,
          accessKeyId: 'a',
          secretAccessKey: 'secret-a',
          forcePathStyle: true,
        },
        {
          id: 'p2',
          name: 'S3 B',
          endpoint: `${profile.endpoint}/`,
          region: profile.region,
          bucket: profile.bucket,
          accessKeyId: 'b',
          secretAccessKey: 'secret-b',
          forcePathStyle: true,
        },
      ])
      .onConflictDoNothing();
    const configA = await makeConfig({
      id: 'cfg-a',
      name: 'A',
      destinationKind: 's3',
      destinationPath: 'shared',
      destinationS3ProfileId: 'p1',
      versionsToKeep: 1,
    });
    const configB = await makeConfig({
      id: 'cfg-b',
      name: 'B',
      destinationKind: 's3',
      destinationPath: 'shared',
      destinationS3ProfileId: 'p2',
      versionsToKeep: 2,
    });
    const a1 = '2026-01-01_00-00-00';
    const a2 = '2026-01-05_00-00-00';
    const b1 = '2026-01-02_00-00-00';
    const b2 = '2026-01-03_00-00-00';
    const b3 = '2026-01-04_00-00-00';
    for (const name of [a1, b1, b2, b3]) objects.add(`shared/${name}/f.txt`);
    objects.add(`shared/${a2}/dump.sql.gz`);

    await addRun(configA, 'A1', 'success', {
      versionPath: `s3://bucket/shared/${a1}`,
      artifactPath: `s3://bucket/shared/${a1}`,
    });
    // Legacy row: no version_path, only artifact_path.
    await addRun(configA, 'A2', 'success', {
      artifactPath: `s3://bucket/shared/${a2}/dump.sql.gz`,
    });
    for (const [id, name] of [
      ['B1', b1],
      ['B2', b2],
      ['B3', b3],
    ] as const) {
      await addRun(configB, id, 'success', {
        versionPath: `s3://bucket/shared/${name}`,
        artifactPath: `s3://bucket/shared/${name}`,
      });
    }

    const preview = await previewRetention(
      {
        ...configB,
        destinationS3Profile: { endpoint: `${profile.endpoint}/`, bucket: profile.bucket },
        destinationS3ProfileConfig: profile,
      },
      { timeZone: 'UTC' }
    );
    expect(preview.items.map((item) => item.name)).toEqual([b3, b2, b1]);
    expect(preview.deleteCount).toBe(1);
    expect(preview.warnings.join(' ')).toContain('Skipped 2 version folder(s)');

    const { fileRetentionLog } = await applyDestinationRetention({
      config: configB,
      s3DestProfile: profile,
      s3DestinationPrefix: `shared/${b3}`,
      artifactPath: `s3://bucket/shared/${b3}`,
      historyId: 'B3',
    });
    expect(fileRetentionLog).toContain(
      'Skipped 2 version folder(s) belonging to another backup on this destination'
    );
    expect(fileRetentionLog).toContain(a1);
    expect(fileRetentionLog).toContain(a2);
    expect([...objects].filter((key) => key.startsWith(`shared/${a1}/`))).toHaveLength(1);
    expect([...objects].filter((key) => key.startsWith(`shared/${a2}/`))).toHaveLength(1);
    expect([...objects].filter((key) => key.startsWith(`shared/${b1}/`))).toHaveLength(0);
    expect([...objects].filter((key) => key.startsWith(`shared/${b2}/`))).toHaveLength(1);
    expect([...objects].filter((key) => key.startsWith(`shared/${b3}/`))).toHaveLength(1);
    expect(await historyRow('A1')).toMatchObject({ artifactRemoved: false });
    expect(await historyRow('B1')).toMatchObject({ artifactRemoved: true });
  });

  test('local file retention skips archives of another config sharing the folder', async () => {
    const shared = path.join(root, 'shared-files');
    await fs.mkdir(shared, { recursive: true });
    await fs.mkdir(path.join(root, 'src-b'), { recursive: true });
    const old = new Date(Date.now() - 400 * 86_400_000);
    const fresh = new Date();
    for (const [name, time] of [
      ['other.sql.gz', old],
      ['own-old.sql.gz', new Date(old.getTime() + 1000)],
      ['own-new.sql.gz', fresh],
    ] as const) {
      const file = path.join(shared, name);
      await fs.writeFile(file, name);
      await fs.utimes(file, time, time);
    }
    const configA = await makeConfig({
      id: 'cfg-file-a',
      name: 'A',
      destinationPath: shared,
      enableVersioning: false,
      versionsToKeep: null,
      enableFileRetention: false,
    });
    const configB = await makeConfig({
      id: 'cfg-file-b',
      name: 'B',
      destinationPath: shared,
      sourcePath: path.join(root, 'src-b'),
      enableVersioning: false,
      versionsToKeep: null,
      enableFileRetention: true,
      retentionMaxAge: 30,
      retentionMaxAgeUnit: 'days',
      retentionMinKeep: 1,
      sourceType: 'database',
    });
    await addRun(configA, 'other-run', 'success', {
      artifactPath: path.join(shared, 'other.sql.gz'),
    });

    const preview = await previewRetention(configB, { timeZone: 'UTC' });
    expect(preview.items.map((item) => item.name).sort()).toEqual([
      'own-new.sql.gz',
      'own-old.sql.gz',
    ]);
    expect(preview.deleteCount).toBe(1);
    expect(preview.warnings.join(' ')).toContain('Skipped 1 file(s)');
    const { fileRetentionLog } = await applyDestinationRetention({
      config: configB,
      localDestination: shared,
      artifactPath: path.join(shared, 'own-new.sql.gz'),
    });
    expect(await fs.readdir(shared)).toContain('other.sql.gz');
    expect(await fs.readdir(shared)).toContain('own-new.sql.gz');
    expect(await fs.readdir(shared)).not.toContain('own-old.sql.gz');
    expect(fileRetentionLog).toContain('other.sql.gz');
  });
});
