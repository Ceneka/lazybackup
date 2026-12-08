import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { eq } from 'drizzle-orm';
import { promises as fs } from 'fs';
import { homedir } from 'os';
import path from 'path';
import { promisify } from 'util';
import { NodeSSH } from 'node-ssh';
import { db } from '../db';
import { servers, sshKeys } from '../db/schema';
import { createHostVerifier } from './known-hosts';
import {
  buildRsyncArgv,
  buildScpArgv,
  formatRshArgument,
  runRsync,
  runScp,
  sshCliArgv,
  sshUserHost,
} from './rsync';
import { ensureSshTempDir } from './temp-dir';

const execFileAsync = promisify(execFile);

export type Server = typeof servers.$inferSelect;

/**
 * Expand a stored `systemKeyPath` before reading it on this host.
 * `~` and `~/…` become the current user's home; `~user`, absolute and relative
 * paths are returned unchanged. The DB keeps the original value.
 */
export function resolveSystemKeyPath(inputPath: string): string {
  const target = inputPath.trim();
  return target.replace(/^~(?=\/|$)/, process.env.HOME || homedir());
}

/** Same key material used by node-ssh; required for host-side rsync/scp which cannot use the DB directly. */
export async function resolvePrivateKeyForServer(server: Server): Promise<string> {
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
 * Prepare key text for OpenSSH CLI (scp/rsync). ssh2 is more lenient than native ssh;
 * DB/JSON often stores CRLF or literal \\n sequences which break libcrypto PEM parsing.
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

/** True if remote `command -v` found an executable (POSIX; avoids flaky `which` + stderr checks). */
export function remoteCommandFound(result: {
  stdout: string;
  stderr?: string;
  code?: number | null;
}): boolean {
  const okCode = result.code === 0 || result.code === null || result.code === undefined;
  return okCode && result.stdout.trim().length > 0;
}

/** Non-interactive SSH sessions often get a minimal PATH (no /usr/bin), so bare `command -v rsync` fails. */
const REMOTE_STANDARD_PATH =
  'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"';

/**
 * Whether rsync exists on the remote host. Backups **prefer** this: if true, rsync is used and SCP is not.
 */
export async function checkRemoteHasRsync(ssh: NodeSSH): Promise<boolean> {
  const r1 = await ssh.execCommand(`${REMOTE_STANDARD_PATH} command -v rsync`);
  if (remoteCommandFound(r1)) {
    return true;
  }
  const r2 = await ssh.execCommand(
    '[ -x /usr/bin/rsync ] && echo /usr/bin/rsync || [ -x /usr/local/bin/rsync ] && echo /usr/local/bin/rsync || [ -x /bin/rsync ] && echo /bin/rsync || true'
  );
  return remoteCommandFound(r2);
}

/**
 * Whether the OpenSSH `scp` client exists on **this** machine (the app host).
 * Used only as a **fallback** when {@link checkRemoteHasRsync} is false.
 */
export async function checkLocalHasScp(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('sh', ['-c', 'command -v scp'], {
      timeout: 5000,
    });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Probes what backup execution will do: **rsync on the remote if available**, else **local scp** if available.
 * `scpAvailable` is still reported when rsync is true (informational); backups never use SCP in that case.
 */
export async function getBackupTransportCapabilities(ssh: NodeSSH): Promise<{
  rsyncAvailable: boolean;
  scpAvailable: boolean;
}> {
  const [rsyncAvailable, scpAvailable] = await Promise.all([
    checkRemoteHasRsync(ssh),
    checkLocalHasScp(),
  ]);
  return { rsyncAvailable, scpAvailable };
}

export async function connectToServer(server: Server): Promise<NodeSSH> {

  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    console.error('❌ Not server environment');
    throw new Error('Not server environment');
  }

  const ssh = new NodeSSH();
  /** ssh2 only reports “Host denied (verification failed)”; keep the actionable reason. */
  let hostKeyRejection: string | undefined;
  const hostVerifier = createHostVerifier(server.host, server.port, (reason) => {
    hostKeyRejection = reason;
  });

  try {
    // If using password authentication
    if (server.authType === 'password' && server.password) {
      await ssh.connect({
        host: server.host,
        port: server.port,
        username: server.username,
        password: server.password,
        hostVerifier,
      } as Parameters<NodeSSH['connect']>[0]);
    } else if (server.authType === 'key') {
      const privateKey = await resolvePrivateKeyForServer(server);
      await ssh.connect({
        host: server.host,
        port: server.port,
        username: server.username,
        privateKey,
        hostVerifier,
      } as Parameters<NodeSSH['connect']>[0]);
    } else {
      throw new Error('Invalid authentication configuration');
    }

    return ssh;
  } catch (error) {
    console.error(`Failed to connect to server ${server.name}:`, error);
    if (hostKeyRejection) {
      throw new Error(hostKeyRejection);
    }
    throw error;
  }
}

/**
 * Test SSH and report transport: backups **prefer rsync on the remote**, then **fall back to local scp**.
 */
export async function testServerBackupCapabilities(server: Server): Promise<{
  success: boolean;
  rsyncAvailable: boolean;
  scpAvailable: boolean;
  dockerAvailable: boolean;
  message?: string;
}> {
  try {
    // First connect to the server
    const ssh = await connectToServer(server);

    const { rsyncAvailable, scpAvailable } = await getBackupTransportCapabilities(ssh);
    const { checkRemoteDockerAvailable } = await import('../docker/volumes');
    const dockerAvailable = await checkRemoteDockerAvailable(ssh);

    ssh.dispose();

    let message = "Connection successful. ";
    if (rsyncAvailable) {
      message +=
        "Backups will use rsync on the remote host (preferred). SCP is not used when rsync is available.";
    } else if (scpAvailable) {
      message +=
        "Rsync is not on the remote host; backups will fall back to the SCP client on this machine.";
    } else {
      message +=
        "No rsync on the remote host and no SCP client on this machine — nothing to fall back to. Backups cannot run.";
    }
    if (dockerAvailable) {
      message += " Docker is available for volume backups.";
    } else {
      message += " Docker was not detected (volume backups unavailable).";
    }

    return {
      success: true,
      rsyncAvailable,
      scpAvailable,
      dockerAvailable,
      message
    };
  } catch (error) {
    console.error(`Backup capabilities test failed for server ${server.name}:`, error);
    return {
      success: false,
      rsyncAvailable: false,
      scpAvailable: false,
      dockerAvailable: false,
      message: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

export type PushFileOptions = {
  localPath: string;
  remotePath: string;
  username: string;
  host: string;
  port: number;
  identityKeyPath: string;
  rsyncAvailable: boolean;
  scpAvailable: boolean;
};

/**
 * Push a local file to the remote host (rsync preferred, else scp).
 */
export async function pushFileToRemote(options: PushFileOptions): Promise<{
  method: 'rsync' | 'scp';
  stdout: string;
  stderr: string;
}> {
  const remoteTarget = `${sshUserHost(options.username, options.host)}:${options.remotePath}`;

  if (options.rsyncAvailable) {
    const rsh = formatRshArgument(await sshCliArgv({ port: options.port, keyPath: options.identityKeyPath }));
    const result = await runRsync(
      buildRsyncArgv({
        sourcePath: options.localPath,
        destinationPath: remoteTarget,
        rsh,
      })
    );
    return { method: 'rsync', stdout: result.stdout, stderr: result.stderr };
  }

  if (options.scpAvailable) {
    const { ensureKnownHostsFile } = await import('./known-hosts');
    const knownHostsPath = await ensureKnownHostsFile();
    const result = await runScp([
      ...buildScpArgv({
        port: options.port,
        keyPath: options.identityKeyPath,
        knownHostsPath,
      }),
      options.localPath,
      remoteTarget,
    ]);
    return { method: 'scp', stdout: result.stdout, stderr: result.stderr };
  }

  throw new Error(
    'Cannot push file: rsync was not found on the remote host and the SCP client was not found on this machine.'
  );
}

/**
 * Pull a remote file to the local host (rsync preferred, else scp).
 */
export async function pullFileFromRemote(options: {
  remotePath: string;
  localPath: string;
  username: string;
  host: string;
  port: number;
  identityKeyPath: string;
  rsyncAvailable: boolean;
  scpAvailable: boolean;
}): Promise<{
  method: 'rsync' | 'scp';
  stdout: string;
  stderr: string;
}> {
  const remoteSource = `${sshUserHost(options.username, options.host)}:${options.remotePath}`;

  if (options.rsyncAvailable) {
    const rsh = formatRshArgument(await sshCliArgv({ port: options.port, keyPath: options.identityKeyPath }));
    const result = await runRsync(
      buildRsyncArgv({
        sourcePath: remoteSource,
        destinationPath: options.localPath,
        rsh,
      })
    );
    return { method: 'rsync', stdout: result.stdout, stderr: result.stderr };
  }

  if (options.scpAvailable) {
    const { ensureKnownHostsFile } = await import('./known-hosts');
    const knownHostsPath = await ensureKnownHostsFile();
    const result = await runScp([
      ...buildScpArgv({
        port: options.port,
        keyPath: options.identityKeyPath,
        knownHostsPath,
      }),
      remoteSource,
      options.localPath,
    ]);
    return { method: 'scp', stdout: result.stdout, stderr: result.stderr };
  }

  throw new Error(
    'Cannot pull file: rsync was not found on the remote host and the SCP client was not found on this machine.'
  );
} 
