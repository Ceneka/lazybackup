import { isOwnContainer, type OwnContainerIdentity } from '@/lib/backup/container-env';
import {
  detectDatabaseImage,
  type DatabaseImageKind,
} from '@/lib/docker/database-image';
import {
  DOCKER_VOLUME_NAME_RE,
  execLocalSh,
} from '@/lib/docker/volumes';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';
import { shellSingleQuote } from '@/lib/ssh/rsync';
import type { SshSession } from '@/lib/ssh/session';

export type DockerCommandResult = {
  stdout: string;
  stderr: string;
  code: number | null;
};

export type DockerCommandRunner = (
  command: string,
  options?: { timeoutMs?: number }
) => Promise<DockerCommandResult>;

export const DOCKER_INSPECT_TIMEOUT_MS = 30_000;
/** Added to the container's own stop grace period. */
export const DOCKER_STOP_TIMEOUT_MS = 60_000;
export const DOCKER_DEFAULT_STOP_GRACE_S = 10;
export const DOCKER_START_TIMEOUT_MS = 30_000;
/** Initial start attempt + 3 retries. */
export const DOCKER_START_RETRIES = 3;
/** Wait before each retry; long enough to outlive a short network drop. */
export const DOCKER_START_RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

export function createLocalDockerRunner(): DockerCommandRunner {
  return (command, options) =>
    execLocalSh(command, { timeoutMs: options?.timeoutMs ?? DOCKER_INSPECT_TIMEOUT_MS });
}

