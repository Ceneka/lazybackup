import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { BroConfig } from './config';
import * as remoteModule from './remote';

// Bun patches the namespace object in place when mocking, so snapshot the real
// exports first and restore from the snapshot.
const realRemote = { ...remoteModule };

type Call = { url: string; init?: { method?: string; body?: string } };

let calls: Call[] = [];
let work: { inventory?: boolean; pulls?: unknown[]; recalls?: unknown[]; deletes?: unknown[] } = {};
let inventoryStatus = 200;

mock.module('./remote', () => ({
  safeRemoteFetch: async (url: string, init?: { method?: string; body?: string }) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    if (parsed.pathname === '/api/peers/agent/ping') {
      return Response.json({ ok: true });
    }
    if (parsed.pathname === '/api/peers/agent/work') {
      return Response.json({
        pulls: [],
        recalls: [],
        deletes: [],
        ...work,
      });
    }
    if (parsed.pathname === '/api/peers/agent/inventory') {
      return Response.json(
        inventoryStatus === 200 ? { ok: true } : { error: 'nope' },
        { status: inventoryStatus }
      );
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  },
}));

const { syncOnce } = await import('./sync');
const { closeDb, upsertObject } = await import('./db');

afterAll(() => {
  // Bun module mocks are process-wide; put the real module back for other files.
  mock.module('./remote', () => realRemote);
});

function testCfg(dir: string): BroConfig {
  return {
    dataDir: dir,
    shareDir: path.join(dir, 'share'),
    port: 3789,
    label: 'test',
    pollIntervalMs: 45_000,
    maxTransferKBps: 0,
    hostBaseUrl: 'http://host.test:3000',
    outboundToken: 'lbpeer_' + 'a'.repeat(64),
    localPeerId: 'local',
    remotePeerId: 'remote',
    remoteLabel: 'host',
    quotaBytes: 1000,
    ageRecipient: null,
    clientId: 'test-client-id-0000000',
    keyBackupConfirmedAt: null,
    hostStoreLimitBytes: null,
    hostAcceptBackups: null,
    hostStoredBytes: 0,




    autostartPrompted: false,
    onboardingDone: true,
    openUiOnStart: false,
    localApiToken: 'test-local-api-token',
  };
}

const inventoryCalls = () =>
  calls.filter((c) => new URL(c.url).pathname === '/api/peers/agent/inventory');

describe('LazyBro inventory reply', () => {
  let tmp: string;
  let cfg: BroConfig;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-inventory-'));
    cfg = testCfg(tmp);
    await fs.mkdir(path.join(cfg.shareDir, 'objects'), { recursive: true });
    calls = [];
    work = {};
    inventoryStatus = 200;
    closeDb();
  });

  afterEach(async () => {
    closeDb();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('posts the local object index when the host asks for inventory', async () => {
    upsertObject(cfg, 'instance/b.tar.gz.age', 12, '2024-01-02T03:04:05.000Z');
    upsertObject(cfg, 'a.age', 3, '2024-01-01T00:00:00.000Z');
    work = { inventory: true };

    await syncOnce(cfg);

    const posts = inventoryCalls();
    expect(posts).toHaveLength(1);
    expect(posts[0].init?.method).toBe('POST');
    expect(JSON.parse(posts[0].init?.body ?? '{}')).toEqual({
      objects: [
        { key: 'a.age', size: 3, mtime: Date.parse('2024-01-01T00:00:00.000Z') },
        {
          key: 'instance/b.tar.gz.age',
          size: 12,
          mtime: Date.parse('2024-01-02T03:04:05.000Z'),
        },
      ],
    });
  });

  test('posts an empty inventory when the local index is empty', async () => {
    work = { inventory: true };
    await syncOnce(cfg);
    const posts = inventoryCalls();
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0].init?.body ?? '{}')).toEqual({ objects: [] });
  });

  test('does not post inventory when the flag is absent or false', async () => {
    upsertObject(cfg, 'a.age', 3, '2024-01-01T00:00:00.000Z');
    work = {};
    await syncOnce(cfg);
    work = { inventory: false };
    await syncOnce(cfg);
    expect(inventoryCalls()).toHaveLength(0);
  });

  test('a failed inventory post does not fail the sync pass', async () => {
    work = { inventory: true };
    inventoryStatus = 500;
    const status = await syncOnce(cfg);
    expect(inventoryCalls()).toHaveLength(1);
    expect(status.hostReachable).toBe(true);
    expect(status.lastError).toBeNull();
  });
});
