import { db } from '@/lib/db';
import { backupHistory, servers } from '@/lib/db/schema';
import {
  createLocalDockerRunner,
  createSshDockerRunner,
  DOCKER_START_TIMEOUT_MS,
  isContainerHeld,
  isMissingContainerDetail,
  type DockerCommandRunner,
  type PersistedStoppedContainers,
  type StoppedContainerRef,
} from '@/lib/docker/stop-containers';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';
import { shellSingleQuote } from '@/lib/ssh/rsync';
import { connectToServer } from '@/lib/ssh';
import { isRunActive } from '@/lib/backup/run-control';
import { eq, isNotNull } from 'drizzle-orm';

export const STARTUP_START_RETRIES = 3;
export const STARTUP_START_RETRY_DELAY_MS = 2_000;
/** Containers that did not start (host unreachable) are tried again this often. */
export const STOPPED_CONTAINERS_RETRY_INTERVAL_MS = 5 * 60_000;

type ServerRunnerHandle = {
  run: DockerCommandRunner;
  dispose?: () => void | Promise<void>;
};

export type ResumeStoppedContainersDeps = {
  listRows?: () => Promise<
    Array<{ id: string; stoppedContainers: string | null; status?: string | null }>
  >;
  updateRow?: (historyId: string, value: string | null) => Promise<void>;
  localRunner?: () => ServerRunnerHandle;
  serverRunner?: (serverId: string) => Promise<ServerRunnerHandle>;
  attempts?: number;
  delayMs?: number;
  delay?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
};

export function parsePersistedStoppedContainers(
  raw: string | null | undefined
): PersistedStoppedContainers | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedStoppedContainers> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.hostKind !== 'local' && parsed.hostKind !== 'server') return null;
    if (parsed.hostKind === 'server' && !parsed.serverId) return null;
    if (!Array.isArray(parsed.containers)) return null;
    const containers: StoppedContainerRef[] = [];
    for (const item of parsed.containers) {
      if (!item || typeof item !== 'object') return null;
      const id = String((item as StoppedContainerRef).id ?? '').trim();
      const name = String((item as StoppedContainerRef).name ?? '').trim();
      if (!id || !name) return null;
      containers.push({ id, name });
    }
    if (containers.length === 0) return null;
    return {
      hostKind: parsed.hostKind,
      ...(parsed.hostKind === 'server'
        ? { serverId: String(parsed.serverId) }
        : {}),
      hostLabel: String(parsed.hostLabel ?? (parsed.hostKind === 'local' ? 'this host' : 'source server')),
      containers,
    };
  } catch {
    return null;
  }
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}

async function defaultListRows() {
  return db
    .select({
      id: backupHistory.id,
      status: backupHistory.status,
      stoppedContainers: backupHistory.stoppedContainers,
    })
    .from(backupHistory)
    .where(isNotNull(backupHistory.stoppedContainers));
}

async function defaultUpdateRow(historyId: string, value: string | null) {
  await db
    .update(backupHistory)
    .set({ stoppedContainers: value })
    .where(eq(backupHistory.id, historyId));
}

async function defaultServerRunner(serverId: string): Promise<ServerRunnerHandle> {
  const server = await db.query.servers.findFirst({
    where: eq(servers.id, serverId),
  });
  if (!server) {
    throw new Error(`Server ${serverId} not found for stopped containers`);
  }
  const ssh = await connectToServer({
    ...server,
    password: server.password || null,
    privateKey: server.privateKey || null,
    sshKeyId: server.sshKeyId || null,
    systemKeyPath: server.systemKeyPath || null,
  });
  return {
    run: createSshDockerRunner(ssh),
    dispose: () => ssh.dispose(),
  };
}

