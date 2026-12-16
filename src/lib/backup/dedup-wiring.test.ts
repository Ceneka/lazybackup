import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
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

const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const { db } = await import('@/lib/db');
const { backupConfigs, backupHistory, ageKeys } = await import('@/lib/db/schema');
const { generateAgeKeyPair } = await import('@/lib/crypto/age');
const { decryptLocalFile } = await import('@/lib/crypto/files');
const { CHUNK_STORE_DIR, chunkFileName, parseChunkManifest } = await import(
  '@/lib/dedup'
);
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

async function insertHistory(id: string, configId: string) {
  await db.insert(backupHistory).values({
    id,
    configId,
    startTime: new Date(),
    status: 'running',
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
  await insertHistory(historyId, config.id);
  await executeBackup(config, historyId);
  return readHistory(historyId);
}

async function chunkFilesUnder(baseDir: string): Promise<string[]> {
  const storeDir = path.join(baseDir, CHUNK_STORE_DIR);
  const out: string[] = [];
  const shards = await fs.readdir(storeDir, { withFileTypes: true }).catch(() => []);
  for (const shard of shards) {
    if (!shard.isDirectory()) continue;
    const files = await fs.readdir(path.join(storeDir, shard.name), {
      withFileTypes: true,
    });
    for (const file of files) {
      if (file.isFile()) out.push(`${shard.name}/${file.name}`);
    }
  }
  return out.sort();
}

async function backdateChunkStore(baseDir: string, olderThanMs: number) {
  const storeDir = path.join(baseDir, CHUNK_STORE_DIR);
  const old = new Date(Date.now() - olderThanMs);
  const shards = await fs.readdir(storeDir, { withFileTypes: true });
  for (const shard of shards) {
    if (!shard.isDirectory()) continue;
    const shardDir = path.join(storeDir, shard.name);
    const files = await fs.readdir(shardDir, { withFileTypes: true });
    for (const file of files) {
      if (!file.isFile()) continue;
      await fs.utimes(path.join(shardDir, file.name), old, old);
    }
  }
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
    expect(history.logOutput).toContain('Archive: path-dedup.tar.gz');
    expect(history.logOutput).toContain('Size:');
    expect((await fs.stat(path.join(destDir, CHUNK_STORE_DIR))).isDirectory()).toBe(
      true
    );
    const manifest1 = parseChunkManifest(
      await fs.readFile(history.artifactPath!)
    );
    expect(manifest1.archive).toBe('path-dedup.tar.gz');
    expect(manifest1.encryption).toBeNull();
    const chunks1 = await chunkFilesUnder(destDir);
    expect(chunks1.length).toBe(manifest1.chunks.length);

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
    expect(manifest.rawSize).toBeUndefined();
    const chunks = await chunkFilesUnder(destDir);
    expect(chunks.length).toBeGreaterThan(0);
    for (const name of chunks) {
      expect(name.endsWith('.gz.age')).toBe(true);
      const bytes = await fs.readFile(path.join(destDir, CHUNK_STORE_DIR, name));
      expect(bytes.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(false);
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

    const manifestsByVersion: Record<string, ReturnType<typeof parseChunkManifest>> = {};
    const versionDirs: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      await fs.writeFile(dataFile, makeData(100 + i, 900 * 1024));
      if (i === 3) {
        // Old chunks may be GC'd only after the default 1 h grace period.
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
      manifestsByVersion[String(i)] = parseChunkManifest(
        await fs.readFile(manifestFile)
      );
    }

    const versionsAfter = (
      await fs.readdir(destDir, { withFileTypes: true })
    )
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
    expect(versionsAfter).toHaveLength(2);
    expect(versionsAfter).not.toContain(versionDirs[0]);

    const namesFor = (manifest: { chunks: string[] }) =>
      manifest.chunks.map((id) => chunkFileName(id, false));
    const referencedAfter = new Set([
      ...namesFor(manifestsByVersion['2']!),
      ...namesFor(manifestsByVersion['3']!),
    ]);
    const uniqueToV1 = namesFor(manifestsByVersion['1']!).filter(
      (name) => !referencedAfter.has(name)
    );
    expect(uniqueToV1.length).toBeGreaterThan(0);
    for (const name of uniqueToV1) {
      await expect(
        fs.stat(path.join(destDir, CHUNK_STORE_DIR, name))
      ).rejects.toThrow();
    }
    for (const name of referencedAfter) {
      await expect(
        fs.stat(path.join(destDir, CHUNK_STORE_DIR, name))
      ).resolves.toBeTruthy();
    }

    const firstHistory = await readHistory('hist-ret-dedup-1');
    expect(firstHistory.artifactRemoved).toBe(true);
    const thirdHistory = await readHistory('hist-ret-dedup-3');
    expect(thirdHistory.status).toBe('success');
    expect(thirdHistory.logOutput).toContain('Chunk GC: removed');
    expect(thirdHistory.logOutput).toContain('unreferenced chunks');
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
      parentSnapshot: null,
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
      parentSnapshot: null,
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
});
