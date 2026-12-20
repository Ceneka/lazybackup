import { afterAll, describe, expect, mock, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';

process.env.NEXT_RUNTIME = 'nodejs';

// Bun module mocks are process-wide; clear any mock left by an earlier test file.
mock.restore();

type Row = Record<string, unknown> | null;
let historyFixture: Row = null;
let captured: Record<string, unknown> | null = null;
let resolveOverride: ((options: Record<string, unknown>) => Promise<unknown>) | null = null;

const realAuth = await import(`../../../../../lib/auth/index.ts?real=${Date.now()}`);

mock.module('@/lib/auth', () => ({
  ...realAuth,
  // The route is reached through the auth middleware in production; these
  // tests exercise the download itself.
  resolveAuth: async () => ({ authorized: true, via: 'session' }),
}));

mock.module('@/lib/db', () => ({
  db: {
    query: {
      backupHistory: {
        findFirst: async () => historyFixture,
        findMany: async () => [],
      },
      servers: { findFirst: async () => null },
      s3Profiles: { findFirst: async () => null },
      peers: { findFirst: async () => null },
    },
  },
}));

mock.module('@/lib/backup', () => ({
  resolveRestoreArtifactInput: async (options: Record<string, unknown>) => {
    captured = options;
    if (resolveOverride) return resolveOverride(options);
    return {
      input: { kind: 'file', path: options.artifactPath as string },
      tempDir: null,
      modeLog: null,
      dispose: async () => {},
    };
  },
  loadRestoreEndpointRows: async () => ({
    destinationServer: null,
    destinationS3Profile: null,
    destinationPeer: null,
    sourceServer: null,
    sourceS3Profile: null,
  }),
}));

const { buildRestoreSnapshot } = await import('@/lib/backup/restore-snapshot');
const { restoreRequestError } = await import('@/lib/backup/restore-errors');
const { lazyReadable } = await import('@/lib/backup/restore-input');
const { encryptReadableStream } = await import('@/lib/crypto/files');
const { generateAgeKeyPair } = await import('@/lib/crypto/age');
const age = await import('age-encryption');
const { Readable } = await import('stream');
const { gzipSync } = await import('zlib');
const { GET } = await import('@/app/api/history/[id]/download/route');

function request(id: string): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/history/${id}/download`);
}

afterAll(async () => {
  mock.restore();
  // mock.restore() does not put module mocks back; later files import the real
  // backup and db modules, so restore full copies explicitly.
  const freshBackup = await import(
    `../../../../../lib/backup/index.ts?real=${Date.now()}`
  );
  mock.module('@/lib/backup', () => freshBackup);
  const freshDb = await import(`../../../../../lib/db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
  const freshAuth = await import(`../../../../../lib/auth/index.ts?real=${Date.now()}`);
  mock.module('@/lib/auth', () => freshAuth);
});

