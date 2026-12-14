import { execFile } from 'child_process';
import { promisify } from 'util';
import type { Server } from './identity';
import {
  openSshSession,
  type OpenSshSessionOptions,
  type SshSession,
} from './session';
import {
  buildRsyncArgv,
  buildScpArgv,
  formatRshArgument,
  runRsync,
  runScp,
  sshCliArgv,
  sshUserHost,
} from './rsync';

const execFileAsync = promisify(execFile);

export type {
  Server,
  ServerKeySource,
} from './identity';
export {
  normalizePrivateKeyForOpenSsh,
  resolvePrivateKeyForServer,
  resolvePrivateKeyForSshKeyId,
  resolveSystemKeyPath,
  writeTemporarySshIdentityFile,
} from './identity';
export type {
  OpenSshSessionOptions,
  SshCommandResult,
  SshExecOptions,
} from './session';
export { openSshSession, SshSession } from './session';
export type { ConnectRetryInfo, ConnectRetrySleep } from './connect-retry';
export { isTransientSshConnectError, withConnectRetry } from './connect-retry';

export type ConnectToServerOptions = Pick<
  OpenSshSessionOptions,
  'signal' | 'onRetry' | 'connectRetry'
>;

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
export async function checkRemoteHasRsync(ssh: SshSession): Promise<boolean> {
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
export async function getBackupTransportCapabilities(ssh: SshSession): Promise<{
  rsyncAvailable: boolean;
  scpAvailable: boolean;
}> {
  const [rsyncAvailable, scpAvailable] = await Promise.all([
    checkRemoteHasRsync(ssh),
    checkLocalHasScp(),
  ]);
  return { rsyncAvailable, scpAvailable };
}

/**
 * Open the multiplexed OpenSSH control session used for Docker/database/SSH
 * helper operations. Transfers still use rsync/scp/streams with an identity file.
 */
export async function connectToServer(
  server: Server,
  options: ConnectToServerOptions = {}
): Promise<SshSession> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') {
    console.error('❌ Not server environment');
    throw new Error('Not server environment');
  }

  try {
    return await openSshSession(server, options);
  } catch (error) {
    console.error(`Failed to connect to server ${server.name}:`, error);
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

    let message = 'Connection successful. ';
    if (rsyncAvailable) {
      message +=
        'Backups will use rsync on the remote host (preferred). SCP is not used when rsync is available.';
    } else if (scpAvailable) {
      message +=
        'Rsync is not on the remote host; backups will fall back to the SCP client on this machine.';
    } else {
      message +=
        'No rsync on the remote host and no SCP client on this machine — nothing to fall back to. Backups cannot run.';
    }
    if (dockerAvailable) {
      message += ' Docker is available for volume backups.';
    } else {
      message += ' Docker was not detected (volume backups unavailable).';
    }

    return {
      success: true,
      rsyncAvailable,
      scpAvailable,
      dockerAvailable,
      message,
    };
  } catch (error) {
    console.error(`Backup capabilities test failed for server ${server.host}:`, error);
    return {
      success: false,
      rsyncAvailable: false,
      scpAvailable: false,
      dockerAvailable: false,
      message: error instanceof Error ? error.message : 'Unknown error',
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
  /** Cap the transfer in KiB/s. Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
  /** Abort the transfer (run cancelled); the child process is killed. */
  signal?: AbortSignal;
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
        bandwidthLimitKbps: options.bandwidthLimitKbps,
      }),
      { signal: options.signal }
    );
    return { method: 'rsync', stdout: result.stdout, stderr: result.stderr };
  }

  if (options.scpAvailable) {
    const { ensureKnownHostsFile } = await import('./known-hosts');
    const knownHostsPath = await ensureKnownHostsFile();
    const result = await runScp(
      [
        ...buildScpArgv({
          port: options.port,
          keyPath: options.identityKeyPath,
          knownHostsPath,
          bandwidthLimitKbps: options.bandwidthLimitKbps,
        }),
        options.localPath,
        remoteTarget,
      ],
      { signal: options.signal }
    );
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
  /** Cap the transfer in KiB/s. Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
  /** Abort the transfer (run cancelled); the child process is killed. */
  signal?: AbortSignal;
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
        bandwidthLimitKbps: options.bandwidthLimitKbps,
      }),
      { signal: options.signal }
    );
    return { method: 'rsync', stdout: result.stdout, stderr: result.stderr };
  }

  if (options.scpAvailable) {
    const { ensureKnownHostsFile } = await import('./known-hosts');
    const knownHostsPath = await ensureKnownHostsFile();
    const result = await runScp(
      [
        ...buildScpArgv({
          port: options.port,
          keyPath: options.identityKeyPath,
          knownHostsPath,
          bandwidthLimitKbps: options.bandwidthLimitKbps,
        }),
        remoteSource,
        options.localPath,
      ],
      { signal: options.signal }
    );
    return { method: 'scp', stdout: result.stdout, stderr: result.stderr };
  }

  throw new Error(
    'Cannot pull file: rsync was not found on the remote host and the SCP client was not found on this machine.'
  );
}
