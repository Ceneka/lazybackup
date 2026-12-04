import { createHash, randomBytes } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { BroConfig } from '../config';
import { createOwnService, type OwnServiceOptions } from './service';
import { Database } from 'bun:sqlite';
import { dbPath } from '../config';
import { migrateDb } from '../db';

/**
 * Test-only harness: a temp data dir, a config factory, and an in-process fake
 * of the LazyBackup host's own-backup store (the contract in the design doc).
 * Never imported by production code.
 */

export const TEST_TOKEN = `lbpeer_${'ab'.repeat(32)}`;

export async function tempDir(prefix = 'lazybro-own-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export function testConfig(dataDir: string, overrides: Partial<BroConfig> = {}): BroConfig {
  return {
    dataDir,
    shareDir: path.join(dataDir, 'share'),
    port: 3789,
    label: 'Alex',
    pollIntervalMs: 45_000,
    maxTransferKBps: 0,
    hostBaseUrl: 'http://fake-host.invalid',
    outboundToken: TEST_TOKEN,
    localPeerId: 'local-1',
    remotePeerId: 'remote-1',
    remoteLabel: 'Juan',
    quotaBytes: 10 * 1024 * 1024 * 1024,
    ageRecipient: null,
    clientId: 'test-client-id-0000000',
    keyBackupConfirmedAt: null,
    hostStoreLimitBytes: null,
    hostAcceptBackups: null,
    hostStoredBytes: 0,
    autostartPrompted: false,
    onboardingDone: true,
    openUiOnStart: false,
    localApiToken: 'test-local-api-token-0123456789abcdef',
    ...overrides,
  };
}

export type FakeHost = {
  url: string;
  objects: Map<string, Uint8Array>;
  /** Replies with 403 to uploads while true (host paused backups). */
  paused: { value: boolean };
  /** Make the next N uploads fail with 503 (transient). */
  failPuts: { remaining: number };
  /** Make the next N uploads store the object and then reply 503 (lost reply). */
  loseReplies: { remaining: number };
  /** Reject every request with 401 (token revoked). */
  revoked: { value: boolean };
  /** Fail every request at the network level, as if the host were switched off. */
  offline: { value: boolean };
  /** Quota in bytes; change it mid-test to simulate a fuller or emptier host. */
  quota: { value: number };
  quotaBytes: number;
  requests: Array<{ method: string; path: string; headers: Record<string, string> }>;
  stop(): void;
  totalBytes(): number;
};

/** Start the fake host on a random loopback port. */
export function startFakeHost(options: { quotaBytes?: number } = {}): FakeHost {
  const objects = new Map<string, Uint8Array>();
  const paused = { value: false };
  const failPuts = { remaining: 0 };
  const loseReplies = { remaining: 0 };
  const revoked = { value: false };
  const offline = { value: false };
  const quota = { value: options.quotaBytes ?? 10 * 1024 * 1024 * 1024 };
  const requests: Array<{ method: string; path: string; headers: Record<string, string> }> = [];
  const usedBytes = () => [...objects.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({
        method: req.method,
        path: url.pathname + url.search,
        headers: Object.fromEntries(req.headers.entries()),
      });
      if (revoked.value) return json({ error: 'revoked' }, 401);
      if (req.headers.get('authorization') !== `Bearer ${TEST_TOKEN}`) return json({ error: 'unauthorized' }, 401);
      if (!url.pathname.startsWith('/api/peers/store')) return json({ error: 'nope' }, 404);

      if (req.method === 'PUT') {
        const key = url.searchParams.get('key') ?? '';
        if (paused.value) return json({ error: 'paused' }, 403);
        if (!/^v1\/[fk]\//.test(key)) return json({ error: 'bad key' }, 400);
        const bytes = new Uint8Array(await req.arrayBuffer());
        const declared = Number(req.headers.get('content-length'));
        if (declared !== bytes.byteLength) return json({ error: 'length mismatch' }, 400);
        const sha = createHash('sha256').update(bytes).digest('hex');
        const claimed = req.headers.get('x-lazybro-sha256');
        if (claimed && claimed !== sha) return json({ error: 'checksum mismatch' }, 422);
        if (req.headers.get('x-lazybro-create-only') === '1' && objects.has(key)) {
          return json({ error: 'exists' }, 409);
        }
        if (usedBytes() + bytes.byteLength > quota.value) return json({ error: 'Peer quota exceeded' }, 400);
        if (failPuts.remaining > 0) {
          failPuts.remaining -= 1;
          return json({ error: 'busy' }, 503);
        }
        objects.set(key, bytes);
        if (loseReplies.remaining > 0) {
          loseReplies.remaining -= 1;
          return json({ error: 'lost' }, 503);
        }
        return json({ size: bytes.byteLength, usedBytes: usedBytes(), sha256: sha });
      }

      if (req.method === 'GET' && url.searchParams.has('key')) {
        const bytes = objects.get(url.searchParams.get('key') ?? '');
        if (!bytes) return json({ error: 'not found' }, 404);
        return new Response(Buffer.from(bytes), {
          status: 200,
          headers: { 'Content-Length': String(bytes.byteLength) },
        });
      }

      if (req.method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 500), 500);
        const cursor = url.searchParams.get('cursor') ?? '';
        const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
        const start = cursor ? keys.findIndex((key) => key > cursor) : 0;
        const from = start < 0 ? keys.length : start;
        const page = keys.slice(from, from + limit);
        const next = from + limit < keys.length ? page[page.length - 1]! : null;
        return json({
          peerId: 'peer-1',
          quotaBytes: quota.value,
          usedBytes: usedBytes(),
          // The owner's byte cap is not set in the harness (the 20 000 is an object-count limit).
          storeLimitBytes: null,
          acceptBackups: !paused.value,
          objects: page.map((key) => ({ key, size: objects.get(key)!.byteLength, mtime: 0 })),
          nextCursor: next,
        });
      }

      if (req.method === 'DELETE') {
        const key = url.searchParams.get('key') ?? '';
        if (!objects.delete(key)) return json({ error: 'not found' }, 404);
        return json({ deleted: 1, usedBytes: usedBytes() });
      }

      if (req.method === 'POST' && url.pathname === '/api/peers/store/delete') {
        const body = (await req.json()) as { keys: string[] };
        let deleted = 0;
        for (const key of body.keys) if (objects.delete(key)) deleted += 1;
        return json({ deleted, usedBytes: usedBytes() });
      }

      return json({ error: 'nope' }, 404);
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    objects,
    paused,
    failPuts,
    loseReplies,
    revoked,
    offline,
    quota,
    quotaBytes: quota.value,
    requests,
    stop: () => server.stop(true),
    totalBytes: usedBytes,
  };
}

