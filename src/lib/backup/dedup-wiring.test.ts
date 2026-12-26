import { afterAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import * as dbSchema from '@/lib/db/schema';
import { Database } from 'bun:sqlite';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { gunzipSync } from 'zlib';

process.env.NEXT_RUNTIME = 'nodejs';

const previousDatabaseUrl = process.env.DATABASE_URL;
const previousStorage = process.env.BACKUP_STORAGE_PATH;
const previousAllow = process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-wiring-'));
const storageRoot = path.join(root, 'backups');
await fs.mkdir(storageRoot, { recursive: true });
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
process.env.BACKUP_STORAGE_PATH = storageRoot;
delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;

// Own client + mocked `@/lib/db` (same pattern as the other real-DB tests):
// in a non-isolated `bun test` the shared singleton may already point at
// another file's database or be closed by it.
const realDbExports = { ...(await import('@/lib/db')) };
const dbClient = createClient({ url: process.env.DATABASE_URL!, timeout: 5000 });
const db = drizzle(dbClient, { schema: dbSchema });
mock.module('@/lib/db', () => ({ db }));
afterAll(() => {
  mock.module('@/lib/db', () => realDbExports);
  dbClient.close();
});
const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const { backupConfigs, backupHistory, ageKeys } = await import('@/lib/db/schema');
const { generateAgeKeyPair } = await import('@/lib/crypto/age');
const { decryptLocalFile } = await import('@/lib/crypto/files');
const { CHUNK_STORE_DIR, parseChunkManifest } = await import(
  '@/lib/dedup'
);
const { buildRestoreSnapshot } = await import('./restore-snapshot');
const { landDedupArtifact } = await import('./dedup-landing');
const { acceptingChangedArtifact } = await import('./changed-artifact');
const { isChangedArtifactMessage } = await import('./changed-artifact-text');
const {
  executeBackup,
  executeLinkedCopy,
  resolveLocalPathRestoreTree,
  resolveLocalRestoreArtifact,
  restoreDatabaseBackup,
  restorePathBackup,
} = await import('./index');
import type { BackupConfigWithEndpoints } from './index';

afterAll(async () => {
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (previousStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousStorage;
  if (previousAllow === undefined) delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
  else process.env.ALLOW_ARBITRARY_LOCAL_PATHS = previousAllow;
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

function makeData(seed: number, size = 1024 * 1024): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 0xff;
  };
  let pos = 0;
  while (pos < size) {
    const mode = next() % 3;
    if (mode === 0) {
      const len = Math.min(size - pos, 2048 + next() * 4);
      for (let i = 0; i < len; i += 1) out[pos++] = next();
    } else if (mode === 1) {
      const len = Math.min(size - pos, 1024 + next() * 2);
      out.fill(0, pos, pos + len);
      pos += len;
    } else {
      const len = Math.min(size - pos, 512 + next());
      for (let i = 0; i < len; i += 1) out[pos++] = (pos * 17 + seed) & 0xff;
    }
  }
  return out;
}

function baseConfig(
  overrides: Partial<BackupConfigWithEndpoints> & {
    id: string;
    sourcePath: string;
    destinationPath: string;
  }
): BackupConfigWithEndpoints {
  return {
    name: 'Dedup test',
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    schedule: '0 0 * * *',
    enabled: true,
    enableEncryption: false,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: null,
    destinationPeer: null,
    sourceGitRepo: null,
    ...overrides,
  };
}

async function insertConfig(config: BackupConfigWithEndpoints) {
  await db.insert(backupConfigs).values({
    id: config.id,
    name: config.name,
    sourceKind: config.sourceKind ?? 'local',
    sourceType: config.sourceType ?? 'path',
    sourcePath: config.sourcePath,
    destinationKind: config.destinationKind ?? 'local',
    destinationPath: config.destinationPath,
    schedule: config.schedule,
    enabled: config.enabled,
    enableEncryption: Boolean(config.enableEncryption),
    enableDedup: Boolean(config.enableDedup),
    deleteExtraneous: Boolean(config.deleteExtraneous),
    enableVersioning: Boolean(config.enableVersioning),
    versionsToKeep: config.versionsToKeep ?? 5,
    enableFileRetention: Boolean(config.enableFileRetention),
    ...(config.copyOfConfigId ? { copyOfConfigId: config.copyOfConfigId } : {}),
    ...(config.sourceType === 'database'
      ? {
          dbEngine: config.dbEngine ?? null,
          dbClient: config.dbClient ?? null,
          dbUser: config.dbUser ?? null,
        }
      : {}),
  });
}

async function insertHistory(
  id: string,
  configId: string,
  snapshotSource?: BackupConfigWithEndpoints
) {
  await db.insert(backupHistory).values({
    id,
    configId,
    startTime: new Date(),
    status: 'running',
    ...(snapshotSource
      ? { configSnapshot: JSON.stringify(buildRestoreSnapshot(snapshotSource)) }
      : {}),
  });
}

async function getHistory(id: string) {
  return db.query.backupHistory.findFirst({
    where: (rows, { eq }) => eq(rows.id, id),
  });
}

async function readHistory(id: string) {
  const row = await getHistory(id);
  if (!row) throw new Error(`Missing history row ${id}`);
  return row;
}

async function runBackup(config: BackupConfigWithEndpoints, historyId: string) {
  const existing = await db.query.backupConfigs.findFirst({
    where: (rows, { eq }) => eq(rows.id, config.id),
  });
  if (!existing) await insertConfig(config);
  await insertHistory(historyId, config.id, config);
  await executeBackup(config, historyId);
  return readHistory(historyId);
}

async function storeFilesUnder(baseDir: string): Promise<string[]> {
  const storeDir = path.join(baseDir, CHUNK_STORE_DIR);
  const out: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), entryRel);
      else if (entry.isFile()) out.push(entryRel);
    }
  };
  await walk(storeDir, '');
  return out.sort();
}

