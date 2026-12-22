import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { PeerRow } from './types';

const realPinned = { ...(await import('@/lib/net/pinned-fetch')) };
const realDb = { ...(await import('@/lib/db')) };

type Call = { url: string; method: string; body?: unknown };
let calls: Call[] = [];
let workBody: Record<string, unknown> = { pulls: [], recalls: [], deletes: [] };

mock.module('@/lib/db', () => ({
  db: {
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    query: { peers: { findMany: async () => [] } },
  },
}));

mock.module('@/lib/net/pinned-fetch', () => ({
  ...realPinned,
  pinnedFetch: async (
    rawUrl: string,
    _policy: unknown,
    init?: { method?: string; body?: unknown }
  ) => {
    const url = new URL(rawUrl);
    const method = (init?.method || 'GET').toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    calls.push({ url: rawUrl, method, body: parsedBody });
    if (url.pathname === '/api/peers/agent/ping' && method === 'GET') {
      return Response.json({ ok: true });
    }
    if (url.pathname === '/api/peers/agent/ping' && method === 'POST') {
      return Response.json({ ok: true });
    }
    if (url.pathname === '/api/peers/agent/work') {
      return Response.json(workBody);
    }
    if (url.pathname === '/api/peers/agent/check') {
      return Response.json({ ok: true });
    }
    if (url.pathname === '/api/peers/agent/ack') {
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  },
}));

const { syncPeerOnce } = await import('./sync-worker');

afterAll(() => {
  mock.module('@/lib/net/pinned-fetch', () => realPinned);
  mock.module('@/lib/db', () => realDb);
});

function peer(overrides: Partial<PeerRow> = {}): PeerRow {
  return {
    id: 'peer_a',
    name: 'Host A',
    remoteBaseUrl: 'http://host-a.test:3000',
    remotePeerId: 'remote',
    outboundToken: 'lbpeer_' + 'a'.repeat(64),
    inboundTokenHash: 'hash',
    inboundTokenPrefix: 'lbpeer_aaa…',
    quotaBytes: 1024 * 1024,
    usedBytes: 0,
    transport: 'mailbox',
    status: 'active',
    lastSeenAt: null,
    lastActivityAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as PeerRow;
}

describe('full LazyBackup sync worker answers object checks', () => {
  let tmp: string;
  let prev: string | undefined;

  beforeEach(async () => {
    prev = process.env.BACKUP_STORAGE_PATH;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-sync-checks-'));
    process.env.BACKUP_STORAGE_PATH = tmp;
    calls = [];
    workBody = { pulls: [], recalls: [], deletes: [] };
    // Objects this instance stores for the remote host live in peers/<their peer id>/.
    await fs.mkdir(path.join(tmp, 'peers', 'peer_a'), { recursive: true });
  });

  afterEach(async () => {
    if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
    else process.env.BACKUP_STORAGE_PATH = prev;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  async function writeObject(key: string, bytes: Buffer): Promise<void> {
    const full = path.join(tmp, 'peers', 'peer_a', key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, bytes);
  }

  test('sends features in ping, checks after deletes, hashes streaming and reports ENOENT/errors', async () => {
    const pack = Buffer.from('object-check pack bytes '.repeat(5000));
    await writeObject('backups/demo/.lazybackup-chunks/packs/p1.pack', pack);
    await writeObject('backups/demo/blob.bin', Buffer.from('not a hash request'));
    // A directory at the key is not a regular file.
    await fs.mkdir(path.join(tmp, 'peers', 'peer_a', 'backups/demo/dir.bin'), {
      recursive: true,
    });
    workBody = {
      pulls: [],
      recalls: [],
      deletes: [{ key: 'old.age' }],
      checks: [
        { id: 'c1', key: 'backups/demo/.lazybackup-chunks/packs/p1.pack', hash: true },
        { id: 'c2', key: 'backups/demo/missing.pack', hash: false },
        { id: 'c3', key: 'backups/demo/blob.bin', hash: false },
        { id: 'c4', key: 'backups/demo/dir.bin', hash: false },
      ],
    };
    await syncPeerOnce(peer());

    const pingPost = calls.find(
      (c) => c.url.includes('/api/peers/agent/ping') && c.method === 'POST'
    );
    expect(pingPost?.body).toEqual(
      expect.objectContaining({ features: ['object-check'] })
    );
    const checkPost = calls.find((c) => c.url.includes('/api/peers/agent/check'));
    expect(checkPost).toBeTruthy();
    const ackIndex = calls.findIndex((c) => c.url.includes('/api/peers/agent/ack'));
    const checkIndex = calls.findIndex((c) => c.url.includes('/api/peers/agent/check'));
    expect(checkIndex).toBeGreaterThan(ackIndex);

    const results = (
      checkPost!.body as {
        results: Array<{
          id: string;
          key: string;
          exists: boolean;
          size?: number;
          sha256?: string;
          error?: string;
        }>;
      }
    ).results;
    expect(results).toHaveLength(4);
    expect(results[0]).toEqual({
      id: 'c1',
      key: 'backups/demo/.lazybackup-chunks/packs/p1.pack',
      exists: true,
      size: pack.length,
      sha256: createHash('sha256').update(pack).digest('hex'),
    });
    expect(results[1]).toEqual({
      id: 'c2',
      key: 'backups/demo/missing.pack',
      exists: false,
    });
    expect(results[2]).toEqual({
      id: 'c3',
      key: 'backups/demo/blob.bin',
      exists: true,
      size: 18,
    });
    expect(results[3]?.exists).toBe(true);
    expect(results[3]?.error).toBeTruthy();
  });

  test('respects the per-pass check budget so transfers are never delayed', async () => {
    await writeObject('a', Buffer.from('a'));
    await writeObject('b', Buffer.from('b'));
    await writeObject('c', Buffer.from('c'));
    workBody = {
      pulls: [],
      recalls: [],
      deletes: [],
      checks: [
        { id: 'c1', key: 'a', hash: false },
        { id: 'c2', key: 'b', hash: false },
        { id: 'c3', key: 'c', hash: false },
      ],
    };
    await syncPeerOnce(peer(), { checkBudgetMs: 0, now: () => Date.now() });
    const checkPost = calls.find((c) => c.url.includes('/api/peers/agent/check'));
    const results = (checkPost!.body as { results: Array<{ id: string }> }).results;
    expect(results.map((r) => r.id)).toEqual(['c1']);
  });

  test('direct peers still announce features via the status ping', async () => {
    workBody = {};
    await syncPeerOnce(peer({ transport: 'direct' }));
    const pingPost = calls.find(
      (c) => c.url.includes('/api/peers/agent/ping') && c.method === 'POST'
    );
    expect(pingPost?.body).toEqual(
      expect.objectContaining({ features: ['object-check'] })
    );
    expect(calls.some((c) => c.url.includes('/api/peers/agent/work'))).toBe(false);
  });
});
