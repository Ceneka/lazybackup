import {
  detectOwnContainerIdentity,
  type OwnContainerIdentity,
} from '@/lib/backup/container-env';
import type { SshSession } from '@/lib/ssh/session';
import { connectToServer } from '@/lib/ssh';
import {
  acquireContainerStops,
  createLocalDockerRunner,
  createSshDockerRunner,
  resolveStopContainers,
  withContainerHostLock,
  type ContainerStartFailure,
  type ContainerStopSession,
  type DockerCommandRunner,
  type DockerHostContext,
  type PersistedStoppedContainers,
  type StopContainersDeps,
  type StoppedContainerRef,
} from '@/lib/docker/stop-containers';
import type { BackupConfigWithEndpoints } from './index';

/** Injectable seams for tests (never contacts real Docker/SSH when replaced). */
export const stopContainersRunDeps: {
  detectOwnIdentity?: () => Promise<OwnContainerIdentity | null>;
  createLocalRunner?: () => DockerCommandRunner;
  createServerRunner?: (ssh: SshSession) => DockerCommandRunner;
  connectServer?: typeof connectToServer;
  acquireDeps?: Omit<StopContainersDeps, 'persist' | 'clear' | 'onLog'>;
  resolve?: typeof resolveStopContainers;
} = {};

function configStopContainerNames(config: BackupConfigWithEndpoints): string[] {
  return [
    ...new Set(
      (Array.isArray(config.stopContainers) ? config.stopContainers : [])
        .map((name) => name.trim())
        .filter(Boolean)
    ),
  ];
}

export type BeginContainerStopsOptions = {
  config: BackupConfigWithEndpoints;
  historyId: string;
  sourceSsh: SshSession | null;
  connectSourceSsh: () => Promise<SshSession>;
  persist: (state: PersistedStoppedContainers | null) => Promise<void>;
  onLog: (line: string) => void;
};

/**
 * Stop the containers configured for this run (and the volume's running users)
 * before the source is read. Returns null when this run stops nothing.
 */
export async function beginContainerStopsForRun(
  options: BeginContainerStopsOptions
): Promise<ContainerStopSession | null> {
  const { config } = options;
  const sourceKind = config.sourceKind || 'server';
  const sourceType = config.sourceType || 'path';
  if (
    (sourceKind !== 'local' && sourceKind !== 'server') ||
    (sourceType !== 'path' && sourceType !== 'docker_volume')
  ) {
    return null;
  }
  const stopContainers = configStopContainerNames(config);
  const stopVolumeContainers =
    sourceType === 'docker_volume' && Boolean(config.stopVolumeContainers);
  if (stopContainers.length === 0 && !stopVolumeContainers) return null;

  let host: DockerHostContext;
  if (sourceKind === 'local') {
    host = {
      hostKey: 'local',
      hostLabel: 'this host',
      hostRef: { kind: 'local' },
      run: (stopContainersRunDeps.createLocalRunner ?? createLocalDockerRunner)(),
      isLocal: true,
      ownIdentity: await (
        stopContainersRunDeps.detectOwnIdentity ?? (() => detectOwnContainerIdentity())
      )().catch(() => null),
    };
  } else {
    const server = config.server;
    if (!server) {
      throw new Error('Source server is missing from backup configuration');
    }
    const ssh = options.sourceSsh ?? (await options.connectSourceSsh());
    const serverId = config.serverId ?? server.id;
    const createRunner = stopContainersRunDeps.createServerRunner ?? createSshDockerRunner;
    host = {
      hostKey: `server:${String(server.host).toLowerCase()}:${server.port}`,
      hostLabel: `server ${server.name} (${server.host})`,
      hostRef: {
        kind: 'server',
        serverId,
        host: server.host,
        port: server.port,
      },
      run: createRunner(ssh),
      // Without the run's signal: a cancelled run must still start them again.
      reconnect: async () => {
        const fresh = await connectSourceForStop(config);
        return { run: createRunner(fresh), dispose: () => fresh.dispose() };
      },
      isLocal: false,
      ownIdentity: null,
    };
  }

  return withContainerHostLock(host.hostKey, async () => {
    const resolved = await (stopContainersRunDeps.resolve ?? resolveStopContainers)({
      host,
      config: {
        sourceType,
        sourcePath: config.sourcePath,
        stopContainers,
        stopVolumeContainers,
      },
    });
    if (resolved.length === 0) {
      if (stopVolumeContainers) {
        options.onLog(
          `No running containers use volume ${config.sourcePath}; nothing to stop.`
        );
      }
      return null;
    }

    const persistRefs = async (refs: StoppedContainerRef[]) => {
      await options.persist({
        hostKind: host.hostRef.kind,
        ...(host.hostRef.kind === 'server' ? { serverId: host.hostRef.serverId } : {}),
        hostLabel: host.hostLabel,
        containers: refs,
      });
    };
    const clear = async () => {
      await options.persist(null);
    };

    return acquireContainerStops({
      host,
      containers: resolved,
      deps: {
        ...(stopContainersRunDeps.acquireDeps ?? {}),
        persist: persistRefs,
        clear,
        onLog: options.onLog,
      },
    });
  });
}

export async function releaseContainerStops(
  session: ContainerStopSession | null
): Promise<ContainerStartFailure | null> {
  if (!session) return null;
  try {
    return await withContainerHostLock(session.host.hostKey, () => session.release());
  } catch (error) {
    return {
      hostLabel: session.host.hostLabel,
      containers: session.containers.map((container) => container.name),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function connectSourceForStop(
  config: BackupConfigWithEndpoints,
  options: { signal?: AbortSignal; onRetry?: (message: string) => void } = {}
): Promise<SshSession> {
  if (!config.server) {
    throw new Error('Source server is missing from backup configuration');
  }
  const connect = stopContainersRunDeps.connectServer ?? connectToServer;
  return connect(
    {
      ...config.server,
      password: config.server.password || null,
      privateKey: config.server.privateKey || null,
      sshKeyId: config.server.sshKeyId || null,
      systemKeyPath: config.server.systemKeyPath || null,
    },
    {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onRetry ? { onRetry: options.onRetry } : {}),
    }
  );
}
