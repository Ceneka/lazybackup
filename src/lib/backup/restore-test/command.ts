/**
 * Shell/Docker host abstraction for restore tests.
 *
 * A restore test may run on this host or on an SSH source server (where the
 * source database container's image lives). All Docker invocations are exposed
 * through a host object with an injectable executor so tests never spawn real
 * containers.
 */
import { spawn } from 'child_process';
import { db as appDb } from '@/lib/db';
import { settings, type servers } from '@/lib/db/schema';
import { connectToServer, resolvePrivateKeyForServer, writeTemporarySshIdentityFile } from '@/lib/ssh';
import type { SshSession } from '@/lib/ssh/session';
import { shellSingleQuote } from '@/lib/ssh/rsync';
import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';
import { formatLocalDockerUnavailable } from '@/lib/docker/volumes';

type ServerRow = typeof servers.$inferSelect;

export const RESTORE_TEST_CONTAINER_PREFIX = 'lazybackup-restore-test-';
export const RESTORE_TEST_LABEL = 'lazybackup.restore-test';
export const RESTORE_TEST_INSTANCE_LABEL = 'lazybackup.restore-test-instance';
export const RESTORE_TEST_INSTANCE_ID_SETTING = 'restoreTestInstanceId';

export type ExecResult = {
  stdout: string;
  stderr: string;
  code: number;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
};

export type ExecOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type ShellExec = (command: string, options?: ExecOptions) => Promise<ExecResult>;

export type RestoreTestDockerHost = {
  kind: 'local' | 'server';
  label: string;
  /** 'This host' wording for summaries. */
  display: string;
  server?: ServerRow;
  ssh?: SshSession;
  /** SSH target identity for streamed loads on a server host. */
  sshTarget?: { username: string; host: string; port: number; identityKeyPath: string };
  exec: ShellExec;
  dispose: () => Promise<void>;
};

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Aborted');
}

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

/** Run one shell command locally, collecting bounded stdout/stderr. */
export const execLocalShell: ShellExec = (command, options = {}) =>
  new Promise((resolve, reject) => {
    const signal = options.signal;
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    let settled = false;
    let timedOut = false;
    const child = spawn('/bin/sh', ['-c', command], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const append = (current: string, chunk: Buffer): string => {
      if (current.length >= MAX_CAPTURE_BYTES) return current;
      return (current + chunk.toString('utf8')).slice(0, MAX_CAPTURE_BYTES);
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const kill = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already gone.
      }
    };
    const onAbort = () => {
      kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, options.timeoutMs);
      timer.unref?.();
    }
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      resolve({ stdout, stderr: `${stderr}${error.message}`, code: 127 });
    });
    child.once('close', (code, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      resolve({
        stdout,
        stderr,
        code: timedOut ? 124 : (code ?? 1),
        signal: closeSignal,
        timedOut,
      });
    });
  });

/** Executor that talks to an already-open SSH control session. */
export function createSshShellExec(ssh: SshSession): ShellExec {
  return async (command, options = {}) => {
    if (options.signal?.aborted) throw abortReason(options.signal);
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onParentAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('Command timed out'));
      }, options.timeoutMs);
      timer.unref?.();
    }
    try {
      const fullCommand = command.startsWith('PATH=')
        ? command
        : `${REMOTE_STANDARD_PATH}; ${command}`;
      const result = await ssh.execCommand(fullCommand, {
        signal: controller.signal,
      });
      if (options.signal?.aborted) throw abortReason(options.signal);
      return {
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        code: timedOut ? 124 : (result.code ?? 1),
        signal: result.signal ?? null,
        timedOut,
      };
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onParentAbort);
    }
  };
}

function isValidDockerContainerName(name: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name);
}

/** Build a validated container name for a restore-test run id. */
export function restoreTestContainerName(runId: string): string {
  const safe = runId.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 80);
  return `${RESTORE_TEST_CONTAINER_PREFIX}${safe || 'run'}`;
}

/** Docker CLI invocation as a shell command on `host`. */
export function dockerCommand(args: readonly string[]): string {
  return `docker ${args.map((arg) => shellSingleQuote(arg)).join(' ')}`;
}

/**
 * Stable per-instance id stored in settings. Containers are labeled with it so
 * a host shared by several LazyBackup instances only ever removes its own.
 */
