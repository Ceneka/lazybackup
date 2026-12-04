import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import path from 'path';
import { OwnError } from './errors';
import { getFolder, listVersions } from './catalog';
import { makeRig, makeSourceTree, tempDir, treeSnapshot, type Rig } from './harness';
import { generateSecretKey, readPrimaryIdentity, writeIdentityFile } from './identity';

const rigs: Rig[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (rigs.length) await rigs.pop()!.stop();
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const PASSPHRASE = 'correct horse battery';
/** Passphrase export and import run scrypt, which is slow on a busy machine. */
const SLOW = 60_000;

async function confirmedRig(options: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const rig = await makeRig({ partBytes: 64 * 1024, ...options });
  rigs.push(rig);
  await rig.service.state();
  await rig.service.verifyKeySecret({ secretKey: await rig.service.revealKey() });
  return rig;
}

async function sourceDir(): Promise<string> {
  const dir = await tempDir('lazybro-recover-src-');
  dirs.push(dir);
  await makeSourceTree(dir);
  return dir;
}

describe('recoverFromHost', () => {
  test('after a reinstall and key import, folders and versions come back and restore', async () => {
    const old = await confirmedRig();
    const src = await sourceDir();
    const folder = await old.service.addFolder({ path: src, keep: 5 });
    old.service.startBackup(folder.id);
    await old.service.drain();
    await fs.writeFile(path.join(src, 'later.txt'), 'second version\n');
    old.service.startBackup(folder.id);
    await old.service.drain();
    const exported = await old.service.exportKey(PASSPHRASE);

    // A fresh install of LazyBro pointed at the same host.
    const fresh = await makeRig({ hostOverride: old.host });
    rigs.push(fresh);
    expect((await fresh.service.state()).folders).toEqual([]);
    const imported = await fresh.service.importKey({ content: exported.content, passphrase: PASSPHRASE });
    expect(imported.recovered).toEqual({ folders: 1, versions: 2, skipped: 0 });

    const state = await fresh.service.state();
    expect(state.folders).toHaveLength(1);
    const recovered = state.folders[0]!;
    expect(recovered.id).toBe(folder.id);
    expect(recovered.path).toBe(src);
    expect(recovered.enabled).toBe(false);
    expect(recovered.nextDueAt).toBeNull();
    expect(recovered.versions.count).toBe(2);

    const versions = await fresh.service.listFolderVersions(folder.id, { refresh: false });
    const target = path.join(await tempDir('lazybro-recover-out-'), 'restored');
    dirs.push(path.dirname(target));
    const { job } = await fresh.service.startRestore(versions[0]!.id, target);
    await fresh.service.drain();
    expect(fresh.service.getJob(job.jobId)!.state).toBe('done');
    expect(await treeSnapshot(target)).toEqual(await treeSnapshot(src));
  }, SLOW);

  test('running recovery again adds nothing new', async () => {
    const old = await confirmedRig();
    const src = await sourceDir();
    const folder = await old.service.addFolder({ path: src });
    old.service.startBackup(folder.id);
    await old.service.drain();
    const exported = await old.service.exportKey(PASSPHRASE);
    const fresh = await makeRig({ hostOverride: old.host });
    rigs.push(fresh);
    await fresh.service.importKey({ content: exported.content, passphrase: PASSPHRASE });
    expect(await fresh.service.recoverFromHost()).toEqual({ folders: 0, versions: 0, skipped: 0 });
    expect(listVersions(fresh.db, folder.id)).toHaveLength(1);
  }, SLOW);

  test('versions this install cannot read are skipped and counted, never adopted', async () => {
    const old = await confirmedRig();
    const src = await sourceDir();
    const folder = await old.service.addFolder({ path: src });
    old.service.startBackup(folder.id);
    await old.service.drain();

    const stranger = await makeRig({ hostOverride: old.host });
    rigs.push(stranger);
    writeIdentityFile(stranger.dataDir, await generateSecretKey());
    const result = await stranger.service.recoverFromHost();
    expect(result).toEqual({ folders: 0, versions: 0, skipped: 1 });
    expect(getFolder(stranger.db, folder.id)).toBeNull();
  }, SLOW);

  test('recovery needs a key: a fresh install gets key_missing, not a new key', async () => {
    const old = await confirmedRig();
    const fresh = await makeRig({ hostOverride: old.host });
    rigs.push(fresh);
    await expect(fresh.service.recoverFromHost()).rejects.toMatchObject({ code: 'key_missing' });
    expect(readPrimaryIdentity(fresh.dataDir)).toBeNull();
  }, SLOW);

  test('a folder whose source path already belongs to another local folder is not overwritten', async () => {
    const old = await confirmedRig();
    const src = await sourceDir();
    const folder = await old.service.addFolder({ path: src });
    old.service.startBackup(folder.id);
    await old.service.drain();
    const exported = await old.service.exportKey(PASSPHRASE);

    const fresh = await makeRig({ hostOverride: old.host });
    rigs.push(fresh);
    await fresh.service.importKey({ content: exported.content, passphrase: PASSPHRASE });
    // Forget the recovered folder and add the same path again under a new id, with a backup in it.
    await fresh.service.deleteFolder(folder.id, { deleteRemote: false, keepRemote: true });
    const again = await fresh.service.addFolder({ path: src });
    fresh.service.startBackup(again.id);
    await fresh.service.drain();
    const result = await fresh.service.recoverFromHost();
    expect(result.folders).toBe(0);
    expect(getFolder(fresh.db, again.id)).not.toBeNull();
  }, SLOW);
});

describe('quota handling', () => {
  test('before a new upload, the oldest versions make room when the host has no space for another', async () => {
    const rig = await confirmedRig({ quotaBytes: 1024 * 1024 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src, keep: 2 });
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    const used = rig.host.totalBytes();
    const perVersion = used / 2;
    // Room for half a version: one more backup of this size cannot fit without pruning first.
    rig.host.quota.value = Math.floor(used + perVersion / 2);

    const { job } = rig.service.startBackup(folder.id);
    await rig.service.drain();
    const done = rig.service.getJob(job.jobId)!;
    expect(done.state).toBe('done');
    // Pruned up front: the upload was never refused, so the mid-run retry note never appears.
    expect(done.warnings.filter((note) => /is full/.test(note))).toEqual([]);
    const versions = await rig.service.listFolderVersions(folder.id, { refresh: false });
    expect(versions).toHaveLength(2);
    expect(rig.host.totalBytes()).toBeLessThanOrEqual(rig.host.quota.value);
  }, SLOW);

  test('a refusal mid-run drops the partial copy, frees room down to keep-1 and retries once', async () => {
    const rig = await confirmedRig({ quotaBytes: 1024 * 1024 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src, keep: 2 });
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    const used = rig.host.totalBytes();
    const c = used / 2;
    // The next version is about 4c; with the host holding 2c, a quota of 5.5c lets the
    // pre-check see room (3.5c >= c, so nothing is pruned up front) but the upload does not
    // fit. After one old version goes, the retry fits.
    await fs.writeFile(path.join(src, 'extra.bin'), Buffer.alloc(0));
    const { randomBytes } = await import('crypto');
    await fs.writeFile(path.join(src, 'extra.bin'), randomBytes(Math.ceil(c * 3)));
    rig.host.quota.value = Math.floor(used + 3.5 * c);

    const { job } = rig.service.startBackup(folder.id);
    await rig.service.drain();
    const done = rig.service.getJob(job.jobId)!;
    expect(done.state).toBe('done');
    expect(done.warnings.some((note) => /full/.test(note))).toBe(true);
    const versions = await rig.service.listFolderVersions(folder.id, { refresh: false });
    expect(versions).toHaveLength(2);
    expect(versions[0]!.status).toBe('complete');
  }, SLOW);

  test('with keep 1 the newest version is never removed to make room', async () => {
    const rig = await confirmedRig({ quotaBytes: 1024 * 1024 * 1024 });
    const src = await sourceDir();
    const folder = await rig.service.addFolder({ path: src, keep: 1 });
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    const [kept] = await rig.service.listFolderVersions(folder.id, { refresh: false });
    rig.host.quota.value = Math.floor(rig.host.totalBytes() + 1024);

    const { job } = rig.service.startBackup(folder.id);
    await rig.service.drain();
    expect(rig.service.getJob(job.jobId)!.state).toBe('failed');
    expect(rig.service.getJob(job.jobId)!.error).toMatch(/quota/i);
    const after = await rig.service.listFolderVersions(folder.id, { refresh: false });
    expect(after.find((row) => row.id === kept!.id)?.status).toBe('complete');
  }, SLOW);

  test('the host’s own refusal is a typed rejection that the run recognises', () => {
    const error = new OwnError('rejected', 'Peer quota exceeded: need 9 bytes');
    expect(error.code).toBe('rejected');
  });
});
