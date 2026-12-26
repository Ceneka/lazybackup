import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';
import {
  ALERT_MAX_AGE_MS,
  ALERT_MAX_ATTEMPTS,
  ALERT_MAX_STORED,
  RESEND_BASE_DELAY_MS,
  RESEND_BATCH,
  RESEND_MAX_DELAY_MS,
  resendDelayMs,
  resendUndeliveredAlerts,
  sendAlertReliably,
} from './alert-outbox';
import { buildBackupFailedPayload, type FailureWebhookConfig } from './failure-webhook';

const realDbCopy = { ...realDb };
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-alert-outbox-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;
const client = createClient({ url: `file:${dbPath}` });
const database = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db: database }));
const { runMigration } = await import(`../db/migrate.ts?alert-outbox=${Date.now()}`);

const webhook: FailureWebhookConfig = {
  url: 'https://hooks.example.com/x',
  method: 'POST',
  headersRaw: '',
  bodyTemplate: '',
};
const START = new Date('2026-08-13T12:00:00.000Z');
const later = (ms: number) => new Date(START.getTime() + ms);

let online = false;
let sent: string[] = [];
let attempts = 0;
const send = async (_config: FailureWebhookConfig, payload: { historyId: string }) => {
  attempts += 1;
  if (!online) return { ok: false, error: 'getaddrinfo ENOTFOUND' };
  sent.push(payload.historyId);
  return { ok: true };
};
const alert = (historyId: string) =>
  buildBackupFailedPayload({
    historyId,
    errorMessage: 'ssh: no route to host',
    configId: 'cfg',
    backupName: 'Nightly',
  });
const fail = (historyId: string, now = START) =>
  sendAlertReliably(webhook, alert(historyId), { send, database, now: () => now });
const resend = (now: Date) =>
  resendUndeliveredAlerts({ send, database, now, loadWebhook: async () => webhook });
const rows = () => database.select().from(schema.alertOutbox);

beforeAll(async () => {
  await runMigration();
});

beforeEach(async () => {
  online = false;
  sent = [];
  attempts = 0;
  await database.delete(schema.alertOutbox);
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDbCopy);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('undelivered failure alerts', () => {
  test('a delivered alert leaves nothing behind', async () => {
    online = true;
    expect(await fail('h1')).toEqual({ ok: true });
    expect(sent).toEqual(['h1']);
    expect(await rows()).toEqual([]);
  });

  test('an alert lost to an outage is sent once when the network returns', async () => {
    expect((await fail('h1')).ok).toBe(false);
    expect((await rows())[0]).toMatchObject({ attempts: 1, lastError: 'getaddrinfo ENOTFOUND' });

    // Not due yet.
    online = true;
    expect(await resend(later(1000))).toEqual({ sent: 0, failed: 0, dropped: 0 });

    expect((await resend(later(RESEND_BASE_DELAY_MS))).sent).toBe(1);
    expect((await resend(later(2 * RESEND_BASE_DELAY_MS))).sent).toBe(0);
    expect(sent).toEqual(['h1']);
    expect(await rows()).toEqual([]);
  });

  test('is stored before the first attempt, so a crash during it loses nothing', async () => {
    let storedDuringSend = 0;
    await sendAlertReliably(webhook, alert('h1'), {
      database,
      send: async () => {
        storedDuringSend = (await rows()).length;
        return { ok: true };
      },
    });
    expect(storedDuringSend).toBe(1);
  });

  test('waits longer after each attempt, up to an hour', () => {
    expect([1, 2, 3, 4, 50].map(resendDelayMs)).toEqual([
      RESEND_BASE_DELAY_MS,
      2 * RESEND_BASE_DELAY_MS,
      4 * RESEND_BASE_DELAY_MS,
      RESEND_MAX_DELAY_MS,
      RESEND_MAX_DELAY_MS,
    ]);
  });

  test('gives up by age, by attempts and by stored count', async () => {
    await fail('old');
    expect(await resend(later(ALERT_MAX_AGE_MS + 1000))).toEqual({
      sent: 0,
      failed: 0,
      dropped: 1,
    });

    await fail('tried');
    await database.update(schema.alertOutbox).set({ attempts: ALERT_MAX_ATTEMPTS });
    expect((await resend(START)).dropped).toBe(1);

    await database.insert(schema.alertOutbox).values(
      Array.from({ length: ALERT_MAX_STORED + 5 }, (_, i) => ({
        id: `backup.failed:n${i}`,
        payload: JSON.stringify(alert(`n${i}`)),
        attempts: 1,
        createdAt: later(i * 1000),
        nextAttemptAt: later(ALERT_MAX_AGE_MS),
      }))
    );
    expect((await resend(START)).dropped).toBe(5);
    // The oldest go first.
    expect((await rows()).some((row) => row.id === 'backup.failed:n0')).toBe(false);
  });

  test('one pass is bounded and stops early while the endpoint is down', async () => {
    for (let i = 0; i < RESEND_BATCH + 5; i += 1) await fail(`h${i}`, later(i * 1000));
    attempts = 0;
    expect((await resend(later(2 * RESEND_BASE_DELAY_MS))).failed).toBe(3);
    expect(attempts).toBe(3);

    online = true;
    expect((await resend(later(6 * RESEND_BASE_DELAY_MS))).sent).toBe(RESEND_BATCH);
  });
});
