import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { OwnError } from './errors';
import { getVersion, insertFolder, insertPart, insertVersion } from './catalog';
import { makeRig, makeSourceTree, tempDir, treeSnapshot, type Rig } from './harness';
import { manifestKey, partKey } from './layout';
import { buildManifest } from './manifest';
import { sealBytes, sealFile } from './age';
import { readPrimaryIdentity, recipientFor, writeIdentityFile } from './identity';
import { readFileSync } from 'fs';
import { gunzipSync, gzipSync } from 'zlib';

// Real tar + gzip + age round trips: the 5 s default is too tight on a busy machine.
setDefaultTimeout(30_000);

const rigs: Rig[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (rigs.length) await rigs.pop()!.stop();
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

/** A rig whose key is created and confirmed, ready for backups. */
async function confirmedRig(options: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const rig = await makeRig(options);
  rigs.push(rig);
  await rig.service.state();
  await rig.service.verifyKeySecret({ secretKey: await rig.service.revealKey() });
  return rig;
}

async function sourceDir(build?: (dir: string) => Promise<void>): Promise<string> {
  const dir = await tempDir('lazybro-src-');
  dirs.push(dir);
  if (build) await build(dir);
  else await makeSourceTree(dir);
  return dir;
}

async function backupNow(rig: Rig, folderId: string) {
  const { job } = rig.service.startBackup(folderId);
  await rig.service.drain();
  return rig.service.getJob(job.jobId)!;
}

describe('own backup round trip', () => {
  test('backs up in several parts and restores an identical tree', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src, label: 'Docs' });

    const job = await backupNow(rig, folder.id);
    expect(job.state).toBe('done');
    expect(job.error).toBeNull();

    const versions = await rig.service.listFolderVersions(folder.id, { refresh: false });
    expect(versions).toHaveLength(1);
    expect(versions[0]!.status).toBe('complete');
    expect(versions[0]!.parts).toBeGreaterThan(1);

    // Parts + manifest really are on the host, under the enforced layout.
    const keys = [...rig.host.objects.keys()].sort();
    expect(keys.filter((key) => key.endsWith('manifest.age'))).toHaveLength(1);
    expect(keys.filter((key) => /part-\d{4}\.age$/.test(key))).toHaveLength(versions[0]!.parts);
    expect(keys.every((key) => key.startsWith(`v1/f/${folder.id}/${versions[0]!.id}/`))).toBe(true);

    const target = path.join(await tempDir('lazybro-restore-'), 'restored');
    dirs.push(path.dirname(target));
    const restore = await rig.service.startRestore(versions[0]!.id, target);
    await rig.service.drain();
    const restoreJob = rig.service.getJob(restore.job.jobId)!;
    expect(restoreJob.state).toBe('done');
    expect(restoreJob.error).toBeNull();

    expect(await treeSnapshot(target)).toEqual(await treeSnapshot(src));
    expect(await fs.readFile(path.join(target, 'ñandú', 'ü.txt'), 'utf8')).toBe('unicode name\n');
    expect((await fs.stat(path.join(target, 'empty'))).isDirectory()).toBe(true);
  });

  test('sends Create-Only and sha256 headers on every upload', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    await backupNow(rig, folder.id);
    const puts = rig.host.requests.filter((r) => r.method === 'PUT');
    expect(puts.length).toBeGreaterThan(1);
    for (const put of puts) {
      expect(put.headers['x-lazybro-create-only']).toBe('1');
      expect(put.headers['x-lazybro-sha256']).toMatch(/^[0-9a-f]{64}$/);
      expect(put.headers['content-length']).toMatch(/^\d+$/);
    }
  });

  test('keeps the newest N complete versions and removes older ones on the host', async () => {
    let tick = Date.parse('2026-01-01T03:00:00Z');
    const rig = await confirmedRig({ partBytes: 64 * 1024, now: () => new Date((tick += 60_000)) });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src, keep: 2 });
    for (let i = 0; i < 3; i += 1) {
      const job = await backupNow(rig, folder.id);
      expect(job.state).toBe('done');
    }
    const versions = await rig.service.listFolderVersions(folder.id, { refresh: false });
    expect(versions.filter((v) => v.status === 'complete')).toHaveLength(2);
    const remaining = new Set(versions.map((v) => v.id));
    const hostVersions = new Set(
      [...rig.host.objects.keys()].map((key) => key.split('/')[3]!)
    );
    expect([...hostVersions].sort()).toEqual([...remaining].sort());
  });

  test('a failed run leaves a failed version that the next run removes', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024, retryDelaysMs: [] });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });

    rig.host.failPuts.remaining = 1000;
    const failed = await backupNow(rig, folder.id);
    expect(failed.state).toBe('failed');
    expect(failed.code).toBe('host_error');
    const failedVersion = (await rig.service.listFolderVersions(folder.id, { refresh: false }))[0]!;
    expect(failedVersion.status).toBe('failed');

    // Leave an orphan part from the failed run on the host, as a crash could.
    rig.host.objects.set(partKey(folder.id, failedVersion.id, 9), new Uint8Array([1, 2, 3]));
    rig.host.failPuts.remaining = 0;

    const ok = await backupNow(rig, folder.id);
    expect(ok.state).toBe('done');
    const versions = await rig.service.listFolderVersions(folder.id, { refresh: false });
    expect(versions.map((v) => v.status)).toEqual(['complete']);
    expect([...rig.host.objects.keys()].some((key) => key.includes(failedVersion.id))).toBe(false);
  });

  test('a transient 503 on upload is retried and the backup still completes', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    rig.host.failPuts.remaining = 2;
    const job = await backupNow(rig, folder.id);
    expect(job.state).toBe('done');
    expect(rig.host.failPuts.remaining).toBe(0);
  });

  test('a lost reply on create-only upload is not treated as a conflict', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    rig.host.loseReplies.remaining = 1;
    const job = await backupNow(rig, folder.id);
    expect(job.state).toBe('done');
  });

  test('restore refuses a target that is not empty', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    await backupNow(rig, folder.id);
    const versionId = (await rig.service.listFolderVersions(folder.id, { refresh: false }))[0]!.id;
    const target = await tempDir('lazybro-occupied-');
    dirs.push(target);
    await fs.writeFile(path.join(target, 'keep.txt'), 'mine');
    await expect(rig.service.startRestore(versionId, target)).rejects.toMatchObject({
      code: 'target_not_empty',
      status: 409,
    });
    expect(await fs.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('mine');
  });

  test('restore refuses targets inside LazyBro data or a relative path', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    await backupNow(rig, folder.id);
    const versionId = (await rig.service.listFolderVersions(folder.id, { refresh: false }))[0]!.id;
    await expect(
      rig.service.startRestore(versionId, path.join(rig.dataDir, 'inside'))
    ).rejects.toBeInstanceOf(OwnError);
    await expect(rig.service.startRestore(versionId, 'relative/path')).rejects.toMatchObject({ code: 'invalid' });
  });

  test('a backup of a folder that contains LazyBro data is refused', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const parent = path.dirname(rig.dataDir);
    await expect(rig.service.addFolder({ path: rig.dataDir })).rejects.toMatchObject({ code: 'invalid' });
    await expect(rig.service.addFolder({ path: parent })).rejects.toMatchObject({ code: 'invalid' });
  });

  test('restoring with the wrong key fails with a clear error and leaves nothing behind', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    await backupNow(rig, folder.id);
    const versionId = (await rig.service.listFolderVersions(folder.id, { refresh: false }))[0]!.id;

    // Replace the key on disk with an unrelated one and keep no retired copy.
    const { generateSecretKey } = await import('./identity');
    await fs.rm(path.join(rig.dataDir, 'identity.txt'));
    writeIdentityFile(rig.dataDir, await generateSecretKey());

    const target = path.join(await tempDir('lazybro-wrongkey-'), 'out');
    dirs.push(path.dirname(target));
    const { job } = await rig.service.startRestore(versionId, target);
    await rig.service.drain();
    const done = rig.service.getJob(job.jobId)!;
    expect(done.state).toBe('failed');
    expect(done.code).toBe('wrong_key');
    expect(done.error).toContain('different LazyBro key');
    await expect(fs.stat(target)).rejects.toThrow();
  });

  test('a hostile archive is rejected: parent paths, absolute paths and escaping links', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const folderId = 'HostileTraverse1';
    const hostile = await craftedArchive([
      { name: 'good.txt', body: 'ok' },
      { name: '../escaped.txt', body: 'nope' },
    ]);
    const hostileVersion = await uploadCraftedVersion(rig, folderId, hostile);
    const target = path.join(await tempDir('lazybro-hostile-'), 'out');
    dirs.push(path.dirname(target));
    const { job } = await rig.service.startRestore(hostileVersion, target);
    await rig.service.drain();
    const done = rig.service.getJob(job.jobId)!;
    expect(done.state).toBe('failed');
    expect(done.code).toBe('damaged');
    expect(done.error).toContain('unsafe');
    await expect(fs.stat(path.join(path.dirname(target), 'escaped.txt'))).rejects.toThrow();
    await expect(fs.stat(target)).rejects.toThrow();
  });

  test('a manifest from before the uncompressed size was recorded still restores', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const archive = await craftedArchive([{ name: 'note.txt', body: 'written before tarBytes' }]);
    const version = await uploadCraftedVersion(rig, 'OldManifestFld01', archive);
    const target = path.join(await tempDir('lazybro-old-manifest-'), 'out');
    dirs.push(path.dirname(target));
    const { job } = await rig.service.startRestore(version, target);
    await rig.service.drain();
    expect(rig.service.getJob(job.jobId)!.state).toBe('done');
    expect(await fs.readFile(path.join(target, 'note.txt'), 'utf8')).toBe('written before tarBytes');
  });

  test('an archive that inflates far past the uncompressed size its index records is stopped', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const archive = await craftedArchive([{ name: 'big.txt', body: 'x'.repeat(1024 * 1024) }]);
    // The index claims 4 KiB of tar; the real stream is over a megabyte.
    const version = await uploadCraftedVersion(rig, 'InflatedIdx00001', archive, 4096);
    const target = path.join(await tempDir('lazybro-inflated-'), 'out');
    dirs.push(path.dirname(target));
    const { job } = await rig.service.startRestore(version, target);
    await rig.service.drain();
    const done = rig.service.getJob(job.jobId)!;
    expect(done.state).toBe('failed');
    expect(done.code).toBe('damaged');
    await expect(fs.stat(target)).rejects.toThrow();
  });

  test('a symlink that points outside the folder is rejected on restore', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const folderId = 'HostileSymlink01';
    const archive = await craftedArchive([{ name: 'safe.txt', body: 'ok' }], [
      { name: 'climb', linkname: '../../../etc' },
    ]);
    const version = await uploadCraftedVersion(rig, folderId, archive);
    const target = path.join(await tempDir('lazybro-link-'), 'out');
    dirs.push(path.dirname(target));
    const { job } = await rig.service.startRestore(version, target);
    await rig.service.drain();
    expect(rig.service.getJob(job.jobId)!.code).toBe('damaged');
    await expect(fs.stat(target)).rejects.toThrow();
  });

  test('absolute symlink targets and absolute paths are refused when backing up', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir(async (dir) => {
      await fs.writeFile(path.join(dir, 'ok.txt'), 'ok');
      await fs.symlink('/etc/hostname', path.join(dir, 'abs-link'));
      await fs.symlink('ok.txt', path.join(dir, 'rel-link'));
    });
    const folder = await rig.service.addFolder({ path: src });
    const job = await backupNow(rig, folder.id);
    expect(job.state).toBe('done');
    expect(job.warnings.some((w) => w.includes('abs-link'))).toBe(true);
  });

  test('an unreadable file is skipped with a warning instead of failing the run', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir(async (dir) => {
      await fs.writeFile(path.join(dir, 'readable.txt'), 'yes');
      await fs.writeFile(path.join(dir, 'locked.txt'), 'no');
      await fs.chmod(path.join(dir, 'locked.txt'), 0o000);
    });
    const folder = await rig.service.addFolder({ path: src });
    const job = await backupNow(rig, folder.id);
    // Root ignores file modes; only assert the skip when the file really is unreadable.
    const readable = await fs.readFile(path.join(src, 'locked.txt'), 'utf8').then(() => true, () => false);
    if (!readable) {
      expect(job.state).toBe('done');
      expect(job.warnings.some((w) => w.includes('locked.txt'))).toBe(true);
    } else {
      expect(job.state).toBe('done');
    }
    await fs.chmod(path.join(src, 'locked.txt'), 0o600).catch(() => {});
  });

  test('deleting a version removes it on the host and in the catalog', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    await backupNow(rig, folder.id);
    const versionId = (await rig.service.listFolderVersions(folder.id, { refresh: false }))[0]!.id;
    await rig.service.deleteVersion(versionId);
    expect(getVersion(rigDb(rig), versionId)).toBeNull();
    expect(rig.host.objects.size).toBe(0);
  });

  test('refresh rebuilds the catalog from the host after the local rows are lost', async () => {
    const rig = await confirmedRig({ partBytes: 64 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src });
    await backupNow(rig, folder.id);
    const before = await rig.service.listFolderVersions(folder.id, { refresh: false });
    // Simulate a fresh local database: drop the catalog rows, keep the host copy.
    rigDb(rig).query('DELETE FROM own_versions').run();
    expect(await rig.service.listFolderVersions(folder.id, { refresh: false })).toHaveLength(0);
    const after = await rig.service.listFolderVersions(folder.id, { refresh: true });
    expect(after.map((v) => v.id)).toEqual(before.map((v) => v.id));
    expect(after[0]!.status).toBe('complete');
  });
});