describe('GET /api/history/[id]/download', () => {
  test('downloads a lazybackup_instance archive (manual restore path)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-download-instance-'));
    const artifact = path.join(dir, 'lazybackup-instance-2026-01-01.tar.gz.age');
    await fs.writeFile(artifact, 'wrapped-instance-archive');
    try {
      historyFixture = {
        id: 'h-instance',
        status: 'success',
        artifactPath: artifact,
        artifactSha256: null,
        artifactRemoved: false,
        configSnapshot: null,
        backupConfig: {
          sourceType: 'lazybackup_instance',
          sourceKind: 'local',
          sourcePath: 'lazybackup-instance',
          destinationKind: 'local',
          destinationPath: dir,
          destinationServerId: null,
          destinationServer: null,
          destinationS3ProfileId: null,
          destinationS3Profile: null,
          destinationPeerId: null,
          destinationPeer: null,
          serverId: null,
          server: null,
          sourceS3ProfileId: null,
          sourceS3Profile: null,
        },
      };
      captured = null;

      const res = await GET(request('h-instance'), {
        params: Promise.resolve({ id: 'h-instance' }),
      });
      const body = await res.text();

      expect(res.status).toBe(200);
      expect(body).toBe('wrapped-instance-archive');
      expect(captured?.destinationKind).toBe('local');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('resolves the artifact through the run snapshot, not the edited config', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-download-snapshot-'));
    const artifact = path.join(dir, 'app.tar.gz');
    await fs.writeFile(artifact, 'artifact-bytes');
    try {
      const snapshot = buildRestoreSnapshot({
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: '/srv/app',
        destinationKind: 'local',
        destinationPath: '/backups/local',
      });
      historyFixture = {
        id: 'h-download',
        status: 'success',
        artifactPath: artifact,
        artifactSha256: null,
        artifactRemoved: false,
        configSnapshot: JSON.stringify(snapshot),
        backupConfig: {
          // The live config was edited to a friend after the run.
          destinationKind: 'peer',
          destinationPeerId: 'p1',
          destinationPeer: { id: 'p1', name: 'Friend' },
          destinationS3ProfileId: null,
          destinationS3Profile: null,
          destinationServerId: null,
          destinationServer: null,
          serverId: null,
          server: null,
          sourceS3ProfileId: null,
          sourceS3Profile: null,
          sourceKind: 'server',
          sourceType: 'path',
          sourcePath: '/srv/app',
          destinationPath: '/backups/local',
        },
      };
      captured = null;

      const res = await GET(request('h-download'), {
        params: Promise.resolve({ id: 'h-download' }),
      });
      await res.arrayBuffer();

      expect(res.status).toBe(200);
      expect(captured?.destinationKind).toBe('local');
      expect(captured?.destinationPeer).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/history/[id]/download (deduplicated stream mode)', () => {
  const dedupHistory = (id: string) => ({
    id,
    status: 'success',
    artifactPath: '/backups/app/db.sql.gz.chunks.json',
    artifactSha256: null,
    artifactRemoved: false,
    configSnapshot: null,
    backupConfig: {
      sourceType: 'database',
      sourceKind: 'local',
      sourcePath: 'app',
      enableDedup: true,
      destinationKind: 'local',
      destinationPath: '/backups/app',
      destinationServerId: null,
      destinationServer: null,
      destinationS3ProfileId: null,
      destinationS3Profile: null,
      destinationPeerId: null,
      destinationPeer: null,
      serverId: null,
      server: null,
      sourceS3ProfileId: null,
      sourceS3Profile: null,
    },
  });

  test('streams the materialized bytes with an exact Content-Length and disposes', async () => {
    const gz = Buffer.concat([gzipSync(Buffer.from('a'.repeat(5000))), gzipSync(Buffer.from('b'))]);
    let disposed = 0;
    historyFixture = dedupHistory('h-stream');
    resolveOverride = async () => ({
      input: {
        kind: 'stream',
        label: 'db.sql.gz',
        size: gz.length,
        rawSize: 5001,
        open: () => Readable.from([gz.subarray(0, 100), gz.subarray(100)]),
      },
      tempDir: null,
      modeLog: 'Deduplicated download: streaming …',
      dispose: async () => {
        disposed += 1;
      },
    });
    try {
      const res = await GET(request('h-stream'), { params: Promise.resolve({ id: 'h-stream' }) });
      const body = Buffer.from(await res.arrayBuffer());
      expect(res.status).toBe(200);
      expect(body.equals(gz)).toBe(true);
      expect(res.headers.get('content-length')).toBe(String(gz.length));
      expect(res.headers.get('content-disposition')).toContain('db.sql.gz');
      expect(captured?.decrypt).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(disposed).toBe(1);
    } finally {
      resolveOverride = null;
    }
  });

  test('an encrypted manifest streams as .age that decrypts to the same gzip', async () => {
    const gz = gzipSync(Buffer.from('secret dump\n'.repeat(10_000)));
    const { identity, recipient } = await generateAgeKeyPair();
    historyFixture = dedupHistory('h-age');
    resolveOverride = async () => ({
      input: {
        kind: 'stream',
        label: 'db.sql.gz.age',
        size: null,
        rawSize: null,
        open: () => lazyReadable(() => encryptReadableStream(Readable.from([gz]), [recipient])),
      },
      tempDir: null,
      modeLog: null,
      dispose: async () => {},
    });
    try {
      const res = await GET(request('h-age'), { params: Promise.resolve({ id: 'h-age' }) });
      const body = new Uint8Array(await res.arrayBuffer());
      expect(res.status).toBe(200);
      expect(res.headers.get('content-length')).toBeNull();
      expect(res.headers.get('content-disposition')).toContain('db.sql.gz.age');
      const decrypter = new age.Decrypter();
      decrypter.addIdentity(identity);
      const plain = Buffer.from(await decrypter.decrypt(body));
      expect(plain.equals(gz)).toBe(true);
    } finally {
      resolveOverride = null;
    }
  });

  test('a planning error keeps the JSON error response', async () => {
    historyFixture = dedupHistory('h-plan');
    resolveOverride = async () => {
      throw restoreRequestError(
        'Chunk abc referenced by db.sql.gz.chunks.json is missing from local /backups/app',
        'artifact-missing'
      );
    };
    try {
      const res = await GET(request('h-plan'), { params: Promise.resolve({ id: 'h-plan' }) });
      expect(res.status).toBeGreaterThanOrEqual(400);
      const json = (await res.json()) as { error: string };
      expect(json.error).toContain('is missing from');
    } finally {
      resolveOverride = null;
    }
  });

  test('a mid-stream failure errors the body instead of ending it cleanly', async () => {
    historyFixture = dedupHistory('h-mid');
    let disposed = 0;
    resolveOverride = async () => ({
      input: {
        kind: 'stream',
        label: 'db.sql.gz',
        size: 1_000_000,
        rawSize: null,
        open: () => {
          let sent = false;
          return new Readable({
            read() {
              if (!sent) {
                sent = true;
                this.push(Buffer.alloc(1000, 1));
                return;
              }
              this.destroy(new Error('Chunk integrity check failed: chunk x'));
            },
          });
        },
      },
      tempDir: null,
      modeLog: null,
      dispose: async () => {
        disposed += 1;
      },
    });
    try {
      const res = await GET(request('h-mid'), { params: Promise.resolve({ id: 'h-mid' }) });
      expect(res.status).toBe(200);
      await expect(res.arrayBuffer()).rejects.toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(disposed).toBe(1);
    } finally {
      resolveOverride = null;
    }
  });
});
