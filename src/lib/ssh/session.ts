/**
 * SSH control channel over the system OpenSSH binary.
 *
 * LazyBackup used to drive servers through an in-process SSH library. That
 * pulled a native-crypto dependency into the image just to run shell commands,
 * while the actual file transfers already used `ssh`/`rsync`/`scp`. This module
 * replaces that channel: one multiplexed master connection per operation
 * (`ControlMaster`/`ControlPath`), and `ssh user@host <command>` for every
 * command, so the same argv, the same known_hosts pinning and the same
 * `-F /dev/null` isolation apply everywhere.
 *
 * Password servers keep working without sshpass: the password is written to a
 * mode-0600 file, and `SSH_ASKPASS` points at a tiny script that `cat`s that
 * file. The password never appears in argv, environment variables or logs.
 *
 * `spawnImpl` is an injectable seam: tests provide a fake child process instead
 * of mocking `child_process` (Bun module mocks are process-wide).
 */
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { constants as fsConstants, createReadStream, createWriteStream } from 'fs';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { Readable, Writable } from 'stream';
import {
  isTransientSshConnectError,
  withConnectRetry,
  type ConnectRetrySleep,
} from './connect-retry';
import { resolvePrivateKeyForServer, writeTemporarySshIdentityFile } from './identity';
import { ensureKnownHostsFile, knownHostsHostField, sshHostKeyCliOptions } from './known-hosts';
import {
  assertSshPort,
  remotePathShellWord,
  sshUserHost,
} from './rsync';
import { ensureSshTempDir } from './temp-dir';

/** Generous cap for remote listings/logs; stderr is kept small for messages. */
const STDOUT_LIMIT = 64 * 1024 * 1024;
const STDERR_LIMIT = 1024 * 1024;

/** How long to wait for stdio EOF after the process exited. */
const STDIO_DRAIN_GRACE_MS = 500;

/** `-f` + ControlPersist: how long an orphaned master may linger. */
const CONTROL_PERSIST_SECONDS = 600;

/**
 * Conservative limit for the control socket path. Linux `sockaddr_un` is 108
 * bytes including the trailing NUL; other platforms are shorter.
 */
const CONTROL_SOCKET_PATH_LIMIT = 100;

const ASKPASS_SCRIPT_NAME = 'askpass.sh';
const ASKPASS_SCRIPT_BODY = '#!/bin/sh\nexec cat -- "$LAZYBACKUP_ASKPASS_FILE"\n';
const askpassScripts = new Map<string, Promise<string>>();

