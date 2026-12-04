import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import * as age from 'age-encryption';

/**
 * The friend's own age secret key. It lives in `<dataDir>/identity.txt`
 * (0600), never in config.json. Keys replaced by an import are kept as
 * `identity.old-<stamp>.txt` so backups made with them still restore.
 */
export const IDENTITY_FILE = 'identity.txt';
const RETIRED_PATTERN = /^identity\.old-.*\.txt$/;
const SECRET_PATTERN = /^AGE-SECRET-KEY-1[A-Z0-9]{50,80}$/;

export function identityFilePath(dataDir: string): string {
  return path.join(dataDir, IDENTITY_FILE);
}

export function isSecretKey(value: unknown): value is string {
  return typeof value === 'string' && SECRET_PATTERN.test(value.trim());
}

function readSecretFile(file: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const line = text
    .split(/\r?\n/)
    .map((row) => row.trim())
    .find((row) => row && !row.startsWith('#'));
  return isSecretKey(line) ? line!.trim() : null;
}

export function readPrimaryIdentity(dataDir: string): string | null {
  return readSecretFile(identityFilePath(dataDir));
}

/** Retired identities, oldest first. */
export function retiredIdentityFiles(dataDir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dataDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => RETIRED_PATTERN.test(name))
    .sort()
    .map((name) => path.join(dataDir, name));
}

/** Every identity that may decrypt a backup: the current one first, then retired ones. */
export function readDecryptIdentities(dataDir: string): string[] {
  const out: string[] = [];
  const primary = readPrimaryIdentity(dataDir);
  if (primary) out.push(primary);
  for (const file of retiredIdentityFiles(dataDir)) {
    const secret = readSecretFile(file);
    if (secret && !out.includes(secret)) out.push(secret);
  }
  return out;
}

function stamp(now: Date = new Date()): string {
  return `${now.toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
}

export function writeIdentityFile(dataDir: string, secret: string): void {
  if (!isSecretKey(secret)) throw new Error('Not a LazyBro key');
  const file = identityFilePath(dataDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `# LazyBro key. Keep a copy somewhere safe. Anyone with it can read your backups.\n${secret.trim()}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
}

/** Move the current identity aside so a replacement can be written. */
export function retireIdentity(dataDir: string, now: Date = new Date()): string | null {
  const file = identityFilePath(dataDir);
  if (!fs.existsSync(file)) return null;
  const retired = path.join(dataDir, `identity.old-${stamp(now)}.txt`);
  fs.renameSync(file, retired);
  return retired;
}

/**
 * One-time migration from the prototype's config.json. Returns true when the
 * legacy secret is now stored in identity.txt. A different identity already on
 * disk is kept as a retired identity, so nothing is lost.
 */
export function migrateLegacyIdentity(dataDir: string, legacySecret: string): boolean {
  if (!isSecretKey(legacySecret)) return false;
  const current = readPrimaryIdentity(dataDir);
  if (current === legacySecret.trim()) return true;
  if (current) {
    const retired = path.join(dataDir, `identity.old-legacy-${stamp()}.txt`);
    fs.writeFileSync(retired, `${legacySecret.trim()}\n`, { flag: 'wx', mode: 0o600 });
    return true;
  }
  writeIdentityFile(dataDir, legacySecret);
  return true;
}

export async function recipientFor(secret: string): Promise<string> {
  return age.identityToRecipient(secret);
}

export async function generateSecretKey(): Promise<string> {
  return age.generateIdentity();
}