export async function getRestoreTestInstanceId(
  database: Pick<typeof appDb, 'query' | 'insert'> = appDb
): Promise<string> {
  const existing = await database.query.settings.findFirst({
    where: eq(settings.key, RESTORE_TEST_INSTANCE_ID_SETTING),
    columns: { value: true },
  });
  if (existing?.value?.trim()) return existing.value.trim();
  const id = nanoid(16);
  try {
    await database.insert(settings).values({
      id: nanoid(),
      key: RESTORE_TEST_INSTANCE_ID_SETTING,
      value: id,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  } catch {
    // Another process inserted first; use the stored value.
    const again = await database.query.settings.findFirst({
      where: eq(settings.key, RESTORE_TEST_INSTANCE_ID_SETTING),
      columns: { value: true },
    });
    if (again?.value?.trim()) return again.value.trim();
  }
  return id;
}

/** Read the stored instance id without creating one (null when no test ran yet). */
export async function readRestoreTestInstanceId(
  database: Pick<typeof appDb, 'query'> = appDb
): Promise<string | null> {
  const row = await database.query.settings.findFirst({
    where: eq(settings.key, RESTORE_TEST_INSTANCE_ID_SETTING),
    columns: { value: true },
  });
  return row?.value?.trim() || null;
}

type GlobalWithActiveRestoreTestContainers = typeof globalThis & {
  __lazybackupActiveRestoreTestContainers?: Set<string>;
};

function activeRestoreTestContainers(): Set<string> {
  const g = globalThis as GlobalWithActiveRestoreTestContainers;
  g.__lazybackupActiveRestoreTestContainers ??= new Set<string>();
  return g.__lazybackupActiveRestoreTestContainers;
}

/** Mark a container currently owned by a live job so stale-cleanup skips it. */
export function markRestoreTestContainerActive(name: string): void {
  activeRestoreTestContainers().add(name);
}

export function unmarkRestoreTestContainerActive(name: string): void {
  activeRestoreTestContainers().delete(name);
}

/**
 * Remove containers on `host` carrying the exact labels of this instance.
 * Never removes a container without both labels, the name prefix, and never
 * one that a live restore-test job in this process is still using.
 */
export async function cleanupRestoreTestContainers(
  host: RestoreTestDockerHost,
  instanceId: string,
  options: { log?: (line: string) => void; signal?: AbortSignal } = {}
): Promise<number> {
  if (!instanceId.trim()) return 0;
  let removed = 0;
  try {
    const listed = await host.exec(
      `${REMOTE_STANDARD_PATH} docker ps -aq --filter ${shellSingleQuote(
        `label=${RESTORE_TEST_INSTANCE_LABEL}=${instanceId}`
      )} --filter ${shellSingleQuote(`label=${RESTORE_TEST_LABEL}`)}`,
      { signal: options.signal, timeoutMs: 20_000 }
    );
    if (listed.code !== 0) return 0;
    const ids = listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[a-f0-9]{12,64}$/i.test(line));
    for (const id of ids) {
      options.signal?.throwIfAborted();
      const inspected = await host.exec(
        `${REMOTE_STANDARD_PATH} docker inspect --format ${shellSingleQuote(
          `{{index .Config.Labels "${RESTORE_TEST_INSTANCE_LABEL}"}}|{{index .Config.Labels "${RESTORE_TEST_LABEL}"}}|{{.Name}}`
        )} ${shellSingleQuote(id)}`,
        { signal: options.signal, timeoutMs: 20_000 }
      );
      if (inspected.code !== 0) continue;
      const [labelInstance, labelRun, rawName] = inspected.stdout.trim().split('|');
      const name = (rawName ?? '').replace(/^\//, '');
      if (
        labelInstance !== instanceId ||
        !labelRun ||
        !isValidDockerContainerName(name) ||
        !name.startsWith(RESTORE_TEST_CONTAINER_PREFIX) ||
        activeRestoreTestContainers().has(name)
      ) {
        continue;
      }
      // Re-check right before removing: a test that just started owns its
      // container through the active registry.
      if (activeRestoreTestContainers().has(name)) continue;
      const removedResult = await host.exec(
        `${REMOTE_STANDARD_PATH} docker rm -fv ${shellSingleQuote(name)}`,
        { timeoutMs: 30_000 }
      );
      if (removedResult.code === 0) {
        removed += 1;
        options.log?.(`Removed stale restore-test container ${name}`);
      }
    }
  } catch {
    // Best-effort cleanup: a restart must never fail because Docker is down.
  }
  return removed;
}

/** Local Docker host, or null when Docker is not available here. */
export async function openLocalDockerHost(
  options: {
    log?: (line: string) => void;
    signal?: AbortSignal;
    exec?: ShellExec;
    onUnavailable?: (message: string) => void;
  } = {}
): Promise<RestoreTestDockerHost | null> {
  const exec = options.exec ?? execLocalShell;
  const info = await exec(`${REMOTE_STANDARD_PATH} docker info`, {
    signal: options.signal,
    timeoutMs: 20_000,
  });
  if (info.code !== 0) {
    const message = formatLocalDockerUnavailable(
      info.stderr || info.stdout || 'docker info failed'
    );
    options.log?.(message);
    options.onUnavailable?.(message);
    return null;
  }
  return {
    kind: 'local',
    label: 'this host',
    display: 'this host',
    exec,
    dispose: async () => {},
  };
}

/**
 * Open an SSH connection to a source server when it can run Docker commands.
 * Only key-auth servers are used (streamed restores need key auth); when the
 * server is unreachable or has no Docker returns null so the caller can fall
 * back to the local socket.
 */
export async function openServerDockerHost(
  server: ServerRow,
  options: { log?: (line: string) => void; signal?: AbortSignal; requireKey?: boolean } = {}
): Promise<RestoreTestDockerHost | null> {
  if (options.requireKey !== false && server.authType !== 'key') {
    options.log?.(
      `Source server ${server.name} uses password-only SSH; using Docker on this host instead.`
    );
    return null;
  }
  let ssh: SshSession | null = null;
  let cleanupIdentity: (() => Promise<void>) | undefined;
  let identityPath: string | undefined;
  const dispose = async () => {
    await cleanupIdentity?.().catch(() => {});
    cleanupIdentity = undefined;
    ssh?.dispose();
    ssh = null;
  };
  try {
    const normalized = {
      ...server,
      password: server.password || null,
      privateKey: server.privateKey || null,
      sshKeyId: server.sshKeyId || null,
      systemKeyPath: server.systemKeyPath || null,
    };
    ssh = await connectToServer(normalized, options.signal ? { signal: options.signal } : undefined);
    const exec = createSshShellExec(ssh);
    const info = await exec(`${REMOTE_STANDARD_PATH} docker info`, {
      signal: options.signal,
      timeoutMs: 20_000,
    });
    if (info.code !== 0) {
      options.log?.(
        `Docker is not available on ${server.name}; using Docker on this host instead.`
      );
      await dispose();
      return null;
    }
    if (options.requireKey !== false) {
      const privateKey = await resolvePrivateKeyForServer(normalized);
      const identity = await writeTemporarySshIdentityFile(privateKey);
      cleanupIdentity = identity.cleanup;
      identityPath = identity.path;
    }
    const target: RestoreTestDockerHost['sshTarget'] = identityPath
      ? {
          username: server.username,
          host: server.host,
          port: server.port,
          identityKeyPath: identityPath,
        }
      : undefined;
    const host: RestoreTestDockerHost = {
      kind: 'server',
      label: `${server.name} (${server.host})`,
      display: `the source server ${server.name}`,
      server,
      ssh: ssh!,
      sshTarget: target,
      exec,
      dispose,
    };
    return host;
  } catch (error) {
    options.log?.(
      `Could not use the source server for Docker: ${
        error instanceof Error ? error.message : String(error)
      }; trying Docker on this host.`
    );
    await dispose();
    return null;
  }
}

/** Pick where Docker runs: the source server if it has Docker, else this host. */
export async function selectRestoreTestDockerHost(options: {
  sourceServer?: ServerRow | null;
  signal?: AbortSignal;
  log?: (line: string) => void;
}): Promise<{ host: RestoreTestDockerHost | null; reason: string | null }> {
  if (options.sourceServer) {
    const remote = await openServerDockerHost(options.sourceServer, {
      signal: options.signal,
      log: options.log,
    });
    if (remote) return { host: remote, reason: null };
  }
  let localUnavailable: string | null = null;
  const local = await openLocalDockerHost({
    signal: options.signal,
    log: options.log,
    onUnavailable: (message) => {
      localUnavailable = message;
    },
  });
  if (local) return { host: local, reason: null };
  return {
    host: null,
    reason: [
      'No Docker engine is available on the source server or on this host, so the restore test cannot run here.',
      localUnavailable,
    ]
      .filter(Boolean)
      .join(' '),
  };
}

/** Startup/janitor cleanup of local containers owned by this instance. */
export async function cleanupLocalRestoreTestContainers(): Promise<number> {
  const instanceId = await readRestoreTestInstanceId().catch(() => null);
  if (!instanceId) return 0;
  const host = await openLocalDockerHost();
  if (!host) return 0;
  try {
    return await cleanupRestoreTestContainers(host, instanceId);
  } finally {
    await host.dispose();
  }
}

/**
 * Fire-and-forget startup cleanup: `docker info` can hang for its 20 s timeout
 * when the daemon is unresponsive, and a restart must not wait for it.
 */
export function startRestoreTestContainerCleanup(
  options: {
    cleanup?: () => Promise<number>;
    log?: (line: string) => void;
    warn?: (message: string, error?: unknown) => void;
  } = {}
): void {
  const cleanup = options.cleanup ?? cleanupLocalRestoreTestContainers;
  const log = options.log ?? ((line: string) => console.log(line));
  const warn =
    options.warn ?? ((message: string, error?: unknown) => console.warn(message, error));
  void cleanup()
    .then((removed) => {
      if (removed > 0) {
        log(`🧹 Removed ${removed} stale restore-test container(s)`);
      }
    })
    .catch((error) => {
      warn('Failed to clean stale restore-test containers:', error);
    });
}