export type SshCommandResult = {
  /** Remote exit status (`null` when the connection channelled a signal). */
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

export type SshExecOptions = {
  stdin?: string | Buffer;
  /** Stream a local file into the remote command's stdin (no memory buffer). */
  stdinPath?: string;
  signal?: AbortSignal;
  /** Receive raw output as it arrives; that stream is then empty in the result. */
  onStdout?: (chunk: Buffer | string) => void;
  onStderr?: (chunk: Buffer | string) => void;
};

export type SshSpawnOptions = {
  stdio: ['ignore' | 'pipe', 'ignore' | 'pipe', 'ignore' | 'pipe'];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
};

/**
 * Minimal surface of a spawned process used here. Structural so tests can pass
 * a lightweight fake without typing all of `ChildProcess`.
 */
export type SshChildProcess = {
  stdout: Readable | null;
  stderr: Readable | null;
  stdin: Writable | null;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
  once(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
  kill(signal?: NodeJS.Signals): boolean;
};

export type SshSpawn = (
  command: string,
  args: readonly string[],
  options: SshSpawnOptions
) => SshChildProcess;

const defaultSpawn: SshSpawn = (command, args, options) =>
  spawn(command, [...args], options as Parameters<typeof spawn>[2]) as unknown as SshChildProcess;

/** Endpoint fields needed to open a control session (a full server row fits). */
export type SshSessionTarget = {
  host: string;
  port: number;
  username: string;
  authType: string;
  password?: string | null;
  privateKey?: string | null;
  sshKeyId?: string | null;
  systemKeyPath?: string | null;
};

export type OpenSshSessionOptions = {
  spawnImpl?: SshSpawn;
  /**
   * Key-auth seams. Tests pass their own so a process-wide `mock.module` of
   * `@/lib/ssh` from another file (non-isolated Alpine runs) cannot swap them.
   */
  resolvePrivateKey?: typeof resolvePrivateKeyForServer;
  writeIdentityFile?: typeof writeTemporarySshIdentityFile;
  /** Abort the connection attempt and any retry backoff (run cancelled/timed out). */
  signal?: AbortSignal;
  /** Called with a readable line whenever a transient connection failure is retried. */
  onRetry?: (message: string) => void;
  /** Retry seams; tests inject sleep/backoff so they never wait in real time. */
  connectRetry?: {
    maxAttempts?: number;
    backoffMs?: readonly number[];
    sleep?: ConnectRetrySleep;
  };
};

type Collector = { onChunk: (chunk: unknown) => void; value: () => string };

function collector(limit: number): Collector {
  let text = '';
  let truncated = false;
  return {
    onChunk(chunk: unknown) {
      const piece = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (text.length >= limit) {
        truncated = true;
        return;
      }
      const room = limit - text.length;
      text += piece.slice(0, room);
      if (piece.length > room) truncated = true;
    },
    value() {
      const trimmed = text.trim();
      if (!trimmed) return '';
      return truncated ? `${trimmed}\n…(output truncated)` : trimmed;
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPipeClosedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return (
    code === 'EPIPE' ||
    code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    code === 'ERR_STREAM_DESTROYED'
  );
}

/** Resolve when `promise` settles or after `ms`, whichever comes first. */
function bounded(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    promise.then(finish, finish);
  });
}

/**
 * Run one `ssh` process and collect its output. A non-zero exit is returned to
 * the caller (remote commands may legitimately exit non-zero); only a spawn
 * failure (binary missing, aborted) throws.
 */
async function runSshProcess(options: {
  argv: string[];
  spawnImpl: SshSpawn;
  env?: NodeJS.ProcessEnv;
  stdin?: string | Buffer;
  stdinPath?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  label: string;
  onStdout?: (chunk: Buffer | string) => void;
  onStderr?: (chunk: Buffer | string) => void;
}): Promise<SshCommandResult> {
  const stdout = collector(STDOUT_LIMIT);
  const stderr = collector(STDERR_LIMIT);
  const wantsStdin = options.stdin !== undefined || options.stdinPath !== undefined;

  let child: SshChildProcess;
  try {
    child = options.spawnImpl(options.argv[0]!, options.argv.slice(1), {
      stdio: [wantsStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: options.env,
      signal: options.signal,
    });
  } catch (error) {
    throw new Error(`${options.label} failed: ${errorMessage(error)}`);
  }

  child.stdout?.on('data', (chunk: unknown) =>
    options.onStdout ? options.onStdout(chunk as Buffer) : stdout.onChunk(chunk)
  );
  child.stderr?.on('data', (chunk: unknown) =>
    options.onStderr ? options.onStderr(chunk as Buffer) : stderr.onChunk(chunk)
  );

  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | null = null;
  // Never reject: an unhandled child 'error' event terminates the process.
  const exit = new Promise<void>((resolve) => {
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited) return;
      exitCode = code;
      exitSignal = signal;
      exited = true;
      resolve();
    };
    child.once('error', (error) => {
      spawnError = error;
      exited = true;
      resolve();
    });
    child.once('exit', settle);
    child.once('close', settle);
  });
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
  });

  let inputError: Error | null = null;
  if (options.stdinPath) {
    if (!child.stdin) {
      throw new Error(`${options.label} failed: the spawned process has no stdin stream`);
    }
    const input = createReadStream(options.stdinPath);
    input.once('error', (error) => {
      inputError = error as Error;
    });
    pipeline(input, child.stdin).catch((error) => {
      // EPIPE means the remote stopped reading; the exit status explains it.
      if (!isPipeClosedError(error)) inputError = error as Error;
    });
  } else if (options.stdin !== undefined) {
    if (!child.stdin) {
      throw new Error(`${options.label} failed: the spawned process has no stdin stream`);
    }
    child.stdin.end(options.stdin);
  } else if (wantsStdin) {
    throw new Error(`${options.label} failed: the spawned process has no stdin stream`);
  }

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (options.timeoutMs) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }, options.timeoutMs);
    timer.unref?.();
  }

  await exit;
  if (timer) clearTimeout(timer);
  if (!spawnError) {
    await bounded(closed, STDIO_DRAIN_GRACE_MS);
  }

  if (spawnError) {
    throw new Error(`${options.label} failed: ${errorMessage(spawnError)}`);
  }
  if (inputError) {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    throw new Error(
      `${options.label} failed: cannot read ${options.stdinPath}: ${errorMessage(inputError)}`
    );
  }

  const collectedStderr = stderr.value();
  return {
    code: exitCode,
    signal: exitSignal,
    stdout: stdout.value(),
    stderr:
      timedOut && !collectedStderr
        ? 'ssh: connect: Connection timed out'
        : collectedStderr,
  };
}

