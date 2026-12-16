import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { promisify } from 'util';
import { z } from 'zod';
import { resolveSystemKeyPath } from '@/lib/ssh';

const execFileAsync = promisify(execFile);

/**
 * Write-time validation for SSH credential material.
 *
 * These helpers validate the exact private key the OpenSSH client will use, so
 * routes can reject unusable credentials with a 400 field error instead of
 * storing them and failing later inside a backup run.
 */

export type KeyValidationResult = { ok: true } | { ok: false; message: string };

export const SSH_PORT_MIN = 1;
export const SSH_PORT_MAX = 65535;
const PORT_MESSAGE = `Port must be between ${SSH_PORT_MIN} and ${SSH_PORT_MAX}`;

/** Shared server create/update payload shape (POST and PUT use identical fields). */
export const serverInputSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  host: z.string().min(1, 'Host is required'),
  port: z
    .number()
    .int()
    .min(SSH_PORT_MIN, PORT_MESSAGE)
    .max(SSH_PORT_MAX, PORT_MESSAGE)
    .default(22),
  username: z.string().min(1, 'Username is required'),
  authType: z.enum(['password', 'key']),
  password: z.string().nullish(),
  privateKey: z.string().nullish(),
  sshKeyId: z.string().nullish(),
  systemKeyPath: z.string().nullish(),
});

export type ServerInput = z.infer<typeof serverInputSchema>;

export type ServerCredentialField =
  | 'password'
  | 'privateKey'
  | 'sshKeyId'
  | 'systemKeyPath';

export type ServerCredentialCheck =
  | { ok: true }
  | { ok: false; field: ServerCredentialField; message: string };

const PASSPHRASE_MESSAGE =
  'Private key is passphrase-protected. LazyBackup cannot use a key that needs a passphrase — provide an unencrypted key.';
const PUBLIC_KEY_MESSAGE =
  'This is a public key, not a private key. Paste the matching private key instead.';

/** A private key is a few KiB; anything much larger is not key material. */
const MAX_PRIVATE_KEY_BYTES = 128 * 1024;
const SSH_KEYGEN_TIMEOUT_MS = 5_000;

/** OpenSSH authorized_keys line (`ssh-ed25519 AAAA… comment`). */
const OPENSSH_PUBLIC_KEY_RE =
  /^(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp\d+|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+[A-Za-z0-9+/=]+/;
const PEM_PUBLIC_KEY_RE = /^-----BEGIN (?:RSA |EC |OPENSSH )?PUBLIC KEY-----/;

/** Accept keys stored with literal `\n` escapes or CRLF line endings. */
function normalizeKeyText(content: string | null | undefined): string {
  let text = (content ?? '').trim();
  if (text.includes('-----BEGIN') && text.includes('\\n') && !text.includes('\n')) {
    text = text.replace(/\\n/g, '\n');
  }
  return text.replace(/\r\n?/g, '\n').trim();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `ssh-keygen` says "invalid format" for a public key; keep the actionable hint. */
function looksLikePublicKey(text: string): boolean {
  const firstLine = text.split('\n', 1)[0]?.trim() ?? '';
  return OPENSSH_PUBLIC_KEY_RE.test(firstLine) || PEM_PUBLIC_KEY_RE.test(firstLine);
}

/**
 * Validate PGP/OpenSSH/PEM private key content without touching this app's
 * disk for longer than the check: `ssh-keygen -y -f` accepts the key only when
 * it can derive the public key (no passphrase prompt; encrypted keys fail).
 */
export async function validatePrivateKeyMaterial(
  content: string
): Promise<KeyValidationResult> {
  const text = normalizeKeyText(content);
  if (!text) {
    return { ok: false, message: 'Private key is empty' };
  }
  if (text.length > MAX_PRIVATE_KEY_BYTES) {
    return {
      ok: false,
      message: 'Private key is too large to be a valid SSH key',
    };
  }
  if (looksLikePublicKey(text)) {
    return { ok: false, message: PUBLIC_KEY_MESSAGE };
  }
  return validateWithSshKeygen(text);
}

/**
 * Validate a key file on this host: it must exist, be readable, and parse.
 * Mirrors how backups read `systemKeyPath` / `ssh_keys.privateKeyPath`.
 */
export async function validatePrivateKeyPath(
  keyPath: string
): Promise<KeyValidationResult> {
  const target = (keyPath ?? '').trim();
  if (!target) {
    return { ok: false, message: 'Private key path is required' };
  }
  // Same expansion the OpenSSH client gets at connect time, so `~/.ssh/id_ed25519`
  // validates instead of failing on a literal `~` directory.
  const resolved = resolveSystemKeyPath(target);

  let content: string;
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      return {
        ok: false,
        message: `Private key path is not a file: ${target}`,
      };
    }
    content = await fs.readFile(resolved, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { ok: false, message: `Private key file not found: ${target}` };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        ok: false,
        message: `Private key file is not readable: ${target}`,
      };
    }
    return {
      ok: false,
      message: `Could not read private key file ${target}: ${errorMessage(error)}`,
    };
  }

  const result = await validatePrivateKeyMaterial(content);
  if (!result.ok) {
    return { ok: false, message: `Private key file ${target}: ${result.message}` };
  }
  return { ok: true };
}

