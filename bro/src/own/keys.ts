import { createHash, timingSafeEqual } from 'crypto';
import type { BroConfig } from '../config';
import { OwnError } from './errors';
import { isSecretKey, readPrimaryIdentity, recipientFor, replaceIdentityFile } from './identity';
import { openWithPassphrase, sealWithPassphrase } from './age';

export const MIN_EXPORT_PASSPHRASE = 12;
export const KEY_FILE_NAME = 'lazybro-key.age';

export type KeyDeps = {
  cfg: BroConfig;
  saveCfg: (cfg: BroConfig) => void;
  now: Date;
  /**
   * True once this install has used its key: backups exist or the key was saved.
   * An unused local key may be replaced without the replace flag.
   */
  inUse: boolean;
};

/** The payload inside the exported key file. */
export type KeyFilePayload = {
  v: 1;
  identity: string;
  recipient: string;
  clientId: string;
  createdAt: string;
};

/**
 * Passphrase-encrypted (scrypt) armored text with the key and the client id.
 * Safe to store in a password manager or on a USB stick.
 */
export async function exportKeyFile(
  cfg: BroConfig,
  passphrase: unknown,
  secret: string,
  now: Date
): Promise<{ filename: string; content: string }> {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_EXPORT_PASSPHRASE) {
    throw new OwnError('invalid', `Use a passphrase of at least ${MIN_EXPORT_PASSPHRASE} characters.`);
  }
  const payload: KeyFilePayload = {
    v: 1,
    identity: secret,
    recipient: await recipientFor(secret),
    clientId: cfg.clientId,
    createdAt: now.toISOString(),
  };
  const content = await sealWithPassphrase(passphrase, new TextEncoder().encode(JSON.stringify(payload)));
  return { filename: KEY_FILE_NAME, content };
}

/**
 * Put a key in place. A different key that this install has used is kept as a
 * retired identity, and only `replace` allows that swap. An unused key is replaced
 * silently; it is still kept as a retired identity, so nothing is lost.
 */
async function installIdentity(
  deps: KeyDeps,
  secret: string,
  options: { replace: boolean; clientId?: string | null }
): Promise<{ unchanged: boolean; recipient: string; confirmedAt: string }> {
  const { cfg, saveCfg, now } = deps;
  const dataDir = cfg.dataDir;
  const next = secret.trim();
  if (!isSecretKey(next)) throw new OwnError('invalid', "That isn't a LazyBro key.");
  const recipient = await recipientFor(next);
  const current = readPrimaryIdentity(dataDir);
  const confirmedAt = now.toISOString();
  if (current === next) {
    cfg.ageRecipient = recipient;
    cfg.keyBackupConfirmedAt = confirmedAt;
    saveCfg(cfg);
    return { unchanged: true, recipient, confirmedAt };
  }
  if (current && deps.inUse && !options.replace) {
    throw new OwnError(
      'key_exists',
      'This install already has a different LazyBro key. Replace it only if you are sure the new key is the one your backups use.'
    );
  }
  replaceIdentityFile(dataDir, next, now);
  cfg.ageRecipient = recipient;
  cfg.keyBackupConfirmedAt = confirmedAt;
  if (options.clientId && options.clientId.length >= 16) cfg.clientId = options.clientId;
  saveCfg(cfg);
  return { unchanged: false, recipient, confirmedAt };
}

export async function importKeyFile(
  deps: KeyDeps,
  input: { content: unknown; passphrase: unknown; replace: boolean }
): Promise<{ unchanged: boolean; recipient: string; confirmedAt: string }> {
  if (typeof input.content !== 'string' || !input.content.trim()) {
    throw new OwnError('invalid', 'Choose the LazyBro key file.');
  }
  if (typeof input.passphrase !== 'string' || !input.passphrase) {
    throw new OwnError('invalid', 'Enter the passphrase for this key file.');
  }
  const payload = parseKeyPayload(await openWithPassphrase(input.passphrase, input.content));
  const clientId = typeof payload.clientId === 'string' ? payload.clientId : null;
  return installIdentity(deps, payload.identity, { replace: input.replace, clientId });
}

export async function importSecretKey(
  deps: KeyDeps,
  input: { secretKey: unknown; replace: boolean }
): Promise<{ unchanged: boolean; recipient: string; confirmedAt: string }> {
  if (!isSecretKey(input.secretKey)) throw new OwnError('invalid', "That isn't a LazyBro key.");
  return installIdentity(deps, input.secretKey, { replace: input.replace });
}

/** Decrypted key-file bytes → the payload, or a friend-facing error when it is not one of ours. */
function parseKeyPayload(plain: Uint8Array): Partial<KeyFilePayload> & { identity: string } {
  let payload: Partial<KeyFilePayload>;
  try {
    payload = JSON.parse(new TextDecoder().decode(plain)) as Partial<KeyFilePayload>;
  } catch {
    throw new OwnError('invalid', "That key file doesn't hold a LazyBro key.");
  }
  if (payload.v !== 1 || !isSecretKey(payload.identity)) {
    throw new OwnError('invalid', "That key file doesn't hold a LazyBro key.");
  }
  return { ...payload, identity: payload.identity.trim() };
}

/** Equality of two key strings without an early exit; digests first so the length does not leak. */
export function sameSecret(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

function markKeySaved(deps: KeyDeps): string {
  const confirmedAt = deps.now.toISOString();
  deps.cfg.keyBackupConfirmedAt = confirmedAt;
  deps.saveCfg(deps.cfg);
  return confirmedAt;
}

/**
 * Proof for the key-file route: the user re-opens the file they saved and types
 * its passphrase. The file must hold the key on this computer and this client id.
 */
export async function verifyKeyFile(
  deps: KeyDeps,
  input: { content: unknown; passphrase: unknown },
  secret: string
): Promise<string> {
  if (typeof input.content !== 'string' || !input.content.trim()) {
    throw new OwnError('invalid', 'Choose the LazyBro key file.');
  }
  if (typeof input.passphrase !== 'string' || !input.passphrase) {
    throw new OwnError('invalid', 'Enter the passphrase for this key file.');
  }
  const payload = parseKeyPayload(await openWithPassphrase(input.passphrase, input.content));
  if (!sameSecret(payload.identity, secret.trim()) || payload.clientId !== deps.cfg.clientId) {
    throw new OwnError('different_key', 'This file holds a different backup key');
  }
  return markKeySaved(deps);
}

/**
 * Proof for the password-manager route: the user pastes the whole key back from
 * their password manager. Whitespace is ignored; keys never contain any.
 */
export function verifySecretKey(deps: KeyDeps, input: { secretKey: unknown }, secret: string): string {
  if (typeof input.secretKey !== 'string' || !input.secretKey.trim()) {
    throw new OwnError('invalid', 'Paste your LazyBro key.');
  }
  const pasted = input.secretKey.replace(/\s+/g, '');
  if (!sameSecret(pasted, secret.trim())) {
    throw new OwnError(
      'different_key',
      "That isn't your backup key. Paste the whole key from your password manager."
    );
  }
  return markKeySaved(deps);
}
