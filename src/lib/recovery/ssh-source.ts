import { lookup } from 'dns/promises';
import fs from 'fs/promises';
import path from 'path';
import { classifyHostname, classifyIpAddress } from '@/lib/s3/endpoint';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';
import { remotePathShellWord } from '@/lib/ssh/rsync';
import { openSshSession, type SshSessionTarget } from '@/lib/ssh/session';
import { validatePrivateKeyMaterial } from '@/lib/ssh/key-validate';
import { RecoveryError } from './errors';
import {
  filterRemoteRecoveryCandidates,
  type InventoryObject,
  type RecoveryCandidate,
} from './candidates';
import type { RecoverySshConnection } from './schemas';
import { assertRemoteArchiveKey } from './s3-source';
import { assertRecoveryDiskSpace } from './upload';

export type RecoverySshSession = {
  execCommand(
    command: string,
    options?: { signal?: AbortSignal }
  ): Promise<{ code: number | null; stdout: string; stderr: string }>;
  downloadFile(
    remotePath: string,
    localPath: string,
    options?: { signal?: AbortSignal; onProgress?: (bytes: number) => void }
  ): Promise<{ size: number }>;
  dispose(): void;
};

export type RecoverySshOpen = (
  target: SshSessionTarget,
  options?: { signal?: AbortSignal }
) => Promise<RecoverySshSession>;

export type RecoverySshLookup = (
  host: string,
  options: { all: true }
) => Promise<Array<{ address: string }>>;

/** Validate typed fields and build the in-memory session target. */
export async function sshRecoveryTarget(
  connection: RecoverySshConnection,
  options: { lookupFn?: RecoverySshLookup } = {}
): Promise<SshSessionTarget> {
  if (connection.authType === 'password') {
    if (!connection.password) {
      throw new RecoveryError('Enter the SSH password.', 400);
    }
  } else {
    const privateKey = connection.privateKey?.trim() ?? '';
    if (!privateKey) {
      throw new RecoveryError('Paste the SSH private key.', 400);
    }
    const check = await validatePrivateKeyMaterial(privateKey);
    if (!check.ok) {
      throw new RecoveryError(`SSH private key is not usable: ${check.message}`, 400);
    }
  }
  const host = connection.host.trim();
  const metadataError = new RecoveryError(
    'Refusing to connect to a cloud metadata address. Type the address of your own SSH server.',
    400
  );
  const hostKind = classifyHostname(host);
  if (hostKind === 'metadata') throw metadataError;
  if (hostKind === 'hostname') {
    let addresses: Array<{ address: string }> = [];
    try {
      addresses = await (options.lookupFn ?? (lookup as RecoverySshLookup))(host, { all: true });
    } catch {
      addresses = [];
    }
    if (addresses.some((entry) => classifyIpAddress(entry.address) === 'metadata')) {
      throw metadataError;
    }
  }
  return {
    host,
    port: connection.port,
    username: connection.username.trim(),
    authType: connection.authType,
    password: connection.authType === 'password' ? connection.password! : null,
    privateKey: connection.authType === 'key' ? connection.privateKey! : null,
  };
}

function describeSshError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function openRecoverySession(
  connection: RecoverySshConnection,
  options: { signal?: AbortSignal; openSession?: RecoverySshOpen; lookupFn?: RecoverySshLookup } = {}
): Promise<RecoverySshSession> {
  const target = await sshRecoveryTarget(connection, { lookupFn: options.lookupFn });
  const open = options.openSession ?? openSshSession;
  try {
    return await open(target, options.signal ? { signal: options.signal } : undefined);
  } catch (error) {
    throw new RecoveryError(`Could not connect to the server: ${describeSshError(error)}`, 400);
  }
}

/**
 * Portable listing of instance archives directly under the path or one
 * version folder below (destinationPath/<version>/lazybackup-instance-…).
 */
export function buildSshArchiveListCommand(remotePath: string): string {
  return (
    `${REMOTE_STANDARD_PATH} cd ${remotePathShellWord(remotePath)} && ` +
    `find . -maxdepth 2 -type f \\( -name 'lazybackup-instance-*.tar.gz' -o -name 'lazybackup-instance-*.tar.gz.age' \\) ` +
    `-exec stat -c '%Y %s %n' {} +`
  );
}

export function parseSshArchiveListing(stdout: string): RecoveryCandidate[] {
  const objects: InventoryObject[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const match = /^(\d+(?:\.\d+)?)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const mtime = Number(match[1]);
    const size = Number(match[2]);
    let key = match[3]!.trim();
    if (key.startsWith('./')) key = key.slice(2);
    if (!key || key.startsWith('/') || key.includes('\\')) continue;
    if (key.split('/').some((segment) => segment === '..' || segment === '')) continue;
    if (!Number.isFinite(mtime) || !Number.isFinite(size)) continue;
    objects.push({ key, size, mtime });
  }
  return filterRemoteRecoveryCandidates(objects);
}

export async function listSshRecoveryArchives(
  connection: RecoverySshConnection,
  options: { openSession?: RecoverySshOpen; signal?: AbortSignal; lookupFn?: RecoverySshLookup } = {}
): Promise<RecoveryCandidate[]> {
  const session = await openRecoverySession(connection, options);
  try {
    let result;
    try {
      result = await session.execCommand(buildSshArchiveListCommand(connection.path.trim()), {
        signal: options.signal,
      });
    } catch (error) {
      throw new RecoveryError(`Could not list files on the server: ${describeSshError(error)}`, 400);
    }
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || '').trim();
      if (/no such file|not found|cannot cd|does not exist/i.test(detail)) {
        throw new RecoveryError(`Path not found on the server: ${connection.path.trim()}`, 400);
      }
      throw new RecoveryError(
        `Could not list files on the server${detail ? `: ${detail}` : ` (exit ${result.code ?? 'unknown'})`}`,
        400
      );
    }
    return parseSshArchiveListing(result.stdout || '');
  } finally {
    session.dispose();
  }
}

function joinRemotePath(basePath: string, key: string): string {
  const base = basePath.trim();
  const relative = key.replace(/^\/+/, '');
  if (base === '~') return `~/${relative}`;
  const cleaned = base.replace(/\/+$/, '');
  if (!cleaned) return `/${relative}`;
  return `${cleaned}/${relative}`;
}

export async function downloadSshRecoveryArchive(
  connection: RecoverySshConnection,
  objectKey: string,
  destPath: string,
  options: {
    signal?: AbortSignal;
    onProgress?: (bytes: number) => void;
    expectedBytes?: number | null;
    openSession?: RecoverySshOpen;
    lookupFn?: RecoverySshLookup;
  } = {}
): Promise<{ size: number }> {
  assertRemoteArchiveKey(objectKey);
  if (options.expectedBytes && options.expectedBytes > 0) {
    await assertRecoveryDiskSpace(
      path.dirname(destPath),
      options.expectedBytes + 1024 * 1024
    );
  }
  const session = await openRecoverySession(connection, options);
  try {
    try {
      await session.downloadFile(joinRemotePath(connection.path, objectKey), destPath, {
        signal: options.signal,
        onProgress: options.onProgress,
      });
    } catch (error) {
      if (options.signal?.aborted) throw new RecoveryError('Download cancelled.', 400);
      throw new RecoveryError(`Could not download the archive: ${describeSshError(error)}`, 400);
    }
    const stat = await fs.stat(destPath);
    return { size: stat.size };
  } finally {
    session.dispose();
  }
}