const targetLabel = (server: Pick<SshSessionTarget, 'username' | 'host' | 'port'>) =>
  `${server.username}@${server.host}:${server.port}`;

/**
 * Turn the ssh stderr of a failed connection into an actionable message.
 * Only used while opening the master connection (exec failures are returned to
 * callers as results).
 */
function classifyConnectionError(options: {
  stderr: string;
  server: Pick<SshSessionTarget, 'username' | 'host' | 'port'>;
  knownHostsPath: string;
  askpassScript?: string;
}): string {
  const { stderr, server, knownHostsPath, askpassScript } = options;
  const target = targetLabel(server);
  const detail = stderr.trim();

  if (
    askpassScript &&
    /askpass/i.test(detail) &&
    /(permission denied|exec format|no such file|cannot execute|not permitted)/i.test(detail)
  ) {
    return (
      `Password authentication needs an executable SSH temp directory: the askpass script ` +
      `${askpassScript} could not run (is the directory mounted noexec?). ${detail}`
    );
  }
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(detail)) {
    return (
      `SSH host key mismatch for ${knownHostsHostField(server.host, server.port)}. ` +
      `Refusing to connect. The host key changed; remove the stale pin from the known_hosts ` +
      `file (${knownHostsPath}) if this host was legitimately replaced.`
    );
  }
  if (/Permission denied|Too many authentication failures/i.test(detail)) {
    return `SSH authentication failed for ${target}`;
  }
  if (/Connection timed out|Operation timed out|timed out/i.test(detail)) {
    return `SSH connection to ${target} timed out${detail ? `: ${detail}` : ''}`;
  }
  if (/Connection refused/i.test(detail)) {
    return `SSH connection to ${target} was refused${detail ? `: ${detail}` : ''}`;
  }
  if (/Could not resolve hostname|Name or service not known/i.test(detail)) {
    return `Could not resolve SSH host ${server.host}${detail ? `: ${detail}` : ''}`;
  }
  if (/No route to host|Network is unreachable/i.test(detail)) {
    return `SSH connection to ${target} failed: ${detail}`;
  }
  return `SSH connection to ${target} failed${detail ? `: ${detail}` : ''}`;
}

/**
 * A short control-socket directory. The host temp dir comes first: the SSH temp
 * dir may sit on a bind mount that cannot hold unix sockets (NFS, virtiofs,
 * Docker Desktop shares) or whose path exceeds `sockaddr_un.sun_path`.
 * `mkdtemp` creates a fresh 0700 directory atomically (no pre-created dir or
 * symlink in a shared /tmp can be reused).
 */
