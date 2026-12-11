import { randomBytes } from 'crypto';
import { eq } from 'drizzle-orm';
import { promises as fs } from 'fs';
import { homedir } from 'os';
import path from 'path';
import { db } from '../db';
import { servers, sshKeys } from '../db/schema';
import { ensureSshTempDir } from './temp-dir';

export type Server = typeof servers.$inferSelect;

/** Fields `resolvePrivateKeyForServer` needs (a full server row also satisfies it). */
export type ServerKeySource = {
  authType: string;
  sshKeyId?: string | null;
  systemKeyPath?: string | null;
  privateKey?: string | null;
};

/**
 * Expand a stored `systemKeyPath` before reading it on this host.
 * `~` and `~/…` become the current user's home; `~user`, absolute and relative
 * paths are returned unchanged. The DB keeps the original value.
 */
export function resolveSystemKeyPath(inputPath: string): string {
  const target = inputPath.trim();
  return target.replace(/^~(?=\/|$)/, process.env.HOME || homedir());
}

/** Key material used by the control session and by host-side rsync/scp. */
export async function resolvePrivateKeyForServer(server: ServerKeySource): Promise<string> {
  if (server.authType !== 'key') {
    throw new Error(
      'Transfers to or from this server require SSH key authentication (password-only servers can be tested but cannot move backup data).'
    );
  }
  if (server.sshKeyId) {
    const key = await db.query.sshKeys.findFirst({
      where: eq(sshKeys.id, server.sshKeyId),
    });
    if (!key) {
      throw new Error('Referenced SSH key not found');
    }
    if (key.privateKeyContent) {
      return key.privateKeyContent;
    }
    if (key.privateKeyPath) {
      try {
        return await fs.readFile(key.privateKeyPath, 'utf8');
      } catch {
        throw new Error(`Failed to read SSH key file: ${key.privateKeyPath}`);
      }
    }
    throw new Error('SSH key has no content or path');
  }
  if (server.systemKeyPath) {
    const keyPath = resolveSystemKeyPath(server.systemKeyPath);
    try {
      return await fs.readFile(keyPath, 'utf8');
    } catch {
      throw new Error(`Failed to read system SSH key file: ${keyPath}`);
    }
  }
  if (server.privateKey) {
    return server.privateKey;
  }
  throw new Error('Invalid authentication configuration: no private key available');
}

/** Resolve stored SSH key material by vault id (Git remotes, etc.). */
export async function resolvePrivateKeyForSshKeyId(sshKeyId: string): Promise<string> {
  const key = await db.query.sshKeys.findFirst({
    where: eq(sshKeys.id, sshKeyId),
  });
  if (!key) {
    throw new Error('Referenced SSH key not found');
  }
  if (key.privateKeyContent) {
    return key.privateKeyContent;
  }
  if (key.privateKeyPath) {
    try {
      return await fs.readFile(key.privateKeyPath, 'utf8');
    } catch {
      throw new Error(`Failed to read SSH key file: ${key.privateKeyPath}`);
    }
  }
  throw new Error('SSH key has no content or path');
}

/**
 * Prepare key text for the OpenSSH CLI. Status rows are often pasted as JSON
 * with literal \\n escapes or CRLF line endings, which break libcrypto PEM
 * parsing.
 */
export function normalizePrivateKeyForOpenSsh(content: string): string {
  let s = content.trim();
  if (s.includes('-----BEGIN') && s.includes('\\n') && !s.includes('\n')) {
    s = s.replace(/\\n/g, '\n');
  }
  s = s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  s = s.trim();
  if (!s.endsWith('\n')) {
    s += '\n';
  }
  return s;
}

export async function writeTemporarySshIdentityFile(
  keyContent: string
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const dir = await ensureSshTempDir();
  const id = randomBytes(16).toString('hex');
  const keyPath = path.join(dir, `id-${id}`);
  const normalized = normalizePrivateKeyForOpenSsh(keyContent);
  await fs.writeFile(keyPath, normalized, { mode: 0o600 });
  await fs.chmod(keyPath, 0o600);
  return {
    path: keyPath,
    cleanup: async () => {
      await fs.unlink(keyPath).catch(() => {});
    },
  };
}