export function createSshDockerRunner(ssh: SshSession): DockerCommandRunner {
  return async (command, options) => {
    const timeoutMs = options?.timeoutMs ?? DOCKER_INSPECT_TIMEOUT_MS;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutResult = new Promise<DockerCommandResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new Error(`Docker command timed out after ${timeoutMs} ms`));
        resolve({
          stdout: '',
          stderr: `Docker command timed out after ${timeoutMs} ms`,
          code: 1,
        });
      }, Math.max(1, timeoutMs));
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    try {
      const execution = ssh
        .execCommand(command, { signal: controller.signal })
        .then((result): DockerCommandResult => ({
          stdout: result.stdout || '',
          stderr: result.stderr || '',
          code: result.code ?? null,
        }))
        .catch((error): DockerCommandResult => ({
          stdout: '',
          stderr: controller.signal.aborted
            ? `Docker command timed out after ${timeoutMs} ms`
            : error instanceof Error
              ? error.message
              : String(error),
          code: 1,
        }));
      return await Promise.race([execution, timeoutResult]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

export type DockerContainerInfo = {
  id: string;
  name: string;
  image: string;
  running: boolean;
  paused: boolean;
  startedAt: string;
  startedAtMs: number;
  autoRemove: boolean;
  hostname: string;
  volumes: string[];
  /** The container's own stop grace period in seconds (Docker default 10). */
  stopGraceSeconds?: number;
};

type RawInspect = {
  Id?: string;
  Name?: string;
  State?: { Running?: boolean; Paused?: boolean; StartedAt?: string };
  HostConfig?: { AutoRemove?: boolean };
  Config?: { Image?: string; Hostname?: string; StopTimeout?: number };
  Mounts?: Array<{ Type?: string; Name?: string }>;
};

/** Parse `docker inspect` JSON (array or single object) into our view. */
export function parseDockerInspect(stdout: string): DockerContainerInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Could not read Docker inspect output');
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const out: DockerContainerInfo[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as RawInspect;
    const id = String(item.Id ?? '').trim();
    if (!id) continue;
    const name = String(item.Name ?? '').replace(/^\/+/, '').trim() || id.slice(0, 12);
    const startedAt = item.State?.StartedAt ?? '';
    const volumes = [
      ...new Set(
        (item.Mounts ?? [])
          .filter((mount) => mount && (mount.Type === 'volume' || !mount.Type) && mount.Name)
          .map((mount) => String(mount.Name))
      ),
    ];
    out.push({
      id,
      name,
      image: String(item.Config?.Image ?? ''),
      running: Boolean(item.State?.Running),
      paused: Boolean(item.State?.Paused),
      startedAt,
      startedAtMs: Number.isFinite(Date.parse(startedAt)) ? Date.parse(startedAt) : 0,
      autoRemove: Boolean(item.HostConfig?.AutoRemove),
      hostname: String(item.Config?.Hostname ?? ''),
      volumes,
      stopGraceSeconds: item.Config?.StopTimeout ?? DOCKER_DEFAULT_STOP_GRACE_S,
    });
  }
  return out;
}

function failureDetail(result: DockerCommandResult, fallback: string): string {
  return (result.stderr || result.stdout || fallback).trim() || fallback;
}

async function runCommandSafely(
  run: DockerCommandRunner,
  command: string,
  timeoutMs: number
): Promise<DockerCommandResult> {
  try {
    return await run(command, { timeoutMs });
  } catch (error) {
    return {
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      code: 1,
    };
  }
}

export function isMissingContainerDetail(detail: string): boolean {
  return /no such (object|container)|no such container|not found/i.test(detail);
}

export async function inspectContainerByName(
  run: DockerCommandRunner,
  name: string,
  hostLabel: string
): Promise<DockerContainerInfo> {
  const result = await run(
    `${REMOTE_STANDARD_PATH} docker inspect ${shellSingleQuote(name)}`,
    { timeoutMs: DOCKER_INSPECT_TIMEOUT_MS }
  );
  if (result.code !== 0) {
    const detail = failureDetail(result, 'docker inspect failed');
    if (isMissingContainerDetail(detail)) {
      throw new Error(`Docker container "${name}" was not found on ${hostLabel}.`);
    }
    throw new Error(
      `Failed to inspect Docker container "${name}" on ${hostLabel}: ${detail}`
    );
  }
  let parsed: DockerContainerInfo[];
  try {
    parsed = parseDockerInspect(result.stdout);
  } catch (error) {
    throw new Error(
      `Failed to read Docker inspect output for container "${name}": ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  if (parsed.length === 0) {
    throw new Error(`Docker container "${name}" was not found on ${hostLabel}.`);
  }
  return parsed[0];
}

async function inspectRunningIds(
  run: DockerCommandRunner,
  ids: string[],
  hostLabel: string
): Promise<DockerContainerInfo[]> {
  if (ids.length === 0) return [];
  const result = await run(
    `${REMOTE_STANDARD_PATH} docker inspect ${ids.map(shellSingleQuote).join(' ')}`,
    { timeoutMs: DOCKER_INSPECT_TIMEOUT_MS }
  );
  if (result.code === 0) return parseDockerInspect(result.stdout);

  // One container may have vanished between `ps` and `inspect`; inspect each
  // so the rest of the list still works.
  const infos: DockerContainerInfo[] = [];
  for (const id of ids) {
    const one = await run(
      `${REMOTE_STANDARD_PATH} docker inspect ${shellSingleQuote(id)}`,
      { timeoutMs: DOCKER_INSPECT_TIMEOUT_MS }
    );
    if (one.code !== 0) {
      const detail = failureDetail(one, 'docker inspect failed');
      if (isMissingContainerDetail(detail)) continue;
      throw new Error(`Failed to inspect Docker containers on ${hostLabel}: ${detail}`);
    }
    infos.push(...parseDockerInspect(one.stdout));
  }
  return infos;
}

/** Running containers that are not paused (newest started first). */
export async function listRunningContainers(
  run: DockerCommandRunner,
  hostLabel = 'this host'
): Promise<DockerContainerInfo[]> {
  const ps = await run(
    `${REMOTE_STANDARD_PATH} docker ps --filter status=running --format '{{.ID}}'`,
    { timeoutMs: DOCKER_INSPECT_TIMEOUT_MS }
  );
  if (ps.code !== 0) {
    throw new Error(
      `Failed to list Docker containers on ${hostLabel}: ${failureDetail(ps, 'docker ps failed')}`
    );
  }
  const ids = [...new Set(ps.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
  const infos = await inspectRunningIds(run, ids, hostLabel);
  return infos
    .filter((info) => info.running && !info.paused)
    .sort(compareStopOrder);
}

export type VolumeContainerInfo = {
  name: string;
  image: string;
  databaseEngine: DatabaseImageKind | null;
};

export async function listRunningContainersUsingVolume(
  run: DockerCommandRunner,
  volumeName: string,
  hostLabel = 'this host'
): Promise<VolumeContainerInfo[]> {
  if (!DOCKER_VOLUME_NAME_RE.test(volumeName)) {
    throw new Error(`Invalid Docker volume name: ${volumeName}`);
  }
  const running = await listRunningContainers(run, hostLabel);
  return running
    .filter((info) => info.volumes.includes(volumeName))
    .map((info) => ({
      name: info.name,
      image: info.image,
      databaseEngine: detectDatabaseImage(info.image),
    }));
}

export type DockerHostRef =
  | { kind: 'local' }
  | { kind: 'server'; serverId: string; host?: string; port?: number };

export type DockerHostContext = {
  hostKey: string;
  hostLabel: string;
  hostRef: DockerHostRef;
  run: DockerCommandRunner;
  /** Open a new connection when `run` stopped working (a dropped SSH session). */
  reconnect?: () => Promise<{ run: DockerCommandRunner; dispose: () => void }>;
  isLocal: boolean;
  ownIdentity?: OwnContainerIdentity | null;
};

export type StopContainerConfig = {
  sourceType?: string | null;
  sourcePath?: string | null;
  stopContainers?: string[] | null;
  stopVolumeContainers?: boolean | null;
};

export type StoppedContainerRef = { id: string; name: string };

export type PersistedStoppedContainers = {
  hostKind: 'local' | 'server';
  serverId?: string;
  hostLabel: string;
  containers: StoppedContainerRef[];
};

export type ResolvedStopContainer = DockerContainerInfo & {
  alreadyHeld: boolean;
  startedAtMs: number;
};

export type ContainerHoldEntry = {
  key: string;
  hostKey: string;
  containerId: string;
  containerName: string;
  image: string;
  hostname: string;
  autoRemove: boolean;
  startedAtMs: number;
  volumes: string[];
  count: number;
  stopped: boolean;
  hostRef: DockerHostRef;
  hostLabel: string;
};

type HoldRegistry = Map<string, ContainerHoldEntry>;

const HOLD_REGISTRY_KEY = '__lazybackupStopContainerHolds';

function globalHoldRegistry(): HoldRegistry {
  const holder = globalThis as unknown as Record<string, HoldRegistry | undefined>;
  if (!holder[HOLD_REGISTRY_KEY]) holder[HOLD_REGISTRY_KEY] = new Map();
  return holder[HOLD_REGISTRY_KEY]!;
}

function holdKey(hostKey: string, containerId: string): string {
  return `${hostKey}\u0000${containerId}`;
}

const HOST_LOCKS_KEY = '__lazybackupStopContainerLocks';

/**
 * One stop or start pass at a time per Docker host. Without it a backup could
 * read a source while another one is still stopping, or already starting, the
 * same container.
 */
export async function withContainerHostLock<T>(
  hostKey: string,
  task: () => Promise<T>
): Promise<T> {
  const holder = globalThis as unknown as Record<string, Map<string, Promise<unknown>> | undefined>;
  const locks = (holder[HOST_LOCKS_KEY] ??= new Map());
  const previous = locks.get(hostKey) ?? Promise.resolve();
  const current = previous.then(task, task);
  const tail = current.catch(() => {});
  locks.set(hostKey, tail);
  try {
    return await current;
  } finally {
    if (locks.get(hostKey) === tail) locks.delete(hostKey);
  }
}

/** A backup of this process keeps the container stopped right now. */
export function isContainerHeld(containerId: string): boolean {
  return [...globalHoldRegistry().values()].some(
    (entry) => entry.containerId === containerId
  );
}

export function resetContainerHoldRegistryForTests(): void {
  globalHoldRegistry().clear();
}

/** Running containers to stop, resolving configured names and the volume's users. */
export async function resolveStopContainers(options: {
  host: DockerHostContext;
  config: StopContainerConfig;
  registry?: HoldRegistry;
}): Promise<ResolvedStopContainer[]> {
  const registry = options.registry ?? globalHoldRegistry();
  const configuredNames = [
    ...new Set(
      (options.config.stopContainers ?? []).map((name) => name.trim()).filter(Boolean)
    ),
  ];
  for (const name of configuredNames) {
    if (!DOCKER_VOLUME_NAME_RE.test(name)) {
      throw new Error(`Invalid Docker container name "${name}".`);
    }
  }
  const stopVolume =
    Boolean(options.config.stopVolumeContainers) &&
    options.config.sourceType === 'docker_volume';
  const volumeName = (options.config.sourcePath ?? '').trim();

  const held = [...registry.values()].filter(
    (entry) => entry.hostKey === options.host.hostKey
  );
  const heldById = new Map(held.map((entry) => [entry.containerId, entry]));
  const heldByName = new Map(
    held.map((entry) => [entry.containerName.toLowerCase(), entry])
  );

  const candidates = new Map<string, ResolvedStopContainer>();
  const addCandidate = (info: DockerContainerInfo, heldEntry?: ContainerHoldEntry) => {
    if (candidates.has(info.id)) return;
    const heldInfo = heldEntry ?? heldById.get(info.id);
    candidates.set(info.id, {
      ...info,
      alreadyHeld: Boolean(heldInfo),
      startedAtMs: heldInfo?.startedAtMs ?? info.startedAtMs,
    });
  };

  for (const name of configuredNames) {
    const info = await inspectContainerByName(
      options.host.run,
      name,
      options.host.hostLabel
    );
    const heldEntry = heldById.get(info.id) ?? heldByName.get(name.toLowerCase());
    if ((info.running && !info.paused) || heldEntry) {
      addCandidate(info, heldEntry);
    }
  }

  if (stopVolume) {
    const running = await listRunningContainers(
      options.host.run,
      options.host.hostLabel
    );
    for (const info of running) {
      if (info.volumes.includes(volumeName)) addCandidate(info);
    }
    for (const entry of held) {
      if (!entry.volumes.includes(volumeName)) continue;
      addCandidate({
        id: entry.containerId,
        name: entry.containerName,
        image: entry.image,
        running: false,
        paused: false,
        startedAt: new Date(entry.startedAtMs).toISOString(),
        startedAtMs: entry.startedAtMs,
        autoRemove: entry.autoRemove,
        hostname: entry.hostname,
        volumes: entry.volumes,
      }, entry);
    }
  }

  const resolved = [...candidates.values()].sort(compareStopOrder);
  for (const container of resolved) {
    if (container.autoRemove) {
      throw new Error(
        `Refusing to stop container "${container.name}": it has AutoRemove set and would be deleted if stopped.`
      );
    }
    if (
      options.host.isLocal &&
      isOwnContainer(container, options.host.ownIdentity)
    ) {
      throw new Error(
        `Refusing to stop container "${container.name}": it is the LazyBackup container itself.`
      );
    }
  }
  return resolved;
}

export function compareStopOrder(
  a: { startedAtMs: number; name: string },
  b: { startedAtMs: number; name: string }
): number {
  if (b.startedAtMs !== a.startedAtMs) return b.startedAtMs - a.startedAtMs;
  return a.name.localeCompare(b.name);
}

export type ContainerStartFailure = {
  hostLabel: string;
  containers: string[];
  error: string;
};

export class ContainerStopError extends Error {
  readonly cleanupFailure: ContainerStartFailure | null;
  constructor(message: string, cleanupFailure: ContainerStartFailure | null) {
    super(message);
    this.name = 'ContainerStopError';
    this.cleanupFailure = cleanupFailure;
  }
}

export type ContainerStopSession = {
  readonly host: DockerHostContext;
  readonly containers: ResolvedStopContainer[];
  release(): Promise<ContainerStartFailure | null>;
};

export type StopContainersDeps = {
  registry?: HoldRegistry;
  startRetries?: number;
  startRetryDelayMs?: number;
  retryDelay?: (ms: number) => Promise<void>;
  stopTimeoutMs?: number;
  startTimeoutMs?: number;
  persist?: (containers: StoppedContainerRef[]) => Promise<void>;
  clear?: () => Promise<void>;
  onLog?: (line: string) => void;
};

function defaultRetryDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}

/** Starts containers, reconnecting to the host when a start fails. */
function createContainerStarter(options: {
  host: DockerHostContext;
  timeoutMs: number;
  retries: number;
  delay: (ms: number) => Promise<void>;
  retryDelayMs?: number;
}) {
  let run = options.host.run;
  let disposeRun: (() => void) | null = null;
  const reconnect = async () => {
    if (!options.host.reconnect) return;
    try {
      const next = await options.host.reconnect();
      disposeRun?.();
      run = next.run;
      disposeRun = next.dispose;
    } catch {
      // The next attempt reports the failure through the old connection.
    }
  };
  return {
    dispose: () => disposeRun?.(),
    start: async (containerId: string): Promise<{ ok: boolean; error?: string }> => {
      let lastError = '';
      const attempts = Math.max(1, options.retries + 1);
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const result = await runCommandSafely(
          run,
          `${REMOTE_STANDARD_PATH} docker start ${shellSingleQuote(containerId)}`,
          options.timeoutMs
        );
        if (result.code === 0) return { ok: true };
        lastError = failureDetail(result, `docker start exited ${result.code ?? 'unknown'}`);
        if (attempt === attempts || isMissingContainerDetail(lastError)) break;
        const wait =
          options.retryDelayMs ??
          DOCKER_START_RETRY_DELAYS_MS[
            Math.min(attempt, DOCKER_START_RETRY_DELAYS_MS.length) - 1
          ];
        if (wait > 0) await options.delay(wait);
        await reconnect();
      }
      return { ok: false, error: lastError };
    },
  };
}

/**
 * Take in-process holds and stop the containers that are not held yet, newest
 * started first. `deps.persist` runs before the first stop command; `deps.clear`
 * runs once the containers this run held were released.
 */
export async function acquireContainerStops(options: {
  host: DockerHostContext;
  containers: ResolvedStopContainer[];
  deps?: StopContainersDeps;
}): Promise<ContainerStopSession> {
  const deps = options.deps ?? {};
  const registry = deps.registry ?? globalHoldRegistry();
  const log = deps.onLog ?? (() => {});
  const delay = deps.retryDelay ?? defaultRetryDelay;
  const retries = deps.startRetries ?? DOCKER_START_RETRIES;
  const startTimeoutMs = deps.startTimeoutMs ?? DOCKER_START_TIMEOUT_MS;
  const newStarter = () =>
    createContainerStarter({
      host: options.host,
      timeoutMs: startTimeoutMs,
      retries,
      delay,
      retryDelayMs: deps.startRetryDelayMs,
    });
  const containers = [...options.containers];
  const refs = containers.map((container) => ({
    id: container.id,
    name: container.name,
  }));

  const acquired: Array<{
    container: ResolvedStopContainer;
    entry: ContainerHoldEntry;
    joined: boolean;
  }> = [];
  const releaseEntryWithoutStart = (entry: ContainerHoldEntry) => {
    entry.count = Math.max(0, entry.count - 1);
    if (entry.count === 0) registry.delete(entry.key);
  };

  if (containers.length === 0) {
    return {
      host: options.host,
      containers: [],
      release: async () => null,
    };
  }

  for (const container of containers) {
    const key = holdKey(options.host.hostKey, container.id);
    const existing = registry.get(key);
    if (existing) {
      existing.count += 1;
      acquired.push({ container, entry: existing, joined: true });
      log(
        `Container ${container.name} is held by another backup; it will be started after the last backup finishes.`
      );
      continue;
    }
    const entry: ContainerHoldEntry = {
      key,
      hostKey: options.host.hostKey,
      containerId: container.id,
      containerName: container.name,
      image: container.image,
      hostname: container.hostname,
      autoRemove: container.autoRemove,
      startedAtMs: container.startedAtMs,
      volumes: [...container.volumes],
      count: 1,
      stopped: false,
      hostRef: options.host.hostRef,
      hostLabel: options.host.hostLabel,
    };
    registry.set(key, entry);
    acquired.push({ container, entry, joined: false });
  }

  try {
    await deps.persist?.(refs);
  } catch (error) {
    for (const item of acquired) releaseEntryWithoutStart(item.entry);
    throw error;
  }

  let stopFailure: { container: ResolvedStopContainer; detail: string } | null = null;
  for (const item of acquired) {
    if (item.joined) continue;
    const { container } = item;
    log(`Stopping container ${container.name}…`);
    const result = await runCommandSafely(
      options.host.run,
      `${REMOTE_STANDARD_PATH} docker stop ${shellSingleQuote(container.id)}`,
      deps.stopTimeoutMs ??
        DOCKER_STOP_TIMEOUT_MS +
          Math.max(0, container.stopGraceSeconds ?? DOCKER_DEFAULT_STOP_GRACE_S) * 1000
    );
    if (result.code !== 0) {
      // Docker may still finish a stop that timed out here: always start it again.
      item.entry.stopped = true;
      stopFailure = {
        container,
        detail: failureDetail(result, `docker stop exited ${result.code ?? 'unknown'}`),
      };
      break;
    }
    item.entry.stopped = true;
    log(`Stopped container ${container.name}.`);
  }

  if (stopFailure) {
    // Restart whatever this run stopped (oldest started first), releasing the
    // holds of every container acquired above; never leave a hold behind.
    const starter = newStarter();
    const failedToStart: string[] = [];
    let firstStartError = '';
    for (const item of [...acquired].reverse()) {
      item.entry.count = Math.max(0, item.entry.count - 1);
      if (item.entry.count > 0) continue;
      const { entry } = item;
      registry.delete(entry.key);
      if (!entry.stopped) continue;
      log(`Starting container ${entry.containerName}…`);
      const started = await starter.start(entry.containerId);
      if (started.ok) {
        log(`Started container ${entry.containerName}.`);
      } else {
        failedToStart.push(entry.containerName);
        if (!firstStartError) firstStartError = started.error ?? 'docker start failed';
        log(`WARNING: Could not start container ${entry.containerName}: ${started.error ?? 'docker start failed'}`);
      }
    }
    starter.dispose();
    const cleanupFailure: ContainerStartFailure | null =
      failedToStart.length > 0
        ? {
            hostLabel: options.host.hostLabel,
            containers: failedToStart,
            error: firstStartError,
          }
        : null;
    try {
      if (failedToStart.length > 0) {
        await deps.persist?.(
          refs.filter((ref) => failedToStart.includes(ref.name))
        );
      } else {
        await deps.clear?.();
      }
    } catch {
      // Persistence cleanup failure must not hide the stop error.
    }
    throw new ContainerStopError(
      `Failed to stop container "${stopFailure.container.name}": ${stopFailure.detail}`,
      cleanupFailure
    );
  }

  let released = false;
  return {
    host: options.host,
    containers,
    release: async () => {
      if (released) return null;
      released = true;

      const failed: string[] = [];
      let firstError = '';
      const toStart: ContainerHoldEntry[] = [];
      for (const item of [...acquired].reverse()) {
        const { entry } = item;
        entry.count = Math.max(0, entry.count - 1);
        if (entry.count > 0) continue;
        registry.delete(entry.key);
        if (entry.stopped) toStart.push(entry);
      }

      const starter = newStarter();
      for (const entry of toStart) {
        log(`Starting container ${entry.containerName}…`);
        const started = await starter.start(entry.containerId);
        if (started.ok) {
          log(`Started container ${entry.containerName}.`);
        } else {
          failed.push(entry.containerName);
          if (!firstError) firstError = started.error ?? 'docker start failed';
          log(
            `WARNING: Could not start container ${entry.containerName}: ${
              started.error ?? 'docker start failed'
            }`
          );
        }
      }

      starter.dispose();

      if (failed.length > 0) {
        try {
          await deps.persist?.(refs.filter((ref) => failed.includes(ref.name)));
        } catch {
          // Keep the earlier start failure; startup retries the persisted list.
        }
        return {
          hostLabel: options.host.hostLabel,
          containers: failed,
          error: firstError,
        };
      }
      try {
        await deps.clear?.();
      } catch {
        // Containers are running; a stale column only means one extra start.
      }
      return null;
    },
  };
}