async function createControlDirectory(
  sshTempDir: string
): Promise<{ dir: string; controlPath: string }> {
  // mkdtemp appends 6 characters; `/sock` adds 5 more.
  const prefixes = [path.join(tmpdir(), 'lbcm-'), path.join(sshTempDir, 'cm-')];
  let lastError: unknown;
  for (const prefix of prefixes) {
    if (Buffer.byteLength(prefix) + 6 + 5 > CONTROL_SOCKET_PATH_LIMIT) continue;
    try {
      const dir = await fs.mkdtemp(prefix);
      await fs.chmod(dir, 0o700);
      return { dir, controlPath: path.join(dir, 'sock') };
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) {
    throw new Error(`Cannot create an SSH control socket directory: ${errorMessage(lastError)}`);
  }
  throw new Error(
    'Cannot create a short SSH control socket path; set SSH_KEYS_PATH or TMPDIR to a shorter directory.'
  );
}

/** Idempotent, shareable askpass script that prints the per-session password file. */
async function ensureAskpassScript(sshTempDir: string): Promise<string> {
  const cached = askpassScripts.get(sshTempDir);
  if (cached) {
    // A tmp cleaner (systemd-tmpfiles, tmpreaper) may delete an old script
    // while the app keeps running; recreate it instead of failing every login.
    const existing = await cached.catch(() => null);
    if (existing && (await fs.access(existing, fsConstants.X_OK).then(() => true, () => false))) {
      return existing;
    }
    askpassScripts.delete(sshTempDir);
  }

  const scriptPath = path.join(sshTempDir, ASKPASS_SCRIPT_NAME);
  const pending = (async () => {
    // Write-then-rename: a second process (or a concurrent session) must never
    // observe a truncated script and fail authentication.
    const tempPath = `${scriptPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tempPath, ASKPASS_SCRIPT_BODY, { mode: 0o700 });
    await fs.chmod(tempPath, 0o700);
    await fs.rename(tempPath, scriptPath);
    return scriptPath;
  })().catch((error) => {
    askpassScripts.delete(sshTempDir);
    throw new Error(
      `Password authentication needs an executable SSH temp directory: cannot write ${scriptPath}: ${errorMessage(error)}`
    );
  });
  askpassScripts.set(sshTempDir, pending);
  return pending;
}

function baseSshOptions(options: {
  port: number;
  knownHostsPath: string;
  keyPath?: string;
  password: boolean;
}): string[] {
  const parts = ['-p', String(options.port), '-F', '/dev/null'];
  if (options.keyPath) {
    parts.push('-i', options.keyPath);
  }
  parts.push(...sshHostKeyCliOptions(options.knownHostsPath));
  parts.push('-o', options.password ? 'BatchMode=no' : 'BatchMode=yes');
  if (options.keyPath) {
    parts.push('-o', 'IdentitiesOnly=yes');
  }
  if (options.password) {
    parts.push(
      '-o',
      'PreferredAuthentications=password,keyboard-interactive',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'NumberOfPasswordPrompts=1'
    );
  }
  return parts;
}

function connectionOptions(controlPath: string, master: boolean): string[] {
  const parts = [
    '-o',
    `ControlPath=${controlPath}`,
    '-o',
    'ConnectTimeout=20',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=4',
  ];
  if (master) {
    parts.push(
      '-M',
      '-N',
      '-f',
      '-o',
      'ControlMaster=yes',
      '-o',
      `ControlPersist=${CONTROL_PERSIST_SECONDS}`
    );
  } else {
    parts.push('-o', 'ControlMaster=no');
  }
  return parts;
}

type SshSessionInit = {
  server: Pick<SshSessionTarget, 'username' | 'host' | 'port'>;
  port: number;
  knownHostsPath: string;
  controlPath: string;
  controlDir: string;
  keyPath?: string;
  passwordFile?: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl: SshSpawn;
  cleanupIdentity?: () => Promise<void>;
};

/**
 * Multiplexed control connection to one server. Commands reuse the master
 * socket; `dispose()` is synchronous (callers do not await it) and idempotent.
 */
export class SshSession {
  readonly target: string;
  private readonly port: number;
  private readonly knownHostsPath: string;
  private readonly controlPath: string;
  private readonly controlDir: string;
  private readonly keyPath?: string;
  private readonly passwordFile?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly spawnImpl: SshSpawn;
  private readonly cleanupIdentity?: () => Promise<void>;

  private active = true;
  private disposePromise: Promise<void> | null = null;

  constructor(init: SshSessionInit) {
    this.target = sshUserHost(init.server.username, init.server.host);
    this.port = init.port;
    this.knownHostsPath = init.knownHostsPath;
    this.controlPath = init.controlPath;
    this.controlDir = init.controlDir;
    this.keyPath = init.keyPath;
    this.passwordFile = init.passwordFile;
    this.env = init.env;
    this.spawnImpl = init.spawnImpl;
    this.cleanupIdentity = init.cleanupIdentity;
  }

  /** `ssh` options shared by every command (no control options). */
  private baseOptions(): string[] {
    return baseSshOptions({
      port: this.port,
      knownHostsPath: this.knownHostsPath,
      keyPath: this.keyPath,
      password: Boolean(this.passwordFile),
    });
  }

  private async runRemoteCommand(
    command: string,
    options?: SshExecOptions & { stdinPath?: string }
  ): Promise<SshCommandResult> {
    if (!this.active) {
      throw new Error('Not connected to server');
    }
    if (!command.trim()) {
      throw new Error('Remote command is required');
    }
    if (command.includes('\0')) {
      throw new Error('Remote command contains a NUL byte');
    }
    const argv = [
      'ssh',
      ...this.baseOptions(),
      ...connectionOptions(this.controlPath, false),
      '--',
      this.target,
      command,
    ];
    return runSshProcess({
      argv,
      spawnImpl: this.spawnImpl,
      env: this.env,
      stdin: options?.stdin,
      stdinPath: options?.stdinPath,
      signal: options?.signal,
      onStdout: options?.onStdout,
      onStderr: options?.onStderr,
      label: 'SSH command',
    });
  }

  /** Run a shell command on the server; a non-zero exit is returned, not thrown. */
  async execCommand(command: string, options?: SshExecOptions): Promise<SshCommandResult> {
    return this.runRemoteCommand(command, options);
  }

  /**
   * Stream a remote file into `localPath` (0600) over this control connection.
   * On failure or abort the partial local file is removed.
   */
  async downloadFile(
    remotePath: string,
    localPath: string,
    options: { signal?: AbortSignal; onProgress?: (bytes: number) => void } = {}
  ): Promise<{ size: number }> {
    if (!this.active) {
      throw new Error('Not connected to server');
    }
    if (!remotePath.trim()) {
      throw new Error('Remote path is required');
    }
    await fs.mkdir(path.dirname(localPath), { recursive: true });
    const command = `cat -- ${remotePathShellWord(remotePath)}`;
    const argv = [
      'ssh',
      ...this.baseOptions(),
      ...connectionOptions(this.controlPath, false),
      '--',
      this.target,
      command,
    ];
    let child: SshChildProcess;
    try {
      child = this.spawnImpl('ssh', argv.slice(1), {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this.env,
        signal: options.signal,
      });
    } catch (error) {
      throw new Error(`SSH download failed: ${errorMessage(error)}`);
    }
    const stderr = collector(1024 * 1024);
    child.stderr?.on('data', (chunk: unknown) => stderr.onChunk(chunk));
    let spawnError: Error | null = null;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let exited = false;
    const exit = new Promise<void>((resolve) => {
      const settle = (code: number | null, signal: NodeJS.Signals | null) => {
        if (exited) return;
        exitCode = code;
        exitSignal = signal;
        exited = true;
        resolve();
      };
      child.once('error', (error) => {
        spawnError = error;
        exited = true;
        resolve();
      });
      child.once('exit', settle);
      child.once('close', settle);
    });
    if (!child.stdout) {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      await fs.rm(localPath, { force: true }).catch(() => undefined);
      throw new Error('SSH download failed: the spawned process has no stdout stream');
    }
    let bytes = 0;
    const progress = new Transform({
      transform(chunk: Buffer | string, _encoding, callback) {
        bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
        options.onProgress?.(bytes);
        callback(null, chunk);
      },
    });
    const out = createWriteStream(localPath, { mode: 0o600 });
    const running = options.signal
      ? pipeline(child.stdout, progress, out, { signal: options.signal })
      : pipeline(child.stdout, progress, out);
    const done = running.then(
      () => null,
      (error: unknown) => error
    );
    await exit;
    const streamError = await done;
    if (spawnError) {
      await fs.rm(localPath, { force: true }).catch(() => undefined);
      throw new Error(`SSH download failed: ${errorMessage(spawnError)}`);
    }
    if (streamError) {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      await fs.rm(localPath, { force: true }).catch(() => undefined);
      if (options.signal?.aborted) throw new Error('Download cancelled.');
      throw new Error(`SSH download failed: ${errorMessage(streamError)}`);
    }
    if (exitCode !== 0) {
      await fs.rm(localPath, { force: true }).catch(() => undefined);
      const detail = stderr.value();
      const status =
        exitCode !== null ? ` (exit ${exitCode})` : ` (signal ${exitSignal ?? 'unknown'})`;
      throw new Error(`SSH download failed${detail ? `: ${detail}` : status}`);
    }
    await fs.chmod(localPath, 0o600).catch(() => undefined);
    return { size: bytes };
  }

  /**
   * Write `localPath` to `remotePath` (`umask 077 && cat > …`, quoted with the
   * same remote-path helper as rsync/scp, so `~/…` expands on the server).
   */
  async putFile(localPath: string, remotePath: string): Promise<void> {
    const command = `umask 077 && cat > ${remotePathShellWord(remotePath)}`;
    const result = await this.runRemoteCommand(command, { stdinPath: localPath });
    if (result.code !== 0) {
      throw new Error(
        `Failed to upload file to ${remotePath}: ${
          result.stderr || result.stdout || `exit ${result.code ?? 'unknown'}`
        }`
      );
    }
  }

  /** Fire-and-forget cleanup: close the master, remove identity and password files. */
  dispose(): void {
    void this.disposeAsync().catch(() => {});
  }

  /** Awaitable cleanup (tests and callers that want the temp files gone). */
  disposeAsync(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = this.cleanup();
    }
    return this.disposePromise;
  }

  private async cleanup(): Promise<void> {
    this.active = false;
    await closeControlMaster({
      spawnImpl: this.spawnImpl,
      port: this.port,
      controlPath: this.controlPath,
      target: this.target,
    });
    await this.cleanupIdentity?.();
    if (this.passwordFile) {
      await fs.unlink(this.passwordFile).catch(() => {});
    }
    await fs.rm(this.controlDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Ask an existing master to exit (best-effort); it may already be gone. */
async function closeControlMaster(options: {
  spawnImpl: SshSpawn;
  port: number;
  controlPath: string;
  target: string;
}): Promise<void> {
  try {
    await runSshProcess({
      argv: [
        'ssh',
        '-p',
        String(options.port),
        '-F',
        '/dev/null',
        '-o',
        `ControlPath=${options.controlPath}`,
        '-O',
        'exit',
        options.target,
      ],
      spawnImpl: options.spawnImpl,
      timeoutMs: 5_000,
      label: 'SSH control close',
    });
  } catch {
    // The master may already be gone (ControlPersist expired, network drop).
  }
}

/**
 * Open a control session: authenticate once (key file or SSH_ASKPASS), fork a
 * `ControlMaster` and return the multiplexed handle.
 */
export async function openSshSession(
  server: SshSessionTarget,
  options: OpenSshSessionOptions = {}
): Promise<SshSession> {
  const spawnImpl = options.spawnImpl ?? defaultSpawn;
  const port = assertSshPort(server.port);
  const knownHostsPath = await ensureKnownHostsFile();
  const sshTempDir = await ensureSshTempDir();

  let controlDir: string | null = null;
  let identityPath: string | undefined;
  let identityCleanup: (() => Promise<void>) | undefined;
  let passwordFile: string | undefined;
  let askpassScript: string | undefined;
  let env: NodeJS.ProcessEnv | undefined;

  const cleanupPartial = async () => {
    await identityCleanup?.().catch(() => {});
    if (passwordFile) {
      await fs.unlink(passwordFile).catch(() => {});
    }
    if (controlDir) {
      await fs.rm(controlDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  try {
    if (server.authType === 'password') {
      if (!server.password) {
        throw new Error('Invalid authentication configuration');
      }
      askpassScript = await ensureAskpassScript(sshTempDir);
      const id = randomBytes(16).toString('hex');
      passwordFile = path.join(sshTempDir, `pw-${id}`);
      await fs.writeFile(passwordFile, server.password, { mode: 0o600 });
      await fs.chmod(passwordFile, 0o600);
      env = {
        ...process.env,
        SSH_ASKPASS: askpassScript,
        SSH_ASKPASS_REQUIRE: 'force',
        // Older OpenSSH ignores SSH_ASKPASS_REQUIRE but requires DISPLAY.
        DISPLAY: process.env.DISPLAY || ':0',
        LAZYBACKUP_ASKPASS_FILE: passwordFile,
      };
    } else if (server.authType === 'key') {
      const resolveKey = options.resolvePrivateKey ?? resolvePrivateKeyForServer;
      const writeIdentity = options.writeIdentityFile ?? writeTemporarySshIdentityFile;
      const privateKey = await resolveKey(server);
      const written = await writeIdentity(privateKey);
      identityPath = written.path;
      identityCleanup = written.cleanup;
    } else {
      throw new Error('Invalid authentication configuration');
    }

    const target = sshUserHost(server.username, server.host);

    const control = await withConnectRetry(
      async () => {
        // Fresh control socket directory per attempt; a failed attempt's dir
        // (and any lingering master) is cleaned by the `cleanup` hook below.
        const attemptControl = await createControlDirectory(sshTempDir);
        controlDir = attemptControl.dir;
        const argv = [
          'ssh',
          ...baseSshOptions({
            port,
            knownHostsPath,
            keyPath: identityPath,
            password: Boolean(passwordFile),
          }),
          ...connectionOptions(attemptControl.controlPath, true),
          target,
        ];

        const result = await runSshProcess({
          argv,
          spawnImpl,
          env,
          signal: options.signal,
          timeoutMs: 60_000,
          label: 'SSH connection',
        });

        if (result.code !== 0) {
          throw new Error(
            classifyConnectionError({
              stderr: result.stderr,
              server,
              knownHostsPath,
              askpassScript,
            })
          );
        }
        return attemptControl;
      },
      {
        maxAttempts: options.connectRetry?.maxAttempts,
        backoffMs: options.connectRetry?.backoffMs,
        sleep: options.connectRetry?.sleep,
        signal: options.signal,
        target: targetLabel(server),
        onRetry: options.onRetry,
        isRetryable: isTransientSshConnectError,
        cleanup: async () => {
          if (!controlDir) return;
          const failedDir = controlDir;
          controlDir = null;
          await closeControlMaster({
            spawnImpl,
            port,
            controlPath: path.join(failedDir, 'sock'),
            target,
          });
          await fs.rm(failedDir, { recursive: true, force: true }).catch(() => {});
        },
      }
    );

    return new SshSession({
      server,
      port,
      knownHostsPath,
      controlPath: control.controlPath,
      controlDir: control.dir,
      keyPath: identityPath,
      passwordFile,
      env,
      spawnImpl,
      cleanupIdentity: identityCleanup,
    });
  } catch (error) {
    await cleanupPartial();
    throw error;
  }
}
