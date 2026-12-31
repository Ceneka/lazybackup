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
} from './rsync';
import { pushFileOverSsh } from './push-file';
import { localRsyncOperand, scpRemoteSource } from './remote-operand';
import { REMOTE_STANDARD_PATH } from './remote-path';
import { detectRestrictedShell } from './restricted-shell';
import { RESTRICTED_SHELL_MESSAGE } from './restricted-shell-text';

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

/** Whether the sqlite3 CLI exists on the remote host (consistent SQLite dumps). */
export async function checkRemoteHasSqlite3(ssh: SshSession): Promise<boolean> {
  const result = await ssh.execCommand(`${REMOTE_STANDARD_PATH} command -v sqlite3`);
  return remoteCommandFound(result);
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

export type BackupTransportCapabilities = {
  rsyncAvailable: boolean;
  scpAvailable: boolean;
  /** SSH works, but the account has no real shell (Storage Box, rsync.net). */
  restrictedShell: boolean;
};

const transportCapabilitiesCache = new WeakMap<
  object,
  Promise<BackupTransportCapabilities>
>();

/**
 * Probes what backup execution will do: **rsync on the remote if available**, else **local scp** if available.
 * `scpAvailable` is still reported when rsync is true (informational); backups never use SCP in that case.
 * The restricted-shell probe only runs when the rsync check failed, so healthy
 * rsync servers pay no extra round trip; the result is cached per session.
 */
export async function getBackupTransportCapabilities(
  ssh: SshSession
): Promise<BackupTransportCapabilities> {
  const cached = transportCapabilitiesCache.get(ssh);
  if (cached) return cached;
  const pending = (async () => {
    const [rsyncAvailable, scpAvailable] = await Promise.all([
      checkRemoteHasRsync(ssh),
      checkLocalHasScp(),
    ]);
    const restrictedShell =
      !rsyncAvailable && (await detectRestrictedShell(ssh)) === 'restricted';
    return { rsyncAvailable, scpAvailable, restrictedShell };
  })();
  transportCapabilitiesCache.set(ssh, pending);
  try {
    return await pending;
  } catch (error) {
    transportCapabilitiesCache.delete(ssh);
    throw error;
  }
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
 * Test SSH and report transport: backups **prefer rsync on the remote**, then fall back to SSH streams.
 */
export async function testServerBackupCapabilities(server: Server): Promise<{
  success: boolean;
  rsyncAvailable: boolean;
  scpAvailable: boolean;
  dockerAvailable: boolean;
  sqliteAvailable: boolean;
  restrictedShell: boolean;
  message?: string;
}> {
  try {
    // First connect to the server
    const ssh = await connectToServer(server);

    const { rsyncAvailable, scpAvailable, restrictedShell } =
      await getBackupTransportCapabilities(ssh);
    if (restrictedShell) {
      ssh.dispose();
      return {
        success: false,
        rsyncAvailable: false,
        scpAvailable: false,
        dockerAvailable: false,
        sqliteAvailable: false,
        restrictedShell: true,
        message: RESTRICTED_SHELL_MESSAGE,
      };
    }
    const { checkRemoteDockerAvailable } = await import('../docker/volumes');
    const [dockerAvailable, sqliteAvailable] = await Promise.all([
      checkRemoteDockerAvailable(ssh),
      checkRemoteHasSqlite3(ssh),
    ]);

    ssh.dispose();

    let message = 'Connection successful. ';
    if (rsyncAvailable) {
      message +=
        'Backups will use rsync on the remote host (preferred). SCP is not used when rsync is available.';
    } else if (scpAvailable) {
      message +=
        'Rsync is not on the remote host; folders will be copied as a tar stream over SSH (every file each run, no mirror deletes). Install rsync there for incremental copies.';
    } else {
      message +=
        'No rsync on the remote host and no SCP client on this machine — nothing to fall back to. Backups cannot run.';
    }
    if (dockerAvailable) {
      message += ' Docker is available for volume backups.';
    } else {
      message += ' Docker was not detected (volume backups unavailable).';
    }
    if (sqliteAvailable) {
      message += ' sqlite3 is available for SQLite database backups.';
    } else {
      message +=
        ' sqlite3 was not found (SQLite backups need sqlite3 or python3 on the remote host).';
    }

    return {
      success: true,
      rsyncAvailable,
      scpAvailable,
      dockerAvailable,
      sqliteAvailable,
      restrictedShell: false,
      message,
    };
  } catch (error) {
    console.error(`Backup capabilities test failed for server ${server.host}:`, error);
    return {
      success: false,
      rsyncAvailable: false,
      scpAvailable: false,
      dockerAvailable: false,
      sqliteAvailable: false,
      restrictedShell: false,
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
  /** `remotePath` is itself a temporary name the caller renames and cleans up. */
  toTemporaryName?: boolean;
  /** Cap the transfer in KiB/s. Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
  /** Abort the transfer (run cancelled); the child process is killed. */
  signal?: AbortSignal;
};

/**
 * Push a local file to the remote host: rsync, or a plain SSH stream when the
 * server has no rsync (see push-file.ts for why not scp).
 */
export async function pushFileToRemote(options: PushFileOptions): Promise<{
  method: 'rsync' | 'ssh';
  stdout: string;
  stderr: string;
}> {
  if (options.rsyncAvailable) {
    const rsh = formatRshArgument(await sshCliArgv({ port: options.port, keyPath: options.identityKeyPath }));
    const result = await runRsync(
      buildRsyncArgv({
        sourcePath: options.localPath,
        destinationPath: await localRsyncOperand(options, options.remotePath),
        rsh,
        bandwidthLimitKbps: options.bandwidthLimitKbps,
      }),
      { signal: options.signal }
    );
    return { method: 'rsync', stdout: result.stdout, stderr: result.stderr };
  }

  const result = await pushFileOverSsh({
    target: options,
    localPath: options.localPath,
    remotePath: options.remotePath,
    toTemporaryName: options.toTemporaryName,
    bandwidthLimitKbps: options.bandwidthLimitKbps,
    signal: options.signal,
  });
  return { method: 'ssh', ...result };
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
  if (options.rsyncAvailable) {
    const rsh = formatRshArgument(await sshCliArgv({ port: options.port, keyPath: options.identityKeyPath }));
    const result = await runRsync(
      buildRsyncArgv({
        sourcePath: await localRsyncOperand(options, options.remotePath),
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
        scpRemoteSource(options, options.remotePath),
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
