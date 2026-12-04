import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { configPath, loadConfig, saveConfig, type BroConfig } from '../config';
import { makeRig, tempDir, testConfig, type Rig } from './harness';
import {
  generateSecretKey,
  identityFilePath,
  migrateLegacyIdentity,
  readDecryptIdentities,
  readPrimaryIdentity,
  recipientFor,
  replaceIdentityFile,
  retiredIdentityFiles,
} from './identity';

const dirs: string[] = [];
const rigs: Rig[] = [];
const savedEnv = process.env.LAZYBRO_DATA_DIR;

afterEach(async () => {
  while (rigs.length) await rigs.pop()!.stop();
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env.LAZYBRO_DATA_DIR;
  else process.env.LAZYBRO_DATA_DIR = savedEnv;
});

async function dataDir(): Promise<string> {
  const dir = await tempDir('lazybro-idfile-');
  dirs.push(dir);
  return dir;
}

function filesIn(dir: string): string[] {
  return fsSync.readdirSync(dir).sort();
}

describe('identity.txt that cannot be read', () => {
  test('with a legacy key to migrate, the unreadable file moves aside and the legacy key becomes primary', async () => {
    const dir = await dataDir();
    const secret = await generateSecretKey();
    await fs.writeFile(identityFilePath(dir), 'AGE-SECRET-KEY-1 not really a key, half written');
    await fs.writeFile(
      configPath(dir),
      JSON.stringify({ label: 'Alex', ageIdentity: secret, folderBackupPath: null })
    );
    process.env.LAZYBRO_DATA_DIR = dir;

    expect(() => loadConfig()).not.toThrow();
    expect(readPrimaryIdentity(dir)).toBe(secret);
    expect(filesIn(dir).some((name) => name.startsWith('identity.unreadable-'))).toBe(true);
    const moved = filesIn(dir).find((name) => name.startsWith('identity.unreadable-'))!;
    expect(await fs.readFile(path.join(dir, moved), 'utf8')).toContain('half written');
  });

  test('without a legacy key, startup still works, the key is missing, and an import then installs one', async () => {
    const dir = await dataDir();
    await fs.writeFile(identityFilePath(dir), 'garbage');
    process.env.LAZYBRO_DATA_DIR = dir;
    expect(() => loadConfig()).not.toThrow();
    expect(readPrimaryIdentity(dir)).toBeNull();

    const secret = await generateSecretKey();
    replaceIdentityFile(dir, secret);
    expect(readPrimaryIdentity(dir)).toBe(secret);
    expect(await fs.readFile(path.join(dir, filesIn(dir).find((n) => n.startsWith('identity.unreadable-'))!), 'utf8')).toBe('garbage');
  });

  test('a readable identity is never overwritten by a legacy key: the legacy copy is kept as retired', async () => {
    const dir = await dataDir();
    const current = await generateSecretKey();
    const legacy = await generateSecretKey();
    replaceIdentityFile(dir, current);
    expect(migrateLegacyIdentity(dir, legacy)).toBe(true);
    expect(readPrimaryIdentity(dir)).toBe(current);
    expect(readDecryptIdentities(dir)).toEqual([current, legacy]);
    expect(retiredIdentityFiles(dir)).toHaveLength(1);
  });

  test('replacing the key moves the old one aside instead of deleting it', async () => {
    const dir = await dataDir();
    const first = await generateSecretKey();
    const second = await generateSecretKey();
    replaceIdentityFile(dir, first);
    replaceIdentityFile(dir, second);
    expect(readPrimaryIdentity(dir)).toBe(second);
    expect(readDecryptIdentities(dir)).toEqual([second, first]);
    expect(filesIn(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(await recipientFor(second)).toMatch(/^age1/);
  });
});

describe('config.json', () => {
  test('saves in one step: no temp file is left behind and the content round-trips', async () => {
    const dir = await dataDir();
    const cfg: BroConfig = testConfig(dir, { label: 'Alex', ownKeptFolders: [] });
    saveConfig(cfg);
    saveConfig({ ...cfg, label: 'Sam' });
    expect(filesIn(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    const saved = JSON.parse(await fs.readFile(configPath(dir), 'utf8')) as BroConfig;
    expect(saved.label).toBe('Sam');
  });

  test('kept-folder records are kept only when well formed', async () => {
    const dir = await dataDir();
    await fs.writeFile(
      configPath(dir),
      JSON.stringify({
        label: 'Alex',
        ownKeptFolders: [
          { id: 'a', label: 'ok', sourcePath: '/x', keptAt: '2026-01-01T00:00:00.000Z' },
          { id: 42, label: 'bad' },
          null,
        ],
      })
    );
    process.env.LAZYBRO_DATA_DIR = dir;
    expect(loadConfig().ownKeptFolders?.map((row) => row.id)).toEqual(['a']);
  });
});

describe('the first key', () => {
  test('a fresh install shows no key, and a key import works without the replace flag', async () => {
    const rig = await makeRig({ partBytes: 64 * 1024 });
    rigs.push(rig);
    expect((await rig.service.state()).key.exists).toBe(false);
    expect(readPrimaryIdentity(rig.dataDir)).toBeNull();

    // Starting the wizard creates the key once.
    const made = await rig.service.revealKey();
    expect(readPrimaryIdentity(rig.dataDir)).toBe(made);

    // That key was never used or saved: a different key may replace it silently.
    const donor = await makeRig({ partBytes: 64 * 1024 });
    rigs.push(donor);
    const donorKey = await donor.service.revealKey();
    const exported = await donor.service.exportKey('correct horse battery');
    const result = await rig.service.importKey({ content: exported.content, passphrase: 'correct horse battery' });
    expect(result.unchanged).toBe(false);
    expect(readPrimaryIdentity(rig.dataDir)).toBe(donorKey);
  }, 60_000);

  test('no backups are ever stranded by a fresh key: a missing key with backups is an error', async () => {
    const rig = await makeRig({ partBytes: 64 * 1024 });
    rigs.push(rig);
    await rig.service.state();
    await rig.service.verifyKeySecret({ secretKey: await rig.service.revealKey() });
    const src = await tempDir('lazybro-idfile-src-');
    dirs.push(src);
    const { makeSourceTree } = await import('./harness');
    await makeSourceTree(src);
    const folder = await rig.service.addFolder({ path: src });
    rig.service.startBackup(folder.id);
    await rig.service.drain();
    await fs.rm(identityFilePath(rig.dataDir), { force: true });
    await expect(rig.service.revealKey()).rejects.toMatchObject({ code: 'key_missing' });
    expect(readPrimaryIdentity(rig.dataDir)).toBeNull();
  }, 60_000);
});

describe('the prototype folder path', () => {
  test('a relative path can never work and is cleared on start', async () => {
    const rig = await makeRig({ cfg: { folderBackupPath: 'docs' } });
    rigs.push(rig);
    await rig.service.start();
    rig.service.stop();
    expect(rig.cfg.folderBackupPath).toBeNull();
  });

  test('a path that is missing right now is kept and tried again on the next start', async () => {
    const rig = await makeRig({ cfg: { folderBackupPath: '/definitely/not/mounted/lazybro-xyz' } });
    rigs.push(rig);
    await rig.service.start();
    rig.service.stop();
    expect(rig.cfg.folderBackupPath).toBe('/definitely/not/mounted/lazybro-xyz');
  });
});