async function startRowsForOneHistory(
  historyId: string,
  state: PersistedStoppedContainers,
  deps: Required<Pick<ResumeStoppedContainersDeps, 'localRunner' | 'serverRunner' | 'attempts' | 'delayMs' | 'delay' | 'log' | 'updateRow'>>
): Promise<{ started: number; remaining: number }> {
  let remaining = [...state.containers];
  let started = 0;
  let lastError = '';
  const attempts = Math.max(1, deps.attempts + 1);

  for (let attempt = 1; attempt <= attempts && remaining.length > 0; attempt += 1) {
    let handle: ServerRunnerHandle | null = null;
    try {
      handle =
        state.hostKind === 'local'
          ? deps.localRunner()
          : await deps.serverRunner(state.serverId!);
      const stillStopped: StoppedContainerRef[] = [];
      for (const container of remaining) {
        // A newer backup keeps it stopped and starts it when it is done.
        if (isContainerHeld(container.id)) continue;
        try {
          const result = await handle.run(
            `${REMOTE_STANDARD_PATH} docker start ${shellSingleQuote(container.id)}`,
            { timeoutMs: DOCKER_START_TIMEOUT_MS }
          );
          if (result.code === 0) {
            started += 1;
          } else {
            const detail = (
              result.stderr ||
              result.stdout ||
              `docker start exited ${result.code ?? 'unknown'}`
            ).trim();
            // Recreated or removed since: nothing left to start.
            if (isMissingContainerDetail(detail)) {
              deps.log(`Container ${container.name} no longer exists on ${state.hostLabel}.`);
              continue;
            }
            stillStopped.push(container);
            lastError = detail;
          }
        } catch (error) {
          stillStopped.push(container);
          lastError = error instanceof Error ? error.message : String(error);
        }
      }
      remaining = stillStopped;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      await handle?.dispose?.();
    }
    if (remaining.length > 0 && attempt < attempts && deps.delayMs > 0) {
      await deps.delay(deps.delayMs);
    }
  }

  const value =
    remaining.length > 0
      ? JSON.stringify({ ...state, containers: remaining })
      : null;
  await deps.updateRow(historyId, value);
  if (remaining.length > 0) {
    deps.log(
      `⚠️ Could not start stopped container(s) ${remaining
        .map((container) => container.name)
        .join(', ')} on ${state.hostLabel}: ${lastError || 'docker start failed'}`
    );
  }
  return { started, remaining: remaining.length };
}

/**
 * Crash safety: at startup, start containers left stopped by a previous
 * process (history rows still carry `stopped_containers`), retrying a few times
 * when the host is unreachable. Runs in the background via startAutomation.
 */
export async function resumeStoppedContainersAtStartup(
  deps: ResumeStoppedContainersDeps = {}
): Promise<{ rows: number; started: number; remaining: number }> {
  const resolved = {
    listRows: deps.listRows ?? defaultListRows,
    updateRow: deps.updateRow ?? defaultUpdateRow,
    localRunner: deps.localRunner ?? (() => ({ run: createLocalDockerRunner() })),
    serverRunner: deps.serverRunner ?? defaultServerRunner,
    attempts: deps.attempts ?? STARTUP_START_RETRIES,
    delayMs: deps.delayMs ?? STARTUP_START_RETRY_DELAY_MS,
    delay: deps.delay ?? defaultDelay,
    log: deps.log ?? ((message: string) => console.warn(message)),
  };
  const rows = await resolved.listRows();
  let started = 0;
  let remaining = 0;
  for (const row of rows) {
    // A live run in this process (possible after a recovery resume) owns its
    // containers; never start them while it is still reading the source.
    if (row.status === 'running' && isRunActive(row.id)) continue;
    const state = parsePersistedStoppedContainers(row.stoppedContainers);
    if (!state) {
      resolved.log(
        `Could not read stopped containers of history ${row.id}; leaving the row untouched.`
      );
      continue;
    }
    try {
      const result = await startRowsForOneHistory(row.id, state, resolved);
      started += result.started;
      remaining += result.remaining;
    } catch (error) {
      remaining += state.containers.length;
      resolved.log(
        `Failed to restart stopped containers of history ${row.id}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  return { rows: rows.length, started, remaining };
}

const TIMER_KEY = '__lazybackupStoppedContainersTimer';

/** Start leftovers now and keep trying while a host is unreachable. */
export function startStoppedContainersRecovery(
  resume: () => Promise<unknown> = () => resumeStoppedContainersAtStartup()
): void {
  const holder = globalThis as unknown as Record<string, NodeJS.Timeout | undefined>;
  if (holder[TIMER_KEY]) clearInterval(holder[TIMER_KEY]);
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await resume();
    } catch (error) {
      console.error('❌ Failed to restart stopped containers:', error);
    } finally {
      busy = false;
    }
  };
  holder[TIMER_KEY] = setInterval(() => void tick(), STOPPED_CONTAINERS_RETRY_INTERVAL_MS);
  holder[TIMER_KEY]?.unref?.();
  void tick();
}
