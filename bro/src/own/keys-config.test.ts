import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';

// age passphrase wraps use scrypt; under the full parallel suite a single
// export/import can take longer than bun's 5 s default.
setDefaultTimeout(30_000);
import fs from 'fs/promises';
import path from 'path';
import { loadConfig, configPath } from '../config';
import { OwnError } from './errors';
import { makeRig, makeSourceTree, tempDir, type Rig } from './harness';
import { identityFilePath, readDecryptIdentities, readPrimaryIdentity, retiredIdentityFiles } from './identity';
import { KEY_FILE_NAME } from './keys';

const rigs: Rig[] = [];
const dirs: string[] = [];
const savedEnv = process.env.LAZYBRO_DATA_DIR;

afterEach(async () => {
  while (rigs.length) await rigs.pop()!.stop();
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env.LAZYBRO_DATA_DIR;
  else process.env.LAZYBRO_DATA_DIR = savedEnv;
});

async function rigFor(): Promise<Rig> {
  const rig = await makeRig({ partBytes: 64 * 1024 });
  rigs.push(rig);
  return rig;
}

describe('key lifecycle', () => {
  test('backups are blocked until the key is confirmed', async () => {
    const rig = await rigFor();
    const src = await tempDir('lazybro-src-');
    dirs.push(src);
    await makeSourceTree(src);
    const folder = await rig.service.addFolder({ path: src });
    await rig.service.state(); // creates the key
    let caught: unknown = null;
    try {
      rig.service.startBackup(folder.id);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OwnError);
    expect((caught as OwnError).code).toBe('key_backup_required');
    expect((caught as OwnError).status).toBe(409);
  });

  test('pasting the whole key back confirms it; a different or partial key is refused', async () => {
    const rig = await rigFor();
    await rig.service.state();
    const secret = await rig.service.revealKey();
    await expect(rig.service.verifyKeySecret({ secretKey: secret.slice(-4) })).rejects.toMatchObject({
      code: 'different_key',
      status: 400,
    });
    await expect(rig.service.verifyKeySecret({ secretKey: undefined })).rejects.toMatchObject({ code: 'invalid' });
    expect(rig.cfg.keyBackupConfirmedAt).toBeNull();

    const pasted = `  ${secret.slice(0, 30)}\n${secret.slice(30)}\n`;
    const confirmedAt = await rig.service.verifyKeySecret({ secretKey: pasted });
    expect(Date.parse(confirmedAt)).toBeGreaterThan(0);
    expect(rig.cfg.keyBackupConfirmedAt).toBe(confirmedAt);
  });

  test('the saved key file proves the key only with its passphrase', async () => {
    const rig = await rigFor();
    await rig.service.state();
    const exported = await rig.service.exportKey('correct horse battery');

    await expect(
      rig.service.verifyKeyFile({ content: exported.content, passphrase: 'wrong passphrase here' })
    ).rejects.toMatchObject({ code: 'bad_passphrase', status: 400, message: "That passphrase doesn't open this file" });
    await expect(rig.service.verifyKeyFile({ content: exported.content, passphrase: '' })).rejects.toMatchObject({
      code: 'invalid',
    });
    expect(rig.cfg.keyBackupConfirmedAt).toBeNull();

    const confirmedAt = await rig.service.verifyKeyFile({
      content: exported.content,
      passphrase: 'correct horse battery',
    });
    expect(rig.cfg.keyBackupConfirmedAt).toBe(confirmedAt);
  });

  test('a key file from another key, or from another client, does not confirm this install', async () => {
    const rig = await rigFor();
    await rig.service.revealKey();
    const donor = await rigFor();
    await donor.service.state();
    const donorFile = await donor.service.exportKey('correct horse battery');
    await expect(
      rig.service.verifyKeyFile({ content: donorFile.content, passphrase: 'correct horse battery' })
    ).rejects.toMatchObject({ code: 'different_key', message: 'This file holds a different backup key' });

    // Same key, but made on an install with another client id: still not this install's file.
    const mine = await rig.service.exportKey('correct horse battery');
    rig.cfg.clientId = 'a-different-client-id-000';
    await expect(
      rig.service.verifyKeyFile({ content: mine.content, passphrase: 'correct horse battery' })
    ).rejects.toMatchObject({ code: 'different_key' });
    expect(rig.cfg.keyBackupConfirmedAt).toBeNull();
  });

  test('a file that is not a key file, or garbage, is a plain error', async () => {
    const rig = await rigFor();
    await rig.service.revealKey();
    await expect(
      rig.service.verifyKeyFile({ content: 'not armored at all', passphrase: 'correct horse battery' })
    ).rejects.toMatchObject({ code: 'invalid' });
  });

  test('export then import on another install restores the same key and client id', async () => {
    const source = await rigFor();
    await source.service.state();
    const secret = await source.service.revealKey();
    const exported = await source.service.exportKey('correct horse battery');
    expect(exported.filename).toBe(KEY_FILE_NAME);
    expect(exported.content).toContain('-----BEGIN AGE ENCRYPTED FILE-----');
    expect(exported.content).not.toContain(secret);

    const other = await rigFor();
    const result = await other.service.importKey({
      content: exported.content,
      passphrase: 'correct horse battery',
    });
    expect(result.unchanged).toBe(false);
    expect(readPrimaryIdentity(other.dataDir)).toBe(secret);
    expect(other.cfg.clientId).toBe(source.cfg.clientId);
    expect(other.cfg.keyBackupConfirmedAt).not.toBeNull();

    const again = await other.service.importKey({ content: exported.content, passphrase: 'correct horse battery' });
    expect(again.unchanged).toBe(true);
  });

  test('export needs a passphrase of at least 12 characters', async () => {
    const rig = await rigFor();
    await rig.service.state();
    await expect(rig.service.exportKey('short')).rejects.toMatchObject({ code: 'invalid' });
  });

  test('a wrong passphrase on import is a plain error', async () => {
    const rig = await rigFor();
    await rig.service.state();
    const exported = await rig.service.exportKey('correct horse battery');
    const other = await rigFor();
    await expect(
      other.service.importKey({ content: exported.content, passphrase: 'wrong passphrase here' })
    ).rejects.toMatchObject({ code: 'bad_passphrase' });
    expect(readPrimaryIdentity(other.dataDir)).toBeNull();
  });

  test('importing a different key needs replace, and the old key stays for decrypting', async () => {
    const rig = await rigFor();
    const src = await tempDir('lazybro-src-');
    dirs.push(src);
    await makeSourceTree(src);
    await rig.service.state();
    await rig.service.verifyKeySecret({ secretKey: await rig.service.revealKey() });
    const folder = await rig.service.addFolder({ path: src });
    const { job } = rig.service.startBackup(folder.id);
    await rig.service.drain();
    expect(rig.service.getJob(job.jobId)!.state).toBe('done');
    const versionId = (await rig.service.listFolderVersions(folder.id, { refresh: false }))[0]!.id;
    const oldKey = await rig.service.revealKey();

    const donor = await rigFor();
    await donor.service.state();
    const newKey = await donor.service.revealKey();
    const donorExport = await donor.service.exportKey('correct horse battery');

    await expect(
      rig.service.importKey({ content: donorExport.content, passphrase: 'correct horse battery' })
    ).rejects.toMatchObject({ code: 'key_exists' });

    await rig.service.importKey({
      content: donorExport.content,
      passphrase: 'correct horse battery',
      replace: true,
    });
    expect(readPrimaryIdentity(rig.dataDir)).toBe(newKey);
    expect(retiredIdentityFiles(rig.dataDir)).toHaveLength(1);
    expect(readDecryptIdentities(rig.dataDir)).toEqual([newKey, oldKey]);

    // The version made with the old key still restores through the retired copy.
    const target = path.join(await tempDir('lazybro-old-key-'), 'restored');
    dirs.push(path.dirname(target));
    const restore = await rig.service.startRestore(versionId, target);
    await rig.service.drain();
    expect(rig.service.getJob(restore.job.jobId)!.state).toBe('done');
  });

  test('a missing key with existing backups is an error, never a silent new key', async () => {
    const rig = await rigFor();
    const src = await tempDir('lazybro-src-');
    dirs.push(src);
    await makeSourceTree(src);
    await rig.service.state();
    await rig.service.verifyKeySecret({ secretKey: await rig.service.revealKey() });
    const folder = await rig.service.addFolder({ path: src });
    const { job } = rig.service.startBackup(folder.id);
    await rig.service.drain();
    expect(rig.service.getJob(job.jobId)!.state).toBe('done');

    await fs.rm(identityFilePath(rig.dataDir));
    const after = await rig.service.state();
    expect(after.key.exists).toBe(false);
    expect(readPrimaryIdentity(rig.dataDir)).toBeNull();
    expect(() => rig.service.startBackup(folder.id)).toThrow(/key is missing|key_missing|Your LazyBro key/);
  });
});