/**
 * Host calls go to the fake host over real HTTP. The production transport
 * refuses loopback addresses (SSRF guard), so tests inject plain fetch.
 */
export function fetchToHost(host: FakeHost): NonNullable<OwnServiceOptions['fetch']> {
  return (url, init) => {
    if (host.offline.value) return Promise.reject(new TypeError('fetch failed: connection refused'));
    const target = url.replace('http://fake-host.invalid', host.url);
    const headers = new Headers();
    for (const [name, value] of Object.entries(init.headers as Record<string, string>)) {
      if (name.toLowerCase() === 'content-length') continue;
      headers.set(name, value);
    }
    const body = init.body as unknown as BodyInit | null | undefined;
    return fetch(target, {
      method: init.method,
      headers,
      body,
      signal: init.signal ?? undefined,
    });
  };
}

export type Rig = {
  dataDir: string;
  cfg: BroConfig;
  host: FakeHost;
  db: Database;
  service: ReturnType<typeof createOwnService>;
  stop(): Promise<void>;
};

/** A complete own-backup setup against a fake host, in a fresh temp dir. */
export async function makeRig(options: {
  cfg?: Partial<BroConfig>;
  partBytes?: number;
  retryDelaysMs?: number[];
  now?: () => Date;
  quotaBytes?: number;
  configure?: (cfg: BroConfig) => void;
  hostOverride?: FakeHost;
} = {}): Promise<Rig> {
  const dataDir = await tempDir();
  const cfg = testConfig(dataDir, options.cfg);
  await fs.mkdir(path.join(dataDir, 'share'), { recursive: true });
  const host = options.hostOverride ?? startFakeHost({ quotaBytes: options.quotaBytes });
  options.configure?.(cfg);
  // Each rig gets its own handle: the production getDb() singleton would share
  // one catalog between installs that a test runs side by side.
  const db = new Database(dbPath(cfg));
  db.exec('PRAGMA foreign_keys = ON');
  migrateDb(db);
  const service = createOwnService({
    db,
    getCfg: () => cfg,
    saveCfg: () => {},
    fetch: fetchToHost(host),
    sleep: async () => {},
    retryDelaysMs: options.retryDelaysMs ?? [0, 0, 0, 0],
    now: options.now,
    partBytes: options.partBytes ?? 64 * 1024,
    tickMs: 60 * 60 * 1000,
    log: () => {},
  });
  return {
    dataDir,
    cfg,
    host,
    db,
    service,
    async stop() {
      service.stop();
      db.close();
      if (!options.hostOverride) host.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}

/** Make a folder with nested files, unicode names, an empty folder and a link. */
export async function makeSourceTree(root: string): Promise<void> {
  await fs.mkdir(path.join(root, 'sub', 'deep'), { recursive: true });
  await fs.mkdir(path.join(root, 'empty'), { recursive: true });
  await fs.mkdir(path.join(root, 'ñandú'), { recursive: true });
  await fs.writeFile(path.join(root, 'a.txt'), 'hello\n');
  await fs.writeFile(path.join(root, 'ñandú', 'ü.txt'), 'unicode name\n');
  // Random bytes: constant data compresses to almost nothing and would not split into parts.
  await fs.writeFile(path.join(root, 'sub', 'deep', 'f.bin'), randomBytes(300_000));
  await fs.writeFile(path.join(root, 'big.bin'), randomBytes(200_000));
  await fs.symlink('a.txt', path.join(root, 'link-in'));
}

/** Every regular file and directory under root, as a sorted comparable list. */
export async function treeSnapshot(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, rel: string) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push(`dir ${childRel}`);
        await walk(full, childRel);
      } else if (entry.isSymbolicLink()) {
        out.push(`link ${childRel} -> ${await fs.readlink(full)}`);
      } else {
        const bytes = await fs.readFile(full);
        out.push(`file ${childRel} ${bytes.byteLength} ${createHash('sha256').update(bytes).digest('hex')}`);
      }
    }
  };
  await walk(root, '');
  return out;
}
