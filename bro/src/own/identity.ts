import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import * as age from 'age-encryption';

/**
 * The friend's own age secret key. It lives in `<dataDir>/identity.txt`
 * (0600), never in config.json. Keys replaced by an import are kept as
 * `identity.old-<stamp>.txt` so backups made with them still restore. A file
 * that exists but cannot be read is moved aside as `identity.unreadable-<stamp>.txt`,
 * never deleted and never overwritten.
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

/**
 * Installs `secret` as the primary identity. Written to a temp file first and
 * renamed into place, so a crash never leaves a half-written key. Whatever sits at
 * identity.txt already moves aside (readable keys to identity.old-*, unreadable
 * files to identity.unreadable-*): nothing is deleted. Returns the moved-aside path.
 */
export function replaceIdentityFile(dataDir: string, secret: string, now: Date = new Date()): string | null {
  if (!isSecretKey(secret)) throw new Error('Not a LazyBro key');
  const file = identityFilePath(dataDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dataDir, `identity.${stamp(now)}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(
      fd,
      `# LazyBro key. Keep a copy somewhere safe. Anyone with it can read your backups.\n${secret.trim()}\n`
    );
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  let moved: string | null = null;
  try {
    if (fs.existsSync(file)) {
      const readable = readSecretFile(file) !== null;
      moved = path.join(dataDir, `${readable ? 'identity.old-' : 'identity.unreadable-'}${stamp(now)}.txt`);
      fs.renameSync(file, moved);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
  return moved;
}

/** Install a new primary identity (see replaceIdentityFile). */
export function writeIdentityFile(dataDir: string, secret: string): void {
  replaceIdentityFile(dataDir, secret);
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
 * legacy value needs no further care: it is now stored in identity.txt, it was
 * already there, it was kept as a retired identity, or it was not a key at all.
 * Throws when the key could not be stored; the caller then keeps it in config.json.
 * A readable identity already on disk is never overwritten.
 */
export function migrateLegacyIdentity(dataDir: string, legacySecret: string, now: Date = new Date()): boolean {
  if (!isSecretKey(legacySecret)) return true;
  const next = legacySecret.trim();
  const current = readPrimaryIdentity(dataDir);
  if (current === next) return true;
  if (current) {
    const retired = path.join(dataDir, `identity.old-legacy-${stamp(now)}.txt`);
    fs.writeFileSync(retired, `${next}\n`, { flag: 'wx', mode: 0o600 });
    return true;
  }
  // No readable primary: any unreadable file moves aside, then the legacy key becomes primary.
  replaceIdentityFile(dataDir, next, now);
  return true;
}

export async function recipientFor(secret: string): Promise<string> {
  return age.identityToRecipient(secret);
}

export async function generateSecretKey(): Promise<string> {
  return age.generateIdentity();
}
