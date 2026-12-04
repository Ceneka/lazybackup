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
  const plain = await openWithPassphrase(input.passphrase, input.content);
  let payload: Partial<KeyFilePayload>;
  try {
    payload = JSON.parse(new TextDecoder().decode(plain)) as Partial<KeyFilePayload>;
  } catch {
    throw new OwnError('invalid', "That key file doesn't hold a LazyBro key.");
  }
  if (payload.v !== 1 || !isSecretKey(payload.identity)) {
    throw new OwnError('invalid', "That key file doesn't hold a LazyBro key.");
  }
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

/** Save-the-key step: the user types the last four characters back to prove they copied it. */
export function confirmKeyBackup(deps: KeyDeps, last4: unknown, secret: string): string {
  const typed = typeof last4 === 'string' ? last4.trim().toUpperCase() : '';
  if (typed.length !== 4 || typed !== secret.slice(-4).toUpperCase()) {
    throw new OwnError('invalid', 'Those four characters are not the end of your key. Check your copy and try again.');
  }
  const confirmedAt = deps.now.toISOString();
  deps.cfg.keyBackupConfirmedAt = confirmedAt;
  deps.saveCfg(deps.cfg);
  return confirmedAt;
}