/** Validate a stored `ssh_keys` row: inline content wins over a file path. */
export async function validateSshKeyMaterial(key: {
  privateKeyContent?: string | null;
  privateKeyPath?: string | null;
}): Promise<KeyValidationResult> {
  if (key.privateKeyContent?.trim()) {
    return await validatePrivateKeyMaterial(key.privateKeyContent);
  }
  if (key.privateKeyPath?.trim()) {
    return validatePrivateKeyPath(key.privateKeyPath);
  }
  return {
    ok: false,
    message: 'SSH key has no private key content or path',
  };
}

/**
 * Check the effective server credentials (after `PUT` keeps stored secrets for
 * blank fields). The stored `sshKeyId` row is checked separately by the routes
 * because it needs a database lookup.
 */
export async function validateServerCredentials(input: {
  authType: 'password' | 'key';
  password?: string | null;
  privateKey?: string | null;
  sshKeyId?: string | null;
  systemKeyPath?: string | null;
}): Promise<ServerCredentialCheck> {
  if (input.authType === 'password') {
    if (!input.password?.trim()) {
      return {
        ok: false,
        field: 'password',
        message: 'Password is required for password authentication',
      };
    }
    return { ok: true };
  }

  const privateKey = input.privateKey?.trim() ?? '';
  const sshKeyId = input.sshKeyId?.trim() ?? '';
  const systemKeyPath = input.systemKeyPath?.trim() ?? '';

  if (!privateKey && !sshKeyId && !systemKeyPath) {
    return {
      ok: false,
      field: 'privateKey',
      message:
        'When using key authentication, you must provide a private key, select a stored key, or specify a system key path',
    };
  }

  if (privateKey) {
    const result = await validatePrivateKeyMaterial(privateKey);
    if (!result.ok) {
      return { ok: false, field: 'privateKey', message: result.message };
    }
  }

  if (systemKeyPath) {
    const result = await validatePrivateKeyPath(systemKeyPath);
    if (!result.ok) {
      return { ok: false, field: 'systemKeyPath', message: result.message };
    }
  }

  return { ok: true };
}

/**
 * `ssh-keygen -y -f` accepts the key only when it can derive the public key
 * (no passphrase prompt — stdin is ignored, so encrypted keys fail fast).
 */
async function validateWithSshKeygen(text: string): Promise<KeyValidationResult> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'lazybackup-key-check-'));
  const keyPath = path.join(dir, 'key');
  try {
    await fs.writeFile(keyPath, `${text}\n`, { mode: 0o600 });
    // `-P ''` makes ssh-keygen fail immediately on an encrypted key instead of
    // prompting for a passphrase (which can block on /dev/tty).
    await execFileAsync('ssh-keygen', ['-y', '-f', keyPath, '-P', ''], {
      timeout: SSH_KEYGEN_TIMEOUT_MS,
    });
    return { ok: true };
  } catch (error) {
    const err = error as { stderr?: Buffer | string; code?: string };
    const stderr =
      typeof err.stderr === 'string'
        ? err.stderr
        : err.stderr?.toString('utf8') ?? '';
    const combined = `${stderr} ${errorMessage(error)}`;
    if (/encrypt|passphrase/i.test(combined)) {
      return { ok: false, message: PASSPHRASE_MESSAGE };
    }
    if (err.code === 'ENOENT') {
      return {
        ok: false,
        message: 'Cannot validate private key: ssh-keygen is not available on this host',
      };
    }
    return {
      ok: false,
      message: 'Private key is not valid: ssh-keygen could not read it',
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