describe('config migration', () => {
  test('the age secret moves from config.json to identity.txt once, and legacy keys are dropped', async () => {
    const dir = await tempDir('lazybro-migrate-');
    dirs.push(dir);
    const { generateSecretKey, recipientFor } = await import('./identity');
    const secret = await generateSecretKey();
    const recipient = await recipientFor(secret);
    await fs.writeFile(
      configPath(dir),
      JSON.stringify({
        label: 'Alex',
        ageIdentity: secret,
        ageRecipient: recipient,
        folderBackupPath: null,
        folderBackupIntervalMs: 86_400_000,
        lastFolderBackupAt: '2026-01-01T00:00:00.000Z',
      })
    );
    process.env.LAZYBRO_DATA_DIR = dir;
    const cfg = loadConfig();
    expect(readPrimaryIdentity(dir)).toBe(secret);
    expect(cfg.ageRecipient).toBe(recipient);
    expect(cfg.clientId.length).toBeGreaterThanOrEqual(16);
    expect(cfg.keyBackupConfirmedAt).toBeNull();

    const saved = JSON.parse(await fs.readFile(configPath(dir), 'utf8')) as Record<string, unknown>;
    expect(saved.ageIdentity).toBeUndefined();
    expect(saved.folderBackupIntervalMs).toBeUndefined();
    expect(saved.lastFolderBackupAt).toBeUndefined();
    expect(saved.clientId).toBe(cfg.clientId);
    const mode = (await fs.stat(identityFilePath(dir))).mode & 0o777;
    if (process.platform !== 'win32') expect(mode).toBe(0o600);

    // Running again changes nothing and keeps the same client id.
    const again = loadConfig();
    expect(again.clientId).toBe(cfg.clientId);
    expect(readPrimaryIdentity(dir)).toBe(secret);
  });

  test('a prototype folderBackupPath becomes one own folder on startup, then is cleared', async () => {
    const rig = await rigFor();
    const src = await tempDir('lazybro-legacy-src-');
    dirs.push(src);
    await makeSourceTree(src);
    rig.cfg.folderBackupPath = src;
    await rig.service.start();
    rig.service.stop();
    const folders = (await rig.service.state()).folders;
    expect(folders).toHaveLength(1);
    expect(folders[0]!.path).toBe(await fs.realpath(src));
    expect(folders[0]!.keep).toBe(3);
    expect(folders[0]!.schedule).toEqual({ kind: 'daily', time: '03:00' });
    expect(rig.cfg.folderBackupPath).toBeNull();
  });
});
