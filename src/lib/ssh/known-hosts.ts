import { promises as fs } from 'fs';
import path from 'path';

/** OpenSSH known_hosts host field: `name` or `[name]:port` when port !== 22. */
export function knownHostsHostField(host: string, port: number): string {
  const safeHost = host.trim();
  if (!safeHost || /[\r\n\s,]/.test(safeHost)) {
    throw new Error('Invalid SSH host');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid SSH port');
  }
  return port === 22 ? safeHost : `[${safeHost}]:${port}`;
}

export function getKnownHostsPath(): string {
  if (process.env.LAZYBACKUP_KNOWN_HOSTS) {
    return path.resolve(process.env.LAZYBACKUP_KNOWN_HOSTS);
  }
  const url = (process.env.DATABASE_URL || 'file:./data.db').trim();
  if (url.startsWith('file:')) {
    let filePath = url.slice('file:'.length);
    if (filePath.startsWith('///')) {
      filePath = filePath.slice(2);
    } else if (filePath.startsWith('//')) {
      const idx = filePath.indexOf('/', 2);
      filePath = idx >= 0 ? filePath.slice(idx) : filePath;
    } else {
      filePath = path.resolve(filePath);
    }
    return path.join(path.dirname(filePath), 'ssh_known_hosts');
  }
  return path.join(path.resolve(process.env.BACKUP_STORAGE_PATH || './backups'), 'ssh_known_hosts');
}

export async function ensureKnownHostsFile(): Promise<string> {
  const filePath = getKnownHostsPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await fs.access(filePath);
  } catch {
    await fs.writeFile(filePath, '', { mode: 0o600 });
  }
  return filePath;
}

/**
 * OpenSSH CLI options for trust-on-first-use: unknown host keys are pinned into
 * the app known_hosts file, a changed key fails closed.
 */
export function sshHostKeyCliOptions(knownHostsPath: string): string[] {
  return [
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `UserKnownHostsFile=${knownHostsPath}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'HashKnownHosts=no',
    '-o',
    'LogLevel=ERROR',
  ];
}

/** Host key options plus non-interactive `BatchMode=yes` (rsync/scp/streams). */
export function sshStrictHostKeyCliOptions(knownHostsPath: string): string[] {
  return ['-o', 'BatchMode=yes', ...sshHostKeyCliOptions(knownHostsPath)];
}

/**
 * OpenSSH CLI options that only accept host keys already pinned in the given
 * known_hosts file (`StrictHostKeyChecking=yes`). Used when a direct
 * server-to-server transfer copies known_hosts to the source: an unknown
 * destination key must fail (and fall back to the relay) instead of TOFU-ing
 * a key on a host we have not verified.
 */
export function sshStrictHostKeyPinnedCliOptions(knownHostsPath: string): string[] {
  const options = sshStrictHostKeyCliOptions(knownHostsPath);
  const index = options.indexOf('StrictHostKeyChecking=accept-new');
  if (index !== -1) {
    options[index] = 'StrictHostKeyChecking=yes';
  }
  return options;
}
