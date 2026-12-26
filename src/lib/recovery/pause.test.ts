/**
 * A recovered instance must not touch the destinations until someone resumes
 * it. Next.js loads the module twice, so state crosses copies on globalThis.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

const realDbCopy = { ...realDb };
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-recovery-pause-'));
const dbPath = path.join(dir, 'data.db');
const recovered = `${dbPath}.recovered`;
const client = createClient({ url: `file:${dbPath}` });
const database = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db: database }));

const bust = `recovery-pause=${Date.now()}`;
const atBoot = await import(`./pause.ts?${bust}&copy=boot`);
const inRoutes = await import(`./pause.ts?${bust}&copy=routes`);
const scheduler = await import(`../scheduler/index.ts?${bust}`);
const queue = await import(`../scheduler/run-queue-service.ts?${bust}`);
const { applyDestinationRetention } = await import(`../backup/retention-apply.ts?${bust}`);
const { markStartupFailed } = await import('../startup/state');

const jobs = () =>
  (globalThis as unknown as { __lazybackupCronJobs: Map<string, unknown> }).__lazybackupCronJobs;
const value = async (key: string) =>
  (await database.query.settings.findFirst({ where: eq(schema.settings.key, key) }))?.value;
const put = (key: string, text: string) =>
  database.insert(schema.settings).values({ id: key, key, value: text });
/** What a restart loses. */
const forget = () => {
  delete (globalThis as { __lazybackupAutomation?: unknown }).__lazybackupAutomation;
  delete (globalThis as { __lazybackupStartup?: unknown }).__lazybackupStartup;
};
const config = { id: 'recovery-pause-cfg', name: 'Docs', schedule: '0 0 1 1 *' };