async function backdateChunkStore(baseDir: string, olderThanMs: number) {
  const storeDir = path.join(baseDir, CHUNK_STORE_DIR);
  const old = new Date(Date.now() - olderThanMs);
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile()) await fs.utimes(fullPath, old, old);
    }
  };
  await walk(storeDir);
}

function makeIncompressibleData(seed: number, size: number): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

describe('dedup path backups', () => {
  test('path + dedup: first/second run reuse chunks, restore and download work', async () => {
    const sourceDir = path.join(root, 'path-src');
    const destDir = path.join(storageRoot, 'path-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    const big = makeData(11, 2 * 1024 * 1024);
    await fs.writeFile(path.join(sourceDir, 'a-big.bin'), big);
    await fs.writeFile(path.join(sourceDir, 'z-small.txt'), 'version one\n');

    const config = baseConfig({
      id: 'cfg-path-dedup',
      name: 'Path dedup',
      sourcePath: sourceDir,
      destinationPath: destDir,
      enableDedup: true,
    });
    const history = await runBackup(config, 'hist-path-dedup-1');
    expect(history.status).toBe('success');
    expect(history.artifactPath).toBe(
      path.join(destDir, 'path-dedup.tar.gz.chunks.json')
    );
    expect(history.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(history.fileCount).toBe(1);
    expect(history.totalSize).toBeGreaterThan(0);
    expect(history.transferredSize).toBeGreaterThan(0);
    expect(history.logOutput).toContain('Deduplicated storage:');
    expect(history.logOutput).toContain('Archive built from source listing (tar-member-fastcdc-v1)');
    expect(history.logOutput).toContain('Incremental source:');
    expect(history.logOutput).toContain('2 files fetched');
    expect(history.logOutput).toContain('Archive: path-dedup.tar.gz');
    // Local chunk stores are already local: no index cache line.
    expect(history.logOutput).not.toContain('Index cache:');
    expect(history.logOutput).toContain('Size:');
    expect(
      (
        await fs.stat(
          path.join(root, 'cache', 'dedup-catalog', 'cfg-path-dedup.ndjson.gz')
        )
      ).isFile()
    ).toBe(true);
    expect((await fs.stat(path.join(destDir, CHUNK_STORE_DIR))).isDirectory()).toBe(
      true
    );
    const manifest1 = parseChunkManifest(
      await fs.readFile(history.artifactPath!)
    );
    expect(manifest1.archive).toBe('path-dedup.tar.gz');
    expect(manifest1.encryption).toBeNull();
    expect(manifest1.chunker.algorithm).toBe('tar-member-fastcdc-v1');
    const files1 = await storeFilesUnder(destDir);
    expect(files1.some((name) => name.startsWith('packs/') && name.endsWith('.pack'))).toBe(
      true
    );
    expect(files1.some((name) => name.startsWith('index/') && name.endsWith('.idx'))).toBe(
      true
    );
    expect(manifest1.version).toBe(2);

    // Small change at the end of the archive → mostly reused chunks.
    await fs.writeFile(path.join(sourceDir, 'z-small.txt'), 'version two\n');
    const history2 = await runBackup(config, 'hist-path-dedup-2');
    expect(history2.status).toBe('success');
    const manifest2 = parseChunkManifest(
      await fs.readFile(history2.artifactPath!)
    );
    const ids1 = new Set(manifest1.chunks);
    const newIds = manifest2.chunks.filter((id) => !ids1.has(id));
    expect(newIds.length).toBeGreaterThan(0);
    expect(newIds.length).toBeLessThan(manifest2.chunks.length);
    expect(history2.transferredSize!).toBeLessThan(history.totalSize!);
    expect(history2.totalSize).toBeGreaterThan(0);
    expect(history2.logOutput).toContain('1 files fetched');
    expect(history2.logOutput).toContain('1 reused from catalog');

    // Restore the path tree from the manifest.
    const restoreTarget = path.join(root, 'path-restore');
    const restored = await restorePathBackup('hist-path-dedup-2', {
      confirm: true,
      targetPath: restoreTarget,
      allowRetarget: true,
    });
    expect(restored.targetPath).toBe(restoreTarget);
    expect(
      (await fs.readFile(path.join(restoreTarget, 'a-big.bin'))).equals(big)
    ).toBe(true);
    expect(
      await fs.readFile(path.join(restoreTarget, 'z-small.txt'), 'utf8')
    ).toBe('version two\n');

    // Download materializes a valid .tar.gz.
    const downloaded = await resolveLocalRestoreArtifact({
      artifactPath: history2.artifactPath!,
      destinationKind: 'local',
      enableDedup: true,
      expectedSha256: history2.artifactSha256,
      decrypt: false,
    });
    try {
      expect(downloaded.localPath.endsWith('path-dedup.tar.gz')).toBe(true);
      const gz = await fs.readFile(downloaded.localPath);
      expect(gz[0]).toBe(0x1f);
      expect(gz[1]).toBe(0x8b);
      expect(gunzipSync(gz).length).toBeGreaterThan(0);
    } finally {
      if (downloaded.tempDir) {
        await fs.rm(downloaded.tempDir, { recursive: true, force: true });
      }
    }
  });

  test('local SQLite database + dedup restores the same rows', async () => {
    const dbPath = path.join(root, 'app.db');
    const destDir = path.join(storageRoot, 'sqlite-dest');
    const source = new Database(dbPath, { create: true });
    source.run('CREATE TABLE t (x INTEGER)');
    source.run('INSERT INTO t VALUES (7)');
    source.close();

    const config = baseConfig({
      id: 'cfg-sqlite-dedup',
      name: 'SQLite dedup',
      sourcePath: dbPath,
      destinationPath: destDir,
      sourceType: 'database',
      dbEngine: 'sqlite',
      dbClient: 'native',
      dbUser: 'sqlite',
      enableDedup: true,
    });
    const history = await runBackup(config, 'hist-sqlite-dedup');
    expect(history.status).toBe('success');
    expect(history.artifactPath).toBe(
      path.join(destDir, 'app.sqlite.gz.chunks.json')
    );
    expect(history.logOutput).toContain('Database Dump Backup');
    expect(history.logOutput).toContain('Engine: sqlite');
    expect((await fs.stat(path.join(destDir, CHUNK_STORE_DIR))).isDirectory()).toBe(
      true
    );

    const restoredPath = path.join(root, 'restored-app.db');
    await restoreDatabaseBackup('hist-sqlite-dedup', {
      confirm: true,
      databaseName: restoredPath,
      allowRetarget: true,
    });
    const restored = new Database(restoredPath, { readonly: true });
    const row = restored.query('SELECT x FROM t').get() as { x: number };
    restored.close();
    expect(row.x).toBe(7);
  });

  test('encrypted + dedup encrypts chunks individually; restore and download decrypt', async () => {
    const key = await generateAgeKeyPair();
    await db.insert(ageKeys).values({
      id: 'age-key-dedup',
      label: 'Dedup test key',
      identity: key.identity,
      recipient: key.recipient,
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const sourceDir = path.join(root, 'enc-src');
    const destDir = path.join(storageRoot, 'enc-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'secret.bin'), makeData(21, 700 * 1024));
    await fs.writeFile(path.join(sourceDir, 'note.txt'), 'top secret\n');

    const config = baseConfig({
      id: 'cfg-enc-dedup',
      name: 'Encrypted dedup',
      sourcePath: sourceDir,
      destinationPath: destDir,
      enableEncryption: true,
      enableDedup: true,
    });
    const history = await runBackup(config, 'hist-enc-dedup-1');
    expect(history.status).toBe('success');
    expect(history.artifactPath).toBe(
      path.join(destDir, 'encrypted-dedup.tar.gz.chunks.json')
    );
    expect(history.logOutput).toContain('Encryption: age');
    expect(history.logOutput).toContain('Deduplicated storage:');

    const manifest = parseChunkManifest(await fs.readFile(history.artifactPath!));
    expect(manifest.encryption).toBe('age');
    expect(manifest.archive).toBe('encrypted-dedup.tar.gz');
    expect(manifest.chunker.algorithm).toBe('tar-member-fastcdc-v1');
    expect(manifest.rawSize).toBeUndefined();
    const files = await storeFilesUnder(destDir);
    const packFiles = files.filter((name) => name.startsWith('packs/'));
    const indexFiles = files.filter((name) => name.startsWith('index/'));
    expect(packFiles.length).toBeGreaterThan(0);
    expect(indexFiles.length).toBe(packFiles.length);
    for (const name of packFiles) {
      expect(name.endsWith('.pack')).toBe(true);
      const bytes = await fs.readFile(path.join(destDir, CHUNK_STORE_DIR, name));
      expect(bytes.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(false);
      expect(bytes.toString('utf8').startsWith('age-encryption.org/v1')).toBe(true);
    }
    for (const name of indexFiles) {
      expect(name.endsWith('.idx.age')).toBe(true);
      const bytes = await fs.readFile(path.join(destDir, CHUNK_STORE_DIR, name));
      expect(bytes.toString('utf8').startsWith('age-encryption.org/v1')).toBe(true);
    }
    const topLevel = (await fs.readdir(destDir)).sort();
    expect(topLevel).toEqual([CHUNK_STORE_DIR, 'encrypted-dedup.tar.gz.chunks.json']);

    const restoreTarget = path.join(root, 'enc-restore');
    await restorePathBackup(history.id, {
      confirm: true,
      targetPath: restoreTarget,
      allowRetarget: true,
    });
    expect(
      await fs.readFile(path.join(restoreTarget, 'note.txt'), 'utf8')
    ).toBe('top secret\n');
    expect(
      (await fs.readFile(path.join(restoreTarget, 'secret.bin'))).equals(
        await fs.readFile(path.join(sourceDir, 'secret.bin'))
      )
    ).toBe(true);

    const downloaded = await resolveLocalRestoreArtifact({
      artifactPath: history.artifactPath!,
      destinationKind: 'local',
      enableDedup: true,
      expectedSha256: history.artifactSha256,
      decrypt: false,
    });
    try {
      expect(downloaded.localPath.endsWith('encrypted-dedup.tar.gz.age')).toBe(true);
      const decryptOut = path.join(root, 'downloaded-decrypted.tar.gz');
      await decryptLocalFile(downloaded.localPath, [key.identity], decryptOut);
      const plain = await fs.readFile(decryptOut);
      expect(plain[0]).toBe(0x1f);
      expect(plain[1]).toBe(0x8b);
      expect(gunzipSync(plain).length).toBeGreaterThan(0);
    } finally {
      if (downloaded.tempDir) {
        await fs.rm(downloaded.tempDir, { recursive: true, force: true });
      }
    }
  });

  test('version retention + GC removes chunks unique to a pruned version', async () => {
    const sourceDir = path.join(root, 'ret-src');
    const destDir = path.join(storageRoot, 'ret-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    const dataFile = path.join(sourceDir, 'data.bin');

    const config = baseConfig({
      id: 'cfg-ret-dedup',
      name: 'Retention dedup',
      sourcePath: sourceDir,
      destinationPath: destDir,
      enableVersioning: true,
      versionsToKeep: 2,
      enableDedup: true,
    });
    await insertConfig(config);

    const versionDirs: string[] = [];
    let filesAfterV1: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      await fs.writeFile(dataFile, makeIncompressibleData(100 + i, 900 * 1024));
      if (i === 3) {
        // Old packs/indexes may be GC'd only after the default 1 h grace period.
        await backdateChunkStore(destDir, 2 * 60 * 60 * 1000);
      }
      const historyId = `hist-ret-dedup-${i}`;
      await insertHistory(historyId, config.id);
      await executeBackup(config, historyId);
      const versions = (
        await fs.readdir(destDir, { withFileTypes: true })
      )
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort();
      if (i === 1) {
        expect(versions).toHaveLength(1);
        versionDirs.push(versions[0]!);
        filesAfterV1 = await storeFilesUnder(destDir);
        expect(filesAfterV1.length).toBeGreaterThan(0);
      } else if (i === 2) {
        expect(versions).toHaveLength(2);
        versionDirs.push(versions.find((name) => name !== versionDirs[0])!);
      } else {
        expect(versions).toHaveLength(2);
      }
      const currentVersion =
        i === 1
          ? versionDirs[0]!
          : i === 2
            ? versionDirs[1]!
            : versions.find((name) => !versionDirs.includes(name))!;
      const manifestFile = path.join(
        destDir,
        currentVersion,
        'retention-dedup.tar.gz.chunks.json'
      );
      parseChunkManifest(await fs.readFile(manifestFile));
    }

    const versionsAfter = (
      await fs.readdir(destDir, { withFileTypes: true })
    )
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
    expect(versionsAfter).toHaveLength(2);
    expect(versionsAfter).not.toContain(versionDirs[0]);

    // Version 1's data is disjoint from versions 2 and 3, so its packs/indexes
    // became fully dead when its manifest was pruned and GC removed them.
    for (const name of filesAfterV1) {
      await expect(
        fs.stat(path.join(destDir, CHUNK_STORE_DIR, name))
      ).rejects.toThrow();
    }
    const remainingFiles = await storeFilesUnder(destDir);
    expect(remainingFiles.length).toBeGreaterThan(0);
    for (const name of remainingFiles) {
      expect(name.startsWith('packs/') || name.startsWith('index/')).toBe(true);
    }

    const firstHistory = await readHistory('hist-ret-dedup-1');
    expect(firstHistory.artifactRemoved).toBe(true);
    const thirdHistory = await readHistory('hist-ret-dedup-3');
    expect(thirdHistory.status).toBe('success');
    expect(thirdHistory.logOutput).toContain('Chunk GC:');
    expect(thirdHistory.logOutput).toContain('pack');
  });
});

describe('linked copies with dedup', () => {
  test('parent dedup → plain copy and dedup copy both restore; copy keeps its own flag', async () => {
    const sourceDir = path.join(root, 'parent-src');
    const parentDest = path.join(storageRoot, 'parent-dedup-dest');
    const plainCopyDest = path.join(storageRoot, 'copy-plain-dest');
    const dedupCopyDest = path.join(storageRoot, 'copy-dedup-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    const content = makeData(41, 600 * 1024);
    await fs.writeFile(path.join(sourceDir, 'data.bin'), content);

    const parent = baseConfig({
      id: 'cfg-parent-dedup',
      name: 'Parent tree',
      sourcePath: sourceDir,
      destinationPath: parentDest,
      enableDedup: true,
    });
    const parentHistory = await runBackup(parent, 'hist-parent-dedup');
    expect(parentHistory.status).toBe('success');
    expect(parentHistory.artifactPath).toBe(
      path.join(parentDest, 'parent-tree.tar.gz.chunks.json')
    );

    const plainCopy = baseConfig({
      id: 'cfg-copy-plain',
      name: 'Copy plain',
      copyOfConfigId: parent.id,
      sourcePath: 'linked-copy',
      destinationPath: plainCopyDest,
      enableDedup: false,
    });
    await insertConfig(plainCopy);
    await insertHistory('hist-copy-plain', plainCopy.id);
    await executeLinkedCopy(plainCopy, 'hist-copy-plain', {
      parentConfig: parent,
      parentSnapshot: buildRestoreSnapshot(parent),
      parentRun: {
        id: parentHistory.id,
        artifactPath: parentHistory.artifactPath!,
        artifactSha256: parentHistory.artifactSha256,
      },
    });
    const plainHistory = await readHistory('hist-copy-plain');
    expect(plainHistory.status).toBe('success');
    expect(plainHistory.artifactPath).toBe(
      path.join(plainCopyDest, 'parent-tree.tar.gz')
    );
    const plainArchive = await fs.readFile(plainHistory.artifactPath!);
    expect(plainArchive[0]).toBe(0x1f);
    expect(plainArchive[1]).toBe(0x8b);
    expect(gunzipSync(plainArchive).length).toBeGreaterThan(0);
    await expect(fs.stat(path.join(plainCopyDest, CHUNK_STORE_DIR))).rejects.toThrow();

    const dedupCopy = baseConfig({
      id: 'cfg-copy-dedup',
      name: 'Copy dedup',
      copyOfConfigId: parent.id,
      sourcePath: 'linked-copy',
      destinationPath: dedupCopyDest,
      enableDedup: true,
    });
    await insertConfig(dedupCopy);
    await insertHistory('hist-copy-dedup', dedupCopy.id);
    await executeLinkedCopy(dedupCopy, 'hist-copy-dedup', {
      parentConfig: parent,
      parentSnapshot: buildRestoreSnapshot(parent),
      parentRun: {
        id: parentHistory.id,
        artifactPath: parentHistory.artifactPath!,
        artifactSha256: parentHistory.artifactSha256,
      },
    });
    const dedupHistory = await readHistory('hist-copy-dedup');
    expect(dedupHistory.status).toBe('success');
    expect(dedupHistory.artifactPath).toBe(
      path.join(dedupCopyDest, 'parent-tree.tar.gz.chunks.json')
    );
    expect(dedupHistory.fileCount).toBe(1);
    expect(dedupHistory.logOutput).toContain('Linked copy of "Parent tree"');
    expect(dedupHistory.logOutput).toContain('Deduplicated storage:');
    expect((await fs.stat(path.join(dedupCopyDest, CHUNK_STORE_DIR))).isDirectory()).toBe(
      true
    );

    const tree = await resolveLocalPathRestoreTree({
      artifactPath: dedupHistory.artifactPath!,
      destinationKind: 'local',
      enableDedup: true,
      expectedSha256: dedupHistory.artifactSha256,
    });
    try {
      expect(
        (await fs.readFile(path.join(tree.treePath, 'data.bin'))).equals(content)
      ).toBe(true);
    } finally {
      if (tree.tempDir) {
        await fs.rm(tree.tempDir, { recursive: true, force: true });
      }
    }
  });

  test('linked copy from a versioned path parent keeps a stable dedup catalog across parent versions', async () => {
    const { readDedupCatalog } = await import('@/lib/dedup/catalog');
    const sourceDir = path.join(root, 'parent-versioned-src');
    const parentDest = path.join(storageRoot, 'parent-versioned-dest');
    const copyDest = path.join(storageRoot, 'copy-versioned-dedup-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'stable.bin'), makeData(51, 300 * 1024));
    await fs.writeFile(path.join(sourceDir, 'note.txt'), 'v1\n');

    const parent = baseConfig({
      id: 'cfg-parent-versioned',
      name: 'Parent versioned',
      sourcePath: sourceDir,
      destinationPath: parentDest,
      enableDedup: false,
      enableVersioning: true,
      versionsToKeep: 5,
    });
    const run1 = await runBackup(parent, 'hist-parent-versioned-1');
    expect(run1.status).toBe('success');

    const copy = baseConfig({
      id: 'cfg-copy-versioned-dedup',
      name: 'Copy versioned dedup',
      copyOfConfigId: parent.id,
      sourcePath: 'linked-copy',
      destinationPath: copyDest,
      enableDedup: true,
      enabled: false,
    });
    await insertConfig(copy);
    await insertHistory('hist-copy-versioned-1', copy.id, copy);
    await executeLinkedCopy(copy, 'hist-copy-versioned-1', {
      parentConfig: parent,
      parentSnapshot: buildRestoreSnapshot(parent),
      parentRun: { id: run1.id, artifactPath: run1.artifactPath!, artifactSha256: run1.artifactSha256 },
    });
    const copy1 = await readHistory('hist-copy-versioned-1');
    expect(copy1.status).toBe('success');
    expect(copy1.logOutput).toContain('2 files fetched');
    const catalogPath = path.join(root, 'cache', 'dedup-catalog', `${copy.id}.ndjson.gz`);
    const catalog1 = await readDedupCatalog(copy.id);
    expect(catalog1.status).toBe('ok');
    if (catalog1.status === 'ok') {
      expect(catalog1.catalog.sourceKind).toBe(`linked-copy:${parent.id}`);
      expect(catalog1.catalog.sourcePath).toBe(path.resolve(parentDest));
      expect(catalog1.catalog.rootName).toBe('parent-versioned-src');
    }
    expect((await fs.stat(catalogPath)).isFile()).toBe(true);

    await fs.writeFile(path.join(sourceDir, 'note.txt'), 'v2\n');
    const run2 = await runBackup(parent, 'hist-parent-versioned-2');
    expect(run2.artifactPath).not.toBe(run1.artifactPath);
    await insertHistory('hist-copy-versioned-2', copy.id, copy);
    await executeLinkedCopy(copy, 'hist-copy-versioned-2', {
      parentConfig: parent,
      parentSnapshot: buildRestoreSnapshot(parent),
      parentRun: { id: run2.id, artifactPath: run2.artifactPath!, artifactSha256: run2.artifactSha256 },
    });
    const copy2 = await readHistory('hist-copy-versioned-2');
    expect(copy2.status).toBe('success');
    expect(copy2.logOutput).not.toContain('catalog reset');
    expect(copy2.logOutput).toContain('Incremental source: 2 entries listed');
    expect(copy2.logOutput).toContain('Deduplicated storage:');
  });
});

describe('dedup hardening (A4/B2/B3/B6/B7)', () => {
  test('B2 landDedupArtifact rejects non-normalized server/S3 paths as a config error', async () => {
    const serverError = await landDedupArtifact({
      localFilePath: path.join(root, 'unused.sql.gz'),
      archiveName: 'unused.sql.gz',
      destinationKind: 'server',
      destinationPath: '/backups//web',
      destinationServer: null,
      configId: 'cfg-b2',
      encrypt: false,
    }).catch((error: unknown) => error);
    expect(serverError).toBeInstanceOf(Error);
    expect((serverError as Error).message).toMatch(/normalized destination path/i);

    const s3Error = await landDedupArtifact({
      localFilePath: path.join(root, 'unused.sql.gz'),
      archiveName: 'unused.sql.gz',
      destinationKind: 's3',
      destinationPath: 'prod/./db',
      configId: 'cfg-b2',
      encrypt: false,
    }).catch((error: unknown) => error);
    expect(s3Error).toBeInstanceOf(Error);
    expect((s3Error as Error).message).toMatch(/normalized destination path/i);
  });

  test('a later run of a non-versioned backup can be restored from an older record', async () => {
    const pair = await generateAgeKeyPair();
    await db.insert(ageKeys).values({
      id: 'changed-key',
      label: 'changed',
      identity: pair.identity,
      recipient: pair.recipient,
      status: 'active',
    });
    try {
      for (const dedup of [true, false]) {
        const name = `changed-${dedup ? 'dedup' : 'age'}`;
        const sourceDir = path.join(root, `${name}-src`);
        await fs.mkdir(sourceDir, { recursive: true });
        await fs.writeFile(path.join(sourceDir, 'a.txt'), 'old');
        const config = baseConfig({
          id: name,
          name,
          sourcePath: sourceDir,
          destinationPath: path.join(storageRoot, name),
          enableDedup: dedup,
          enableEncryption: true,
        });
        const older = await runBackup(config, `${name}-1`);
        await fs.writeFile(path.join(sourceDir, 'a.txt'), 'new');
        const newer = await runBackup(config, `${name}-2`);
        expect(newer.artifactPath).toBe(older.artifactPath);
        // What a recovered instance has: only the older record.
        await db
          .update(backupHistory)
          .set({ artifactSha256: older.artifactSha256 })
          .where(eq(backupHistory.id, newer.id));

        const target = path.join(root, `${name}-restore`);
        const restore = () =>
          restorePathBackup(newer.id, { confirm: true, targetPath: target, allowRetarget: true });
        const error = await restore().catch((err: unknown) => err as Error);
        expect(isChangedArtifactMessage((error as Error).message)).toBe(true);
        await expect(fs.access(target)).rejects.toThrow();

        const { log } = await acceptingChangedArtifact(true, undefined, restore);
        expect(log.match(/it was used because the request accepted/g)).toHaveLength(1);
        expect(await fs.readFile(path.join(target, 'a.txt'), 'utf8')).toBe('new');

        // Damage is refused although the caller accepts a changed file.
        const damagedFile = newer.artifactPath!;
        const bytes = await fs.readFile(damagedFile);
        await fs.writeFile(damagedFile, bytes.subarray(0, bytes.length - 40));
        await expect(acceptingChangedArtifact(true, undefined, restore)).rejects.toThrow(
          'could not be verified'
        );
      }
    } finally {
      await db.delete(ageKeys).where(eq(ageKeys.id, 'changed-key'));
    }
  }, 30_000);

  test('A4 local dedup restore checks manifest sha before parsing JSON', async () => {
    const badPath = path.join(root, 'bad-restore.chunks.json');
    await fs.writeFile(badPath, '{not json');
    const error = await resolveLocalRestoreArtifact({
      artifactPath: badPath,
      destinationKind: 'local',
      enableDedup: true,
      expectedSha256: '0'.repeat(64),
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/integrity check failed/i);
    expect((error as Error).message).not.toMatch(/Invalid chunk manifest/i);
  });

  test('B3 a non-dedup path artifact named *.chunks.json restores and copies as a tree', async () => {
    const sourceDir = path.join(root, 'suffix-src');
    const destDir = path.join(storageRoot, 'suffix-dest.chunks.json');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'hello.txt'), 'plain tree\n');
    const config = baseConfig({
      id: 'cfg-suffix-plain',
      name: 'Suffix plain',
      sourcePath: sourceDir,
      destinationPath: destDir,
      enableDedup: false,
    });
    const history = await runBackup(config, 'hist-suffix-plain');
    expect(history.status).toBe('success');
    expect(history.artifactPath?.endsWith('.chunks.json')).toBe(true);

    const restoreTarget = path.join(root, 'suffix-restore');
    await restorePathBackup(history.id, {
      confirm: true,
      targetPath: restoreTarget,
      allowRetarget: true,
    });
    expect(await fs.readFile(path.join(restoreTarget, 'hello.txt'), 'utf8')).toBe(
      'plain tree\n'
    );

    const plainFile = path.join(root, 'plain-file.chunks.json');
    await fs.writeFile(plainFile, 'not a manifest');
    const resolved = await resolveLocalRestoreArtifact({
      artifactPath: plainFile,
      destinationKind: 'local',
    });
    expect(resolved.localPath).toBe(plainFile);
    expect(resolved.tempDir).toBeNull();

    const copyDest = path.join(storageRoot, 'suffix-copy-dest');
    const copy = baseConfig({
      id: 'cfg-suffix-plain-copy',
      name: 'Suffix plain copy',
      copyOfConfigId: config.id,
      sourcePath: 'linked-copy',
      destinationPath: copyDest,
      enableDedup: false,
    });
    await insertConfig(copy);
    await insertHistory('hist-suffix-plain-copy', copy.id);
    await executeLinkedCopy(copy, 'hist-suffix-plain-copy', {
      parentConfig: config,
      parentSnapshot: buildRestoreSnapshot(config),
      parentRun: {
        id: history.id,
        artifactPath: history.artifactPath!,
        artifactSha256: history.artifactSha256,
      },
    });
    const copyHistory = await readHistory('hist-suffix-plain-copy');
    expect(copyHistory.status).toBe('success');
    expect(copyHistory.logOutput || '').not.toContain('Skipped:');
  });

  test('B6 a destination that never used dedup is not probed or GCed', async () => {
    const sourceDir = path.join(root, 'gc-never-src');
    const destDir = path.join(storageRoot, 'gc-never-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'note.txt'), 'plain\n');
    const orphanId = createHash('sha256').update('never-dedup-orphan').digest('hex');
    const orphanPath = path.join(destDir, CHUNK_STORE_DIR, 'packs', `${orphanId}.pack`);
    await fs.mkdir(path.dirname(orphanPath), { recursive: true });
    await fs.writeFile(orphanPath, 'orphan');
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(orphanPath, old, old);

    const config = baseConfig({
      id: 'cfg-gc-never',
      name: 'GC never',
      sourcePath: sourceDir,
      destinationPath: destDir,
      enableDedup: false,
    });
    const history = await runBackup(config, 'hist-gc-never');
    expect(history.status).toBe('success');
    expect(history.logOutput || '').not.toContain('Chunk GC');
    expect((await fs.stat(orphanPath)).isFile()).toBe(true);
  });

  test('B6 GC still runs after dedup is switched off while a dedup history run exists', async () => {
    const sourceDir = path.join(root, 'gc-switch-src');
    const destDir = path.join(storageRoot, 'gc-switch-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'data.bin'), makeData(77, 300 * 1024));
    const dedupConfig = baseConfig({
      id: 'cfg-gc-switch',
      name: 'GC switch',
      sourcePath: sourceDir,
      destinationPath: destDir,
      enableDedup: true,
    });
    const first = await runBackup(dedupConfig, 'hist-gc-switch-1');
    expect(first.status).toBe('success');

    const orphanId = createHash('sha256').update('switch-orphan').digest('hex');
    const orphanPath = path.join(destDir, CHUNK_STORE_DIR, 'packs', `${orphanId}.pack`);
    await fs.mkdir(path.dirname(orphanPath), { recursive: true });
    await fs.writeFile(orphanPath, 'orphan');
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(orphanPath, old, old);

    const plainConfig = { ...dedupConfig, enableDedup: false };
    const second = await runBackup(plainConfig, 'hist-gc-switch-2');
    expect(second.status).toBe('success');
    expect(second.logOutput || '').toContain('Chunk GC: removed');
    await expect(fs.stat(orphanPath)).rejects.toThrow();
  });

  test('B7 resolveLocalRestoreArtifact propagates abort signal into dedup materialization', async () => {
    const sourceDir = path.join(root, 'abort-src');
    const destDir = path.join(storageRoot, 'abort-dest');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'data.bin'), makeData(88, 200 * 1024));
    const config = baseConfig({
      id: 'cfg-abort-dedup',
      name: 'Abort dedup',
      sourcePath: sourceDir,
      destinationPath: destDir,
      enableDedup: true,
    });
    const history = await runBackup(config, 'hist-abort-dedup');
    expect(history.status).toBe('success');
    const controller = new AbortController();
    controller.abort();
    const error = await resolveLocalRestoreArtifact({
      artifactPath: history.artifactPath!,
      destinationKind: 'local',
      enableDedup: true,
      expectedSha256: history.artifactSha256,
      signal: controller.signal,
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/abort/i);
  });
});

describe('full-tar fallback (step 3a)', () => {
  test('a local tree with a non-UTF-8 name streams a full tar: no temp tree/archive, byte-for-byte restore', async () => {
    const sourceDir = path.join(root, 'fulltar-src');
    const destDir = path.join(storageRoot, 'fulltar-dest');
    await fs.mkdir(path.join(sourceDir, 'sub'), { recursive: true });
    const big = makeData(61, 3 * 1024 * 1024);
    await fs.writeFile(path.join(sourceDir, 'sub', 'big.bin'), big);
    await fs.writeFile(path.join(sourceDir, 'plain.txt'), 'plain\n');
    const oddName = Buffer.from([0x6f, 0x64, 0x64, 0x2d, 0xe9, 0x2e, 0x74, 0x78, 0x74]); // "odd-\xe9.txt" (Latin-1)
    await fs.writeFile(Buffer.concat([Buffer.from(`${sourceDir}/`), oddName]), 'latin1 name\n');

    // Watch a TMPDIR set aside for this run: the old fallback staged the
    // whole tree / a .tar.gz there.
    const runTmp = path.join(root, 'fulltar-tmp');
    await fs.mkdir(runTmp, { recursive: true });
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = runTmp;
    const seen = new Set<string>();
    const scan = async (dir: string, depth: number): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        seen.add(entry.name);
        if (entry.isDirectory() && depth < 3) await scan(path.join(dir, entry.name), depth + 1);
      }
    };
    let watching = true;
    const watcher = (async () => {
      while (watching) {
        await scan(runTmp, 0);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    })();
    let history;
    try {
      const config = baseConfig({
        id: 'cfg-fulltar',
        name: 'Full tar',
        sourcePath: sourceDir,
        destinationPath: destDir,
        enableDedup: true,
      });
      history = await runBackup(config, 'hist-fulltar-1');
    } finally {
      watching = false;
      await watcher;
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
    }
    expect(history.status).toBe('success');
    const log = history.logOutput ?? '';
    expect(log).toMatch(
      /Incremental source listing unavailable: .*non-UTF-8.*; streaming a full tar from the source \(no temporary copy\)/
    );
    expect(log).toContain('Archive built from a full source tar stream (tar-member-fastcdc-v1)');
    expect(log).toMatch(/Full source tar: \d+ entries, 3 files/);
    expect(log).not.toContain('using full transfer');
    const offenders = [...seen].filter(
      (name) =>
        name.startsWith('lazybackup-path-') ||
        name.startsWith('lazybackup-enc-') ||
        name.endsWith('.tar.gz')
    );
    expect(offenders).toEqual([]);
    const manifest = parseChunkManifest(await fs.readFile(history.artifactPath!));
    expect(manifest.chunker.algorithm).toBe('tar-member-fastcdc-v1');

    const restoreTarget = path.join(root, 'fulltar-restore');
    await restorePathBackup('hist-fulltar-1', {
      confirm: true,
      targetPath: restoreTarget,
      allowRetarget: true,
    });
    expect((await fs.readFile(path.join(restoreTarget, 'sub', 'big.bin'))).equals(big)).toBe(true);
    expect(await fs.readFile(path.join(restoreTarget, 'plain.txt'), 'utf8')).toBe('plain\n');
    const names = (await fs.readdir(restoreTarget, { encoding: 'buffer' })) as Buffer[];
    expect(names.some((name) => name.equals(oddName))).toBe(true);
    expect(
      await fs.readFile(Buffer.concat([Buffer.from(`${restoreTarget}/`), oddName]), 'utf8')
    ).toBe('latin1 name\n');
  });

  test('a single-file fallback archive restores through the normal path restore tree', async () => {
    const { createFullTarPathProducer } = await import('./full-tar-dedup-path');
    const { streamCommandOutput } = await import('@/lib/ssh/stream-command');
    const { landChunkedArtifact, createLocalChunkStore, chunkManifestName } = await import(
      '@/lib/dedup'
    );
    const dir = path.join(root, 'fulltar-single');
    const destDir = path.join(storageRoot, 'fulltar-single-dest');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'app.db');
    const content = makeData(71, 400 * 1024);
    await fs.writeFile(file, content);
    const producer = createFullTarPathProducer({
      rootName: 'app.db',
      source: {
        kind: 'local',
        sourcePath: file,
        rootType: 'file',
        gzip: false,
        run: (options) =>
          streamCommandOutput({
            argv: ['sh', '-c', options.command],
            stdin: options.stdin,
            signal: options.signal,
            stderrLimit: options.stderrLimit,
            label: options.label,
          }),
      },
      excludePatterns: [],
    });
    const produced = producer.factory({ keyFingerprint: 'none', encrypted: false });
    const landed = await landChunkedArtifact({
      input: { kind: 'members', produce: produced.produce },
      archiveName: 'single.tar.gz',
      store: createLocalChunkStore({ baseDir: destDir }),
      manifestRelPath: chunkManifestName('single.tar.gz'),
      encryption: null,
    });
    const tree = await resolveLocalPathRestoreTree({
      artifactPath: path.join(destDir, landed.manifestRelPath),
      destinationKind: 'local',
      enableDedup: true,
      expectedSha256: landed.manifestSha256,
    });
    try {
      expect(path.basename(tree.treePath)).toBe('app.db');
      expect((await fs.stat(tree.treePath)).isFile()).toBe(true);
      expect((await fs.readFile(tree.treePath)).equals(content)).toBe(true);
    } finally {
      if (tree.tempDir) await fs.rm(tree.tempDir, { recursive: true, force: true });
    }
  });
});
