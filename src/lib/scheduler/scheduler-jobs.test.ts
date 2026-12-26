/**
 * Next.js loads this module once for instrumentation (which schedules at boot)
 * and again for the API routes (which reschedule on edit). Both copies must see
 * the same jobs and timezone, and a job that no longer matches the database
 * must not run a backup.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import type { CronJob } from 'cron';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

const realDbCopy = { ...realDb };
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-scheduler-jobs-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;
const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });
let failReads = false;
mock.module('@/lib/db', () => ({
  db: new Proxy(testDb, {
    get(target, prop, receiver) {
      if (failReads) throw new Error('db is locked');
      return Reflect.get(target, prop, receiver);
    },
  }),
}));

const bust = `scheduler-jobs=${Date.now()}`;
const realQueue = { ...(await import('./run-queue-service')) };
const enqueued: string[] = [];
mock.module('./run-queue-service', () => ({
  ...realQueue,
  enqueueScheduledRun: async (config: { id: string }) => {
    enqueued.push(config.id);
    return true;
  },
}));
const realTimezone = { ...(await import('../settings/timezone')) };
const timezone = await import(`../settings/timezone.ts?${bust}`);
mock.module('../settings/timezone', () => timezone);

const { runMigration } = await import(`../db/migrate.ts?${bust}`);
const atBoot = await import(`./index.ts?${bust}&copy=instrumentation`);
const inRoutes = await import(`./index.ts?${bust}&copy=routes`);
const timezoneInRoutes = await import(`../settings/timezone.ts?${bust}&copy=routes`);

const ID = 'scheduler-jobs-cfg';
const YEARLY = '0 0 1 1 *';
const jobs = () =>
  (globalThis as unknown as { __lazybackupCronJobs: Map<string, CronJob> }).__lazybackupCronJobs;

async function settled() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
}
const stored = async () =>
  (await testDb.query.backupConfigs.findFirst({ where: eq(schema.backupConfigs.id, ID) }))!;

beforeAll(async () => {
  await runMigration();
});

beforeEach(async () => {
  await testDb.insert(schema.backupConfigs).values({
    id: ID,
    name: 'Nightly',
    enabled: true,
    sourcePath: '/tmp/source',
    destinationPath: '/tmp/destination',
    schedule: YEARLY,
  });
});

afterEach(async () => {
  failReads = false;
  enqueued.length = 0;
  atBoot.stopBackup(ID);
  timezone.clearTimezoneCache();
  await testDb.delete(schema.backupConfigs);
  await testDb.delete(schema.settings);
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDbCopy);
  mock.module('./run-queue-service', () => realQueue);
  mock.module('../settings/timezone', () => realTimezone);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('an edit from the other module copy stops the job created at boot', async () => {
  await atBoot.scheduleBackup(await stored(), 'UTC');
  const old = jobs().get(ID)!;
  await inRoutes.scheduleBackup({ ...(await stored()), schedule: '0 5 1 1 *' }, 'UTC');

  expect(old.isActive).toBe(false);
  expect(jobs().get(ID)).not.toBe(old);

  // Even a tick already in flight does nothing.
  old.fireOnTick();
  await settled();
  expect(enqueued).toEqual([]);
});

test('disabling from the other copy stops the job', async () => {
  await atBoot.scheduleBackup(await stored(), 'UTC');
  const job = jobs().get(ID)!;
  expect(inRoutes.stopBackup(ID)).toBe(true);
  expect(job.isActive).toBe(false);
});

test('two concurrent schedules leave one active job', async () => {
  const config = await stored();
  await Promise.all([atBoot.scheduleBackup(config), inRoutes.scheduleBackup(config)]);
  const kept = jobs().get(ID)!;
  expect(kept.isActive).toBe(true);
  kept.fireOnTick();
  await settled();
  expect(enqueued).toEqual([ID]);
});

test('a tick that no longer matches the stored schedule reschedules instead of running', async () => {
  await atBoot.scheduleBackup(await stored(), 'UTC');
  const old = jobs().get(ID)!;
  await testDb
    .update(schema.backupConfigs)
    .set({ schedule: '0 5 1 1 *' })
    .where(eq(schema.backupConfigs.id, ID));

  old.fireOnTick();
  await settled();
  expect(enqueued).toEqual([]);
  expect(old.isActive).toBe(false);

  // The replacement follows the stored schedule and does run.
  jobs().get(ID)!.fireOnTick();
  await settled();
  expect(enqueued).toEqual([ID]);
});

test('a timezone change made in the other copy is seen by the tick', async () => {
  expect(await timezone.getAppTimezone()).toBe('UTC');
  await atBoot.scheduleBackup(await stored());
  const old = jobs().get(ID)!;

  await testDb.insert(schema.settings).values({
    id: 'tz',
    key: 'timezone',
    value: 'America/Argentina/Buenos_Aires',
  });
  timezoneInRoutes.clearTimezoneCache();
  expect(await timezone.getAppTimezone()).toBe('America/Argentina/Buenos_Aires');

  old.fireOnTick();
  await settled();
  expect(enqueued).toEqual([]);
  expect(old.isActive).toBe(false);
  expect(jobs().get(ID)!.isActive).toBe(true);
});

test('a failed check does not skip the backup or move its timezone', async () => {
  await atBoot.scheduleBackup(await stored(), 'America/Argentina/Buenos_Aires');
  const job = jobs().get(ID)!;
  timezone.clearTimezoneCache();
  failReads = true;
  job.fireOnTick();
  await settled();
  expect(enqueued).toEqual([ID]);
  expect(jobs().get(ID)).toBe(job);
});
