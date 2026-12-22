import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { BroConfig } from './config';
import * as remoteModule from './remote';

// Bun patches the namespace object in place when mocking, so snapshot the real
// exports first and restore from the snapshot.
const realRemote = { ...remoteModule };

type Call = {
  url: string;
  init?: { method?: string; body?: string; signal?: unknown };
};

let calls: Call[] = [];
let pingBodies: unknown[] = [];
let work: {
  checks?: Array<{ id: string; key: string; hash: boolean }>;
  pulls?: unknown[];
  recalls?: unknown[];
  deletes?: unknown[];
} = {};
let checkStatus = 200;
let checkThrows = false;

mock.module('./remote', () => ({
  safeRemoteFetch: async (url: string, init?: { method?: string; body?: string }) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    if (parsed.pathname === '/api/peers/agent/ping') {
      if (init?.method === 'POST' && init.body) pingBodies.push(JSON.parse(init.body));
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
    if (parsed.pathname === '/api/peers/agent/check') {
      if (checkThrows) throw new Error('network down');
      return Response.json(
        checkStatus === 200 ? { ok: true } : { error: 'nope' },
        { status: checkStatus }
      );
    }
    if (parsed.pathname === '/api/peers/agent/ack') {
      return Response.json({ ok: true });
    }
    if (parsed.pathname.startsWith('/api/peers/agent/recall/')) {
      return Response.json({ ok: true });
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
    quotaBytes: 10_000_000,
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

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

async function writeObject(cfg: BroConfig, key: string, content: Buffer): Promise<string> {
  const file = path.join(cfg.shareDir, 'objects', ...key.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  return file;
}

const checkCalls = () =>
  calls.filter((c) => new URL(c.url).pathname === '/api/peers/agent/check');

function checkResults(): Array<Record<string, unknown>> {
  return checkCalls().flatMap((c) => {
    const body = JSON.parse(c.init?.body ?? '{}') as {
      results?: Array<Record<string, unknown>>;
    };
    return body.results ?? [];
  });
}

describe('LazyBro object checks', () => {
  let tmp: string;
  let cfg: BroConfig;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-checks-'));
    cfg = testCfg(tmp);
    await fs.mkdir(path.join(cfg.shareDir, 'objects'), { recursive: true });
    calls = [];
    pingBodies = [];
    work = {};
    checkStatus = 200;
    checkThrows = false;
    closeDb();
  });

  afterEach(async () => {
    closeDb();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('reads existence, size and SHA-256 from disk, ignoring the local index', async () => {
    const packBytes = Buffer.from('hello backup pack');
    await writeObject(cfg, 'packs/a.pack', packBytes);
    await writeObject(cfg, 'b.idx', Buffer.from('idx'));
    // Local index still claims the object exists after its file was lost.
    upsertObject(cfg, 'lost.pack', packBytes.length, new Date().toISOString());
    work = {
      checks: [
        { id: 'c1', key: 'packs/a.pack', hash: true },
        { id: 'c2', key: 'b.idx', hash: false },
        { id: 'c3', key: 'lost.pack', hash: true },
        { id: 'c4', key: '../escape', hash: false },
      ],
    };

    const status = await syncOnce(cfg);
    expect(status.hostReachable).toBe(true);
    expect(status.lastError).toBeNull();

    expect(checkCalls()).toHaveLength(1);
    expect(checkCalls()[0]!.init?.method).toBe('POST');
    expect(JSON.parse(checkCalls()[0]!.init?.body ?? '{}')).toEqual({
      results: [
        {
          id: 'c1',
          key: 'packs/a.pack',
          exists: true,
          size: packBytes.length,
          sha256: sha256Hex(packBytes),
        },
        { id: 'c2', key: 'b.idx', exists: true, size: 3 },
        { id: 'c3', key: 'lost.pack', exists: false },
        {
          id: 'c4',
          key: '../escape',
          exists: false,
          error: 'Invalid object key',
        },
      ],
    });
  });

  // Root (the Alpine CI container) can read a mode-000 file.
  test.skipIf(process.getuid?.() === 0)('a read error reports exists:true with a short error and no paths', async () => {
    const file = await writeObject(cfg, 'secret.pack', Buffer.from('abc'));
    await fs.chmod(file, 0o000);
    try {
      work = { checks: [{ id: 'c1', key: 'secret.pack', hash: true }] };
      await syncOnce(cfg);
      const results = checkResults();
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        id: 'c1',
        key: 'secret.pack',
        exists: true,
      });
      expect(typeof results[0]!.error).toBe('string');
      expect(String(results[0]!.error)).not.toContain(cfg.shareDir);
      expect(String(results[0]!.error)).not.toContain(path.sep);
      expect(results[0]!.sha256).toBeUndefined();
    } finally {
      await fs.chmod(file, 0o600).catch(() => {});
    }
  });

  test('sends results in batches of at most 100', async () => {
    const checks = Array.from({ length: 205 }, (_, i) => ({
      id: `c${i}`,
      key: `missing-${i}.pack`,
      hash: false,
    }));
    work = { checks };

    await syncOnce(cfg);

    const posts = checkCalls();
    expect(posts).toHaveLength(3);
    expect(
      posts.map(
        (call) =>
          (
            JSON.parse(call.init?.body ?? '{}') as {
              results: unknown[];
            }
          ).results.length
      )
    ).toEqual([100, 100, 5]);
    expect(checkResults().map((r) => r.id)).toEqual(checks.map((c) => c.id));
  });

  test('finishes at least the first check even past the budget and leaves the rest', async () => {
    const first = Buffer.from('first-object');
    await writeObject(cfg, 'first.pack', first);
    work = {
      checks: [
        { id: 'c1', key: 'first.pack', hash: true },
        { id: 'c2', key: 'second.pack', hash: true },
        { id: 'c3', key: 'third.pack', hash: true },
      ],
    };

    await syncOnce(cfg, { checkBudgetMs: 0 });
    expect(checkResults().map((r) => r.id)).toEqual(['c1']);
    expect(checkResults()[0]).toMatchObject({
      exists: true,
      size: first.length,
      sha256: sha256Hex(first),
    });

    // The host only re-offers what it did not receive a result for.
    work = {
      checks: [
        { id: 'c2', key: 'second.pack', hash: true },
        { id: 'c3', key: 'third.pack', hash: true },
      ],
    };
    await syncOnce(cfg, { checkBudgetMs: 0 });
    expect(checkResults().map((r) => r.id)).toEqual(['c1', 'c2']);
  });

  test('reported failures and 404s do not fail the sync pass', async () => {
    work = { checks: [{ id: 'c1', key: 'x.pack', hash: false }] };
    checkStatus = 500;
    const failing = await syncOnce(cfg);
    expect(failing.hostReachable).toBe(true);
    expect(failing.lastError).toBeNull();
    expect(failing.needsAttention).toBe(false);
    expect(checkCalls()).toHaveLength(1);

    checkThrows = true;
    const thrown = await syncOnce(cfg);
    expect(thrown.hostReachable).toBe(true);
    expect(thrown.lastError).toBeNull();
    expect(thrown.needsAttention).toBe(false);

    checkThrows = false;
    checkStatus = 404;
    const oldHost = await syncOnce(cfg);
    expect(oldHost.hostReachable).toBe(true);
    expect(oldHost.lastError).toBeNull();
    expect(oldHost.needsAttention).toBe(false);
  });

  test('announces object-check support in the status report', async () => {
    await syncOnce(cfg);
    expect(pingBodies.length).toBeGreaterThan(0);
    expect(pingBodies[pingBodies.length - 1]).toMatchObject({
      features: ['object-check'],
    });
  });

  test('runs checks after recalls and deletes in the same pass', async () => {
    await writeObject(cfg, 'restore.pack', Buffer.from('recall'));
    await writeObject(cfg, 'delete.pack', Buffer.from('delete'));
    work = {
      recalls: [{ id: 'r1', objectKey: 'restore.pack' }],
      deletes: [{ key: 'delete.pack' }],
      checks: [{ id: 'c1', key: 'restore.pack', hash: false }],
    };

    await syncOnce(cfg);

    const paths = calls.map((c) => new URL(c.url).pathname);
    const checkAt = paths.lastIndexOf('/api/peers/agent/check');
    const recallAt = paths.findIndex((p) => p.startsWith('/api/peers/agent/recall/'));
    const deleteAckAt = paths.lastIndexOf('/api/peers/agent/ack');
    expect(checkAt).toBeGreaterThan(recallAt);
    expect(checkAt).toBeGreaterThan(deleteAckAt);
  });

  test('an aborted pass does not report checks', async () => {
    work = { checks: [{ id: 'c1', key: 'x.pack', hash: true }] };
    const controller = new AbortController();
    controller.abort();
    await syncOnce(cfg, { signal: controller.signal });
    expect(checkCalls()).toHaveLength(0);
  });
});
