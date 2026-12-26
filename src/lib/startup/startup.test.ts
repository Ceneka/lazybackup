import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { mkdtemp, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { GET as health } from '@/app/api/health/route';
import * as schema from '@/lib/db/schema';
import type { BackupFailedPayload } from '@/lib/notify/failure-webhook';
import { alertStartupFailure, clearStartupFailureAlert } from './failure-alert';
import { runStartup } from './run';
import { getStartupState } from './state';

const webhook = { url: 'https://hooks.example/x', method: 'POST' as const, headersRaw: '', bodyTemplate: '' };
const node = (registerNode: () => Promise<void>, onStartupFailed = async (_error: unknown) => {}) =>
  async () => ({ registerNode, onStartupReady: async () => {}, onStartupFailed });

afterEach(() => {
  delete (globalThis as { __lazybackupStartup?: unknown }).__lazybackupStartup;
});

describe('runStartup', () => {
  test('a failed startup makes the public health check fail without leaking the reason', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const alerted: unknown[] = [];
      await runStartup(
        node(
          async () => {
            throw new Error('ENOSPC: /srv/secret/data.db');
          },
          async (error) => void alerted.push(error)
        )
      );
      expect(alerted).toHaveLength(1);
      expect(getStartupState()).toMatchObject({
        status: 'failed',
        error: 'ENOSPC: /srv/secret/data.db',
      });
      const response = await health();
      expect(response.status).toBe(503);
      const body = await response.text();
      expect(body).toContain('failed to start');
      expect(body).not.toContain('ENOSPC');
      expect(body).not.toContain('/srv');
    } finally {
      log.mockRestore();
    }
  });

  test('a startup that is still running or finished is not reported as failed', async () => {
    let finish = () => {};
    const running = runStartup(node(() => new Promise<void>((resolve) => (finish = resolve))));
    await Promise.resolve();
    expect(getStartupState().status).toBe('starting');
    finish();
    await running;
    expect(getStartupState()).toMatchObject({ status: 'ready', error: null });
  });
});

describe('alertStartupFailure', () => {
  async function withDb(run: (database: never) => Promise<void>) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lb-startup-alert-'));
    const client = createClient({ url: `file:${path.join(dir, 'data.db')}` });
    try {
      // Only the settings table: the rest may not be migrated yet.
      await client.execute(
        `CREATE TABLE settings (id TEXT PRIMARY KEY NOT NULL, key TEXT NOT NULL UNIQUE, value TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`
      );
      await run(drizzle(client, { schema }) as never);
    } finally {
      client.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  test('sends once per failure a day, again for another error or after a good start', async () => {
    await withDb(async (database) => {
      const sent: BackupFailedPayload[] = [];
      const alert = (message: string, now: string) =>
        alertStartupFailure(new Error(message), {
          database,
          loadWebhook: async () => webhook,
          send: async (_config, payload) => {
            sent.push(payload);
            return { ok: true };
          },
          now: new Date(now),
        });
      expect(await alert('disk full', '2026-01-01T00:00:00Z')).toBe(true);
      expect(await alert('disk full', '2026-01-01T01:00:00Z')).toBe(false);
      expect(await alert('other', '2026-01-01T02:00:00Z')).toBe(true);
      expect(await alert('other', '2026-01-02T03:00:00Z')).toBe(true);
      await clearStartupFailureAlert(database);
      expect(await alert('other', '2026-01-02T04:00:00Z')).toBe(true);
      expect(sent).toHaveLength(4);
      expect(sent[0]).toMatchObject({ event: 'instance.startup_failed', historyId: '' });
      expect(sent[0]!.errorMessage).toContain('disk full');
    });
  });

  test('tries again when the network is not up yet, and marks nothing when it never is', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withDb(async (database) => {
        let calls = 0;
        const base = { database, loadWebhook: async () => webhook, retryDelaysMs: [1, 1] };
        const down = async () => ({ ok: false, error: 'down' });
        expect(await alertStartupFailure(new Error('x'), { ...base, send: down })).toBe(false);
        const flaky = async () => ({ ok: ++calls === 3 });
        expect(await alertStartupFailure(new Error('x'), { ...base, send: flaky })).toBe(true);
        expect(calls).toBe(3);
      });
    } finally {
      log.mockRestore();
    }
  });
});