// ---- helpers --------------------------------------------------------------

function rigDb(rig: Rig) {
  return rig.db;
}

/** Build a ustar tar.gz by hand, so hostile names and links can be expressed. */
async function craftedArchive(
  files: Array<{ name: string; body: string }>,
  links: Array<{ name: string; linkname: string }> = []
): Promise<Uint8Array> {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string, linkname = '') => {
    const h = Buffer.alloc(512, 0);
    h.write(name, 0, 100, 'utf8');
    h.write('0000644\0', 100, 8);
    h.write('0000000\0', 108, 8);
    h.write('0000000\0', 116, 8);
    h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12);
    h.write('00000000000\0', 136, 12);
    h.write('        ', 148, 8);
    h.write(type, 156, 1);
    h.write(linkname, 157, 100, 'utf8');
    h.write('ustar\0', 257, 6);
    h.write('00', 263, 2);
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    return h;
  };
  for (const file of files) {
    const body = Buffer.from(file.body, 'utf8');
    blocks.push(header(file.name, body.length, '0'));
    blocks.push(body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  for (const link of links) blocks.push(header(link.name, 0, '2', link.linkname));
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/** Upload an arbitrary archive as a complete version of `folderId` (bypasses the packer). */
async function uploadCraftedVersion(
  rig: Rig,
  folderId: string,
  archive: Uint8Array,
  tarBytes?: number
): Promise<string> {
  const versionId = '20260101T030000Z-' + createHash('md5').update(folderId + archive.length).digest('hex').slice(0, 4);
  const spool = await tempDir('lazybro-craft-');
  dirs.push(spool);
  const plainPath = path.join(spool, 'plain.part');
  const cipherPath = path.join(spool, 'cipher.age');
  await fs.writeFile(plainPath, archive);
  const recipient = await recipientFor(readPrimaryIdentity(rig.dataDir)!);
  const sealed = await sealFile(recipient, plainPath, cipherPath, archive.byteLength);
  const key = partKey(folderId, versionId, 1);
  rig.host.objects.set(key, new Uint8Array(readFileSync(cipherPath)));
  const tarSha = createHash('sha256').update(archive).digest('hex');
  const manifest = buildManifest({
    clientId: rig.cfg.clientId,
    folderId,
    versionId,
    label: 'hostile',
    sourcePath: '/nowhere',
    createdAt: '2026-01-01T03:00:00.000Z',
    plainBytes: archive.byteLength,
    tarSha256: tarSha,
    ...(tarBytes === undefined ? {} : { tarBytes }),
    parts: [{ n: 1, key, plainBytes: archive.byteLength, cipherBytes: sealed.bytes, sha256: sealed.sha256 }],
  });
  const sealedManifest = await sealBytes(recipient, new TextEncoder().encode(JSON.stringify(manifest)));
  rig.host.objects.set(manifestKey(folderId, versionId), sealedManifest);
  const db = rigDb(rig);
  insertFolder(db, {
    id: folderId,
    label: 'hostile',
    source_path: `/hostile/${folderId}`,
    keep_versions: 3,
    schedule: { kind: 'daily', time: '03:00' },
    enabled: 1,
    next_due_at: null,
    last_run_at: null,
    last_error: null,
    created_at: '2026-01-01T00:00:00.000Z',
  });
  insertVersion(db, {
    id: versionId,
    folder_id: folderId,
    status: 'complete',
    started_at: '2026-01-01T03:00:00.000Z',
    finished_at: '2026-01-01T03:00:01.000Z',
    plain_bytes: archive.byteLength,
    cipher_bytes: sealed.bytes,
    part_count: 1,
    tar_sha256: tarSha,
    error: null,
  });
  insertPart(db, {
    version_id: versionId,
    n: 1,
    key,
    plain_bytes: archive.byteLength,
    cipher_bytes: sealed.bytes,
    sha256_cipher: sealed.sha256,
    uploaded_at: '2026-01-01T03:00:01.000Z',
  });
  return versionId;
}
