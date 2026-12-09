import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { configPath, type BroConfig } from './config';
import * as remoteModule from './remote';

// Bun patches the namespace object in place when mocking, so snapshot the real
// exports first and restore from the snapshot.
const realRemote = { ...remoteModule };

const OLD_TOKEN = 'lbpeer_' + 'a'.repeat(64);
const NEW_TOKEN = 'lbpeer_' + 'b'.repeat(64);

let pingBody: Record<string, unknown> = { ok: true };
let workBody: Record<string, unknown> = { pulls: [], recalls: [], deletes: [] };
let authSeen: string[] = [];

mock.module('./remote', () => ({
  safeRemoteFetch: async (url: string, init?: { headers?: Record<string, string> }) => {
    const parsed = new URL(url);
    authSeen.push(String(init?.headers?.Authorization ?? ''));
    if (parsed.pathname === '/api/peers/agent/ping') return Response.json(pingBody);
    if (parsed.pathname === '/api/peers/agent/work') return Response.json(workBody);
    return Response.json({ error: 'not found' }, { status: 404 });
  },
}));

const { applyRotatedToken, parseRotatedToken, syncOnce } = await import('./sync');
const { closeDb } = await import('./db');
const { saveConfig } = await import('./config');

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
    outboundToken: OLD_TOKEN,
    localPeerId: 'local',
    remotePeerId: 'remote',
    remoteLabel: 'host',
    quotaBytes: 10,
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

describe('parseRotatedToken', () => {
  test('accepts a well-formed lbpeer_ token', () => {
    expect(parseRotatedToken({ rotateToken: NEW_TOKEN })).toBe(NEW_TOKEN);
  });

  test('ignores missing, malformed, or non-object bodies', () => {
    expect(parseRotatedToken(null)).toBeNull();
    expect(parseRotatedToken('lbpeer_' + 'b'.repeat(64))).toBeNull();
    expect(parseRotatedToken({})).toBeNull();
    expect(parseRotatedToken({ rotateToken: 'lbpeer_short' })).toBeNull();
    expect(parseRotatedToken({ rotateToken: 'lbpeer_' + 'B'.repeat(64) })).toBeNull();
    expect(parseRotatedToken({ rotateToken: 42 })).toBeNull();
  });
});

describe('applyRotatedToken', () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-rotate-'));
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('saves the rotated token to config and ignores malformed ones', async () => {
    const cfg = testCfg(tmp);
    saveConfig(cfg);

    expect(applyRotatedToken(cfg, { rotateToken: 'nope' })).toBe(false);
    expect(cfg.outboundToken).toBe(OLD_TOKEN);

    expect(applyRotatedToken(cfg, { rotateToken: NEW_TOKEN })).toBe(true);
    expect(cfg.outboundToken).toBe(NEW_TOKEN);

    const onDisk = JSON.parse(await fs.readFile(configPath(tmp), 'utf8')) as BroConfig;
    expect(onDisk.outboundToken).toBe(NEW_TOKEN);
  });
});

describe('LazyBro syncOnce token rotation', () => {
  let tmp: string;
  let cfg: BroConfig;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybro-rotate-sync-'));
    cfg = testCfg(tmp);
    await fs.mkdir(path.join(cfg.shareDir, 'objects'), { recursive: true });
    saveConfig(cfg);
    authSeen = [];
    pingBody = { ok: true };
    workBody = { pulls: [], recalls: [], deletes: [] };
    closeDb();
  });

  afterEach(async () => {
    closeDb();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('a rotateToken on the ping response replaces the outbound token for later requests', async () => {
    pingBody = { ok: true, rotateToken: NEW_TOKEN };
    await syncOnce(cfg);
    expect(cfg.outboundToken).toBe(NEW_TOKEN);
    // Ping went out with the old token; the work request already uses the new one.
    expect(authSeen[0]).toBe(`Bearer ${OLD_TOKEN}`);
    expect(authSeen[1]).toBe(`Bearer ${NEW_TOKEN}`);
    const onDisk = JSON.parse(await fs.readFile(configPath(tmp), 'utf8')) as BroConfig;
    expect(onDisk.outboundToken).toBe(NEW_TOKEN);
  });

  test('a rotateToken on the work response is saved too', async () => {
    workBody = { pulls: [], recalls: [], deletes: [], rotateToken: NEW_TOKEN };
    await syncOnce(cfg);
    expect(cfg.outboundToken).toBe(NEW_TOKEN);
  });

  test('responses without a valid rotateToken keep the current token', async () => {
    pingBody = { ok: true, rotateToken: 'lbpeer_bad' };
    await syncOnce(cfg);
    expect(cfg.outboundToken).toBe(OLD_TOKEN);
  });
});