beforeAll(async () => {
  const { runMigration } = await import(`../db/migrate.ts?${bust}`);
  await runMigration({ database, databaseUrl: `file:${dbPath}` });
});
beforeEach(forget);
afterEach(async () => {
  scheduler.stopBackup(config.id);
  await database.delete(schema.settings);
  await fs.rm(recovered, { force: true });
  forget();
});
afterAll(async () => {
  mock.module('@/lib/db', () => realDbCopy);
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('recovery pause', () => {
  test('a normal start is never paused', async () => {
    expect(await atBoot.loadRecoveryPause(recovered)).toBeNull();
    let started = 0;
    expect(await atBoot.startAutomationUnlessPaused(async () => void started++)).toBe(true);
    expect(started).toBe(1);
    expect(inRoutes.automationHold()).toBeNull();
  });

  test('both signs pause, survive restarts, and resuming is remembered', async () => {
    for (const sign of ['stamp', 'file'] as const) {
      forget();
      if (sign === 'stamp') await put('instanceSnapshotAt', '2026-01-02T03:04:05.000Z');
      else await fs.writeFile(recovered, '');

      const pause = await atBoot.loadRecoveryPause(recovered);
      expect(pause?.snapshotAt).toBe(sign === 'stamp' ? '2026-01-02T03:04:05.000Z' : null);
      expect(await value('instanceSnapshotAt')).toBeUndefined();
      await expect(fs.access(recovered)).rejects.toThrow();

      forget();
      expect(await atBoot.loadRecoveryPause(recovered)).toEqual(pause);
      let started = 0;
      expect(await atBoot.startAutomationUnlessPaused(async () => void started++)).toBe(false);
      expect(started).toBe(0);

      expect(await Promise.all([inRoutes.resumeAutomation(), inRoutes.resumeAutomation()])).toEqual([
        true,
        false,
      ]);
      expect(started).toBe(1);

      forget();
      expect(await atBoot.loadRecoveryPause(recovered)).toBeNull();
    }
  });

  test('a version that was being written at the snapshot is not a leftover', async () => {
    await database.insert(schema.backupConfigs).values({
      id: 'rec', name: 'Rec', sourcePath: '/src', destinationPath: '/dst', schedule: '0 0 * * *',
    });
    const row = { configId: 'rec', startTime: new Date() };
    const versionPath = '/dst/2026-01-01_00-00-00';
    await database.insert(schema.backupHistory).values([
      { ...row, id: 'was-running', status: 'running', versionPath },
      { ...row, id: 'had-failed', status: 'failed', versionPath: '/dst/2025-12-31_00-00-00' },
    ]);
    const paths = async () =>
      Object.fromEntries(
        (await database.query.backupHistory.findMany()).map((entry) => [entry.id, entry.versionPath])
      );
    try {
      // An ordinary restart keeps it: that folder really is unfinished.
      await atBoot.loadRecoveryPause(recovered);
      expect((await paths())['was-running']).toBe(versionPath);

      await fs.writeFile(recovered, '');
      await atBoot.loadRecoveryPause(recovered);
      expect(await paths()).toEqual({
        'was-running': null,
        'had-failed': '/dst/2025-12-31_00-00-00',
      });
    } finally {
      await database.delete(schema.backupConfigs);
    }
  });

  test('only the database inside an instance archive carries the stamp', async () => {
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = `file:${dbPath}`;
    const { packLazybackupInstance } = await import(`../backup/instance-export.ts?${bust}`);
    const pack = await packLazybackupInstance();
    try {
      const out = path.join(dir, 'unpacked');
      await fs.mkdir(out);
      expect(Bun.spawnSync(['tar', '-xzf', pack.localPath, '-C', out]).exitCode).toBe(0);
      expect((await fs.readdir(out)).sort()).toEqual([
        'age-vault.json',
        'data.db',
        'manifest.json',
        'ssh-keys.json',
      ]);
      const copy = createClient({ url: `file:${path.join(out, 'data.db')}` });
      const rows = await copy.execute("SELECT value FROM settings WHERE key = 'instanceSnapshotAt'");
      copy.close();
      expect(rows.rows).toHaveLength(1);
      expect(await value('instanceSnapshotAt')).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
      await fs.rm(pack.tmpDir, { recursive: true, force: true });
    }
  });

  test('while paused nothing is scheduled, queued or pruned', async () => {
    await put('recoveryPause', '{"since":"2026-01-01T00:00:00.000Z"}');
    await atBoot.loadRecoveryPause(recovered);

    await scheduler.scheduleBackup(config, 'UTC');
    expect(jobs().has(config.id)).toBe(false);
    expect(await queue.enqueueScheduledRun(config, 'catch-up')).toBe(false);

    const base = path.join(dir, 'dest');
    for (const day of ['01', '02', '03']) {
      await fs.mkdir(path.join(base, `2026-01-${day}_00-00-00`), { recursive: true });
    }
    const prune = () =>
      applyDestinationRetention({
        config: {
          ...config,
          destinationKind: 'local',
          destinationPath: base,
          enableVersioning: true,
          versionsToKeep: 1,
        } as never,
        localDestination: path.join(base, '2026-01-03_00-00-00'),
        artifactPath: path.join(base, '2026-01-03_00-00-00'),
      });
    expect((await prune()).fileRetentionLog).toContain('Retention skipped');
    expect(await fs.readdir(base)).toHaveLength(3);

    await atBoot.startAutomationUnlessPaused(async () => {});
    await inRoutes.resumeAutomation();
    await scheduler.scheduleBackup(config, 'UTC');
    expect(jobs().has(config.id)).toBe(true);
    await prune();
    expect(await fs.readdir(base)).toEqual(['2026-01-03_00-00-00']);
  });

  test('resuming is refused when startup failed before the schedules', async () => {
    await put('recoveryPause', '{}');
    await atBoot.loadRecoveryPause(recovered);
    markStartupFailed(new Error('boom'));
    await expect(inRoutes.resumeAutomation()).rejects.toThrow('did not finish starting');
    expect(inRoutes.getSchedulerStatus()).toMatchObject({
      paused: true,
      startup: { status: 'failed', error: 'boom' },
    });
  });
});
