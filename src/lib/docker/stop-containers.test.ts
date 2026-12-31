import { describe, expect, test } from 'bun:test';
import {
  acquireContainerStops,
  ContainerStopError,
  listRunningContainersUsingVolume,
  parseDockerInspect,
  resolveStopContainers,
  resetContainerHoldRegistryForTests,
  withContainerHostLock,
  type DockerCommandResult,
  type DockerCommandRunner,
  type DockerHostContext,
  type StoppedContainerRef,
} from './stop-containers';
import { databaseVolumeHint, detectDatabaseImage } from './database-image';

type FakeContainer = {
  id: string;
  name: string;
  image: string;
  running: boolean;
  paused: boolean;
  startedAt: string;
  autoRemove: boolean;
  hostname: string;
  volumes: string[];
};

function fakeDocker(initial: FakeContainer[]) {
  const containers = new Map(initial.map((container) => [container.name, { ...container }]));
  const stopCalls: string[] = [];
  const startCalls: string[] = [];
  const allCalls: string[] = [];
  const failStop = new Map<string, string>();
  const failStartAttempts = new Map<string, number>();

  const find = (target: string) =>
    containers.get(target) ??
    [...containers.values()].find((container) => container.id === target);

  const quotedArgs = (command: string) =>
    [...command.matchAll(/'([^']*)'/g)].map((match) => match[1]);

  const run: DockerCommandRunner = async (command): Promise<DockerCommandResult> => {
    allCalls.push(command);
    if (command.includes('docker ps')) {
      const ids = [...containers.values()].filter((c) => c.running).map((c) => c.id);
      return { code: 0, stdout: ids.join('\n'), stderr: '' };
    }
    if (command.includes('docker inspect')) {
      const targets = quotedArgs(command);
      const found = targets.map(find);
      if (found.some((item) => !item)) {
        const missing = targets.find((target) => !find(target));
        return { code: 1, stdout: '', stderr: `Error: No such object: ${missing}` };
      }
      const payload = found.map((container) => ({
        Id: container!.id,
        Name: `/${container!.name}`,
        State: {
          Running: container!.running,
          Paused: container!.paused,
          StartedAt: container!.startedAt,
        },
        HostConfig: { AutoRemove: container!.autoRemove },
        Config: { Image: container!.image, Hostname: container!.hostname },
        Mounts: container!.volumes.map((volume) => ({ Type: 'volume', Name: volume })),
      }));
      return { code: 0, stdout: JSON.stringify(payload), stderr: '' };
    }
    if (command.includes('docker stop ')) {
      const target = quotedArgs(command)[0];
      const container = find(target);
      stopCalls.push(container?.name ?? target);
      if (!container) return { code: 1, stdout: '', stderr: 'No such container' };
      const failure = failStop.get(container.name) ?? failStop.get(container.id);
      if (failure) return { code: 1, stdout: '', stderr: failure };
      container.running = false;
      container.paused = false;
      return { code: 0, stdout: container.name, stderr: '' };
    }
    if (command.includes('docker start ')) {
      const target = quotedArgs(command)[0];
      const container = find(target);
      startCalls.push(container?.name ?? target);
      if (!container) return { code: 1, stdout: '', stderr: 'No such container' };
      const remaining = failStartAttempts.get(container.name) ?? 0;
      if (remaining > 0) {
        failStartAttempts.set(container.name, remaining - 1);
        return { code: 1, stdout: '', stderr: 'daemon unreachable' };
      }
      container.running = true;
      return { code: 0, stdout: container.name, stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unsupported' };
  };

  return {
    containers,
    stopCalls,
    startCalls,
    allCalls,
    failStop,
    failStartAttempts,
    run,
  };
}

function container(overrides: Partial<FakeContainer> & { name: string }): FakeContainer {
  return {
    id: `${overrides.name}-id`,
    image: 'alpine:latest',
    running: true,
    paused: false,
    startedAt: '2026-01-01T00:00:00Z',
    autoRemove: false,
    hostname: overrides.name,
    volumes: [],
    ...overrides,
  };
}

function host(run: DockerCommandRunner, overrides: Partial<DockerHostContext> = {}): DockerHostContext {
  return {
    hostKey: 'local',
    hostLabel: 'this host',
    hostRef: { kind: 'local' },
    run,
    isLocal: true,
    ownIdentity: null,
    ...overrides,
  };
}

describe('parseDockerInspect', () => {
  test('reads name, state, AutoRemove, image, hostname and volume mounts', () => {
    const [info] = parseDockerInspect(
      JSON.stringify([
        {
          Id: 'abc123',
          Name: '/app',
          State: { Running: true, Paused: false, StartedAt: '2026-01-02T03:04:05Z' },
          HostConfig: { AutoRemove: true },
          Config: { Image: 'postgres:16', Hostname: 'abc123' },
          Mounts: [
            { Type: 'volume', Name: 'pgdata' },
            { Type: 'bind', Name: '' },
          ],
        },
      ])
    );
    expect(info.id).toBe('abc123');
    expect(info.name).toBe('app');
    expect(info.running).toBe(true);
    expect(info.paused).toBe(false);
    expect(info.autoRemove).toBe(true);
    expect(info.image).toBe('postgres:16');
    expect(info.hostname).toBe('abc123');
    expect(info.volumes).toEqual(['pgdata']);
    expect(info.startedAtMs).toBe(Date.parse('2026-01-02T03:04:05Z'));
  });
});

describe('database image hints', () => {
  test('recognises common database images and variants', () => {
    expect(detectDatabaseImage('postgres:16')).toBe('postgres');
    expect(detectDatabaseImage('postgis/postgis:16-3.4')).toBe('postgres');
    expect(detectDatabaseImage('timescale/timescaledb:latest-pg16')).toBe('postgres');
    expect(detectDatabaseImage('pgvector/pgvector:pg16')).toBe('postgres');
    expect(detectDatabaseImage('mysql:8')).toBe('mysql');
    expect(detectDatabaseImage('mariadb:11')).toBe('mariadb');
    expect(detectDatabaseImage('mongo:7')).toBe('mongo');
    expect(detectDatabaseImage('percona/percona-server:8.0')).toBe('mysql');
    expect(detectDatabaseImage('percona/percona-server-mongodb:7')).toBe('mongo');
    expect(detectDatabaseImage('nginx:latest')).toBeNull();
  });

  test('suggests a Database backup except for MongoDB', () => {
    expect(databaseVolumeHint('db', 'postgres')).toBe(
      'This volume belongs to a running database (db). A copy taken while it runs may not restore. Make a Database backup, or stop the container during the backup.'
    );
    expect(databaseVolumeHint('mongo', 'mongo')).toBe(
      'This volume belongs to a running database (mongo). A copy taken while it runs may not restore. Stop the container during the backup.'
    );
  });
});

describe('resolveStopContainers', () => {
  test('stops only running, not paused containers, newest started first', async () => {
    const docker = fakeDocker([
      container({ name: 'newer', startedAt: '2026-01-03T00:00:00Z' }),
      container({ name: 'older', startedAt: '2026-01-01T00:00:00Z' }),
      container({ name: 'paused', paused: true }),
      container({ name: 'stopped', running: false }),
    ]);
    const resolved = await resolveStopContainers({
      host: host(docker.run),
      config: { sourceType: 'path', stopContainers: ['older', 'newer', 'paused', 'stopped'] },
      registry: new Map(),
    });
    expect(resolved.map((item) => item.name)).toEqual(['newer', 'older']);
    expect(docker.stopCalls).toEqual([]);
  });

  test('a missing configured name fails with the name', async () => {
    const docker = fakeDocker([]);
    await expect(
      resolveStopContainers({
        host: host(docker.run),
        config: { sourceType: 'path', stopContainers: ['ghost'] },
        registry: new Map(),
      })
    ).rejects.toThrow(/ghost/);
    expect(docker.stopCalls).toEqual([]);
  });

  test('refuses AutoRemove containers and the LazyBackup container before stopping', async () => {
    const auto = fakeDocker([
      container({ name: 'auto', autoRemove: true }),
      container({ name: 'normal' }),
    ]);
    await expect(
      resolveStopContainers({
        host: host(auto.run),
        config: { sourceType: 'path', stopContainers: ['auto', 'normal'] },
        registry: new Map(),
      })
    ).rejects.toThrow(/AutoRemove/);
    expect(auto.stopCalls).toEqual([]);

    const self = fakeDocker([
      container({ name: 'lazybackup', id: 'abcdef1234567890', hostname: 'myhost' }),
    ]);
    await expect(
      resolveStopContainers({
        host: host(self.run, {
          ownIdentity: { hostname: 'myhost', ids: ['abcdef123456'] },
        }),
        config: { sourceType: 'path', stopContainers: ['lazybackup'] },
        registry: new Map(),
      })
    ).rejects.toThrow(/LazyBackup container/);
  });

  test('volume mode picks running containers that mount the volume', async () => {
    const docker = fakeDocker([
      container({ name: 'app', volumes: ['appdata'] }),
      container({ name: 'db', image: 'postgres:16', volumes: ['appdata'] }),
      container({ name: 'other', volumes: ['other'] }),
    ]);
    const resolved = await resolveStopContainers({
      host: host(docker.run),
      config: {
        sourceType: 'docker_volume',
        sourcePath: 'appdata',
        stopVolumeContainers: true,
      },
      registry: new Map(),
    });
    expect(resolved.map((item) => item.name).sort()).toEqual(['app', 'db']);
  });
});

describe('acquireContainerStops', () => {
  test('persists before stopping newest first and starts oldest first', async () => {
    resetContainerHoldRegistryForTests();
    const docker = fakeDocker([
      container({ name: 'newer', startedAt: '2026-01-03T00:00:00Z' }),
      container({ name: 'older', startedAt: '2026-01-01T00:00:00Z' }),
    ]);
    const events: string[] = [];
    const resolved = await resolveStopContainers({
      host: host(docker.run),
      config: { sourceType: 'path', stopContainers: ['newer', 'older'] },
    });
    const session = await acquireContainerStops({
      host: host(docker.run),
      containers: resolved,
      deps: {
        persist: async (refs) => {
          events.push(`persist:${refs.map((ref) => ref.name).join(',')}`);
        },
        clear: async () => {
          events.push('clear');
        },
        onLog: (line) => events.push(`log:${line}`),
      },
    });
    expect(events[0]).toBe('persist:newer,older');
    expect(docker.stopCalls).toEqual(['newer', 'older']);
    expect(docker.startCalls).toEqual([]);

    expect(await session.release()).toBeNull();
    expect(docker.startCalls).toEqual(['older', 'newer']);
    expect(events[events.length - 1]).toBe('clear');
  });

  test('two concurrent runs hold the same container; the first stops, the last starts', async () => {
    resetContainerHoldRegistryForTests();
    const docker = fakeDocker([container({ name: 'app' })]);
    const logs: string[] = [];
    const firstResolved = await resolveStopContainers({
      host: host(docker.run),
      config: { sourceType: 'path', stopContainers: ['app'] },
    });
    const first = await acquireContainerStops({
      host: host(docker.run),
      containers: firstResolved,
      deps: { onLog: (line) => logs.push(line) },
    });
    expect(docker.stopCalls).toEqual(['app']);
    expect(docker.containers.get('app')!.running).toBe(false);

    // The later run inspects a stopped container but sees it is held.
    const secondResolved = await resolveStopContainers({
      host: host(docker.run),
      config: { sourceType: 'path', stopContainers: ['app'] },
    });
    expect(secondResolved).toHaveLength(1);
    expect(secondResolved[0].alreadyHeld).toBe(true);
    const second = await acquireContainerStops({
      host: host(docker.run),
      containers: secondResolved,
      deps: { onLog: (line) => logs.push(line) },
    });
    expect(logs.some((line) => line.includes('held by another backup'))).toBe(true);
    expect(docker.stopCalls).toEqual(['app']);

    expect(await first.release()).toBeNull();
    expect(docker.startCalls).toEqual([]);
    expect(docker.containers.get('app')!.running).toBe(false);

    expect(await second.release()).toBeNull();
    expect(docker.startCalls).toEqual(['app']);
    expect(docker.containers.get('app')!.running).toBe(true);
  });

  test('a stop that times out still starts the container again', async () => {
    resetContainerHoldRegistryForTests();
    const docker = fakeDocker([container({ name: 'app' })]);
    const run: DockerCommandRunner = async (command, options) => {
      const result = await docker.run(command, options);
      // Docker finishes the stop although the client gave up waiting.
      if (command.includes('docker stop')) return { code: 1, stdout: '', stderr: 'timed out' };
      return result;
    };
    const containers = await resolveStopContainers({
      host: host(run),
      config: { sourceType: 'path', stopContainers: ['app'] },
    });
    await expect(
      acquireContainerStops({ host: host(run), containers, deps: { retryDelay: async () => {} } })
    ).rejects.toThrow('Failed to stop container "app"');
    expect(docker.containers.get('app')!.running).toBe(true);
  });

  test('waits for the container\'s own stop grace period', async () => {
    resetContainerHoldRegistryForTests();
    const docker = fakeDocker([container({ name: 'db' })]);
    let timeoutMs: number | undefined;
    const run: DockerCommandRunner = (command, options) => {
      if (command.includes('docker stop')) timeoutMs = options?.timeoutMs;
      return docker.run(command, options);
    };
    const [info] = await resolveStopContainers({
      host: host(run),
      config: { sourceType: 'path', stopContainers: ['db'] },
    });
    const session = await acquireContainerStops({
      host: host(run),
      containers: [{ ...info, stopGraceSeconds: 300 }],
    });
    expect(timeoutMs).toBe(360_000);
    await session.release();
  });

  test('starts again over a new connection when the old one dropped', async () => {
    resetContainerHoldRegistryForTests();
    const docker = fakeDocker([container({ name: 'app' })]);
    let dropped = false;
    let disposed = 0;
    const dockerHost: DockerHostContext = {
      ...host((command, options) =>
        dropped
          ? Promise.resolve({ code: 255, stdout: '', stderr: 'mux_client: Broken pipe' })
          : docker.run(command, options)
      ),
      reconnect: async () => ({ run: docker.run, dispose: () => void (disposed += 1) }),
    };
    const containers = await resolveStopContainers({
      host: dockerHost,
      config: { sourceType: 'path', stopContainers: ['app'] },
    });
    const session = await acquireContainerStops({
      host: dockerHost,
      containers,
      deps: { retryDelay: async () => {} },
    });
    dropped = true;
    expect(await session.release()).toBeNull();
    expect(docker.containers.get('app')!.running).toBe(true);
    expect(disposed).toBe(1);
  });

  test('stop and start passes on one host never overlap, also after an error', async () => {
    const events: string[] = [];
    const pass = (name: string, fail = false) =>
      withContainerHostLock('h', async () => {
        events.push(`${name}+`);
        await Bun.sleep(5);
        events.push(`${name}-`);
        if (fail) throw new Error('x');
      });
    await Promise.allSettled([pass('a', true), pass('b'), pass('c')]);
    expect(events).toEqual(['a+', 'a-', 'b+', 'b-', 'c+', 'c-']);
  });

  test('a held container is not shared across physical Docker hosts', async () => {
    resetContainerHoldRegistryForTests();
    const a = fakeDocker([container({ name: 'app' })]);
    const b = fakeDocker([container({ name: 'app' })]);
    const hostA = host(a.run, { hostKey: 'server:a:22', isLocal: false });
    const hostB = host(b.run, { hostKey: 'server:b:22', isLocal: false });
    const firstResolved = await resolveStopContainers({
      host: hostA,
      config: { sourceType: 'path', stopContainers: ['app'] },
    });
    const first = await acquireContainerStops({ host: hostA, containers: firstResolved });
    const secondResolved = await resolveStopContainers({
      host: hostB,
      config: { sourceType: 'path', stopContainers: ['app'] },
    });
    expect(secondResolved[0].alreadyHeld).toBe(false);
    const second = await acquireContainerStops({ host: hostB, containers: secondResolved });
    expect(b.stopCalls).toEqual(['app']);
    await first.release();
    await second.release();
  });

  test('stop failure halfway starts what was stopped and leaves no hold behind', async () => {
    resetContainerHoldRegistryForTests();
    const docker = fakeDocker([
      container({ name: 'newer', startedAt: '2026-01-03T00:00:00Z' }),
      container({ name: 'middle', startedAt: '2026-01-02T00:00:00Z' }),
      container({ name: 'older', startedAt: '2026-01-01T00:00:00Z' }),
    ]);
    docker.failStop.set('middle', 'permission denied');
    const resolved = await resolveStopContainers({
      host: host(docker.run),
      config: { sourceType: 'path', stopContainers: ['newer', 'middle', 'older'] },
    });
    const persisted: StoppedContainerRef[][] = [];
    let cleared = false;
    let caught: unknown = null;
    try {
      await acquireContainerStops({
        host: host(docker.run),
        containers: resolved,
        deps: {
          persist: async (refs) => {
            persisted.push(refs);
          },
          clear: async () => {
            cleared = true;
          },
          retryDelay: async () => {},
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ContainerStopError);
    expect((caught as ContainerStopError).message).toMatch(/middle/);
    expect((caught as ContainerStopError).cleanupFailure).toBeNull();
    expect(persisted[0].map((ref) => ref.name)).toEqual(['newer', 'middle', 'older']);
    expect(docker.stopCalls).toEqual(['newer', 'middle']);
    // The failed one too: Docker may have stopped it anyway.
    expect(docker.startCalls).toEqual(['middle', 'newer']);
    expect(cleared).toBe(true);
    expect(docker.containers.get('newer')!.running).toBe(true);

    // The failed container was never stopped and no hold remains.
    const retry = await resolveStopContainers({
      host: host(docker.run),
      config: { sourceType: 'path', stopContainers: ['middle'] },
    });
    expect(retry[0].alreadyHeld).toBe(false);
  });

  test('start failure retries 3 times, reports host and names, and keeps the row', async () => {
    resetContainerHoldRegistryForTests();
    const docker = fakeDocker([container({ name: 'app' })]);
    docker.failStartAttempts.set('app', 10);
    const resolved = await resolveStopContainers({
      host: host(docker.run),
      config: { sourceType: 'path', stopContainers: ['app'] },
    });
    const persisted: StoppedContainerRef[][] = [];
    let cleared = false;
    const session = await acquireContainerStops({
      host: host(docker.run),
      containers: resolved,
      deps: {
        persist: async (refs) => {
          persisted.push(refs);
        },
        clear: async () => {
          cleared = true;
        },
        retryDelay: async () => {},
      },
    });
    const failure = await session.release();
    expect(failure).toEqual({
      hostLabel: 'this host',
      containers: ['app'],
      error: 'daemon unreachable',
    });
    // initial try + 3 retries
    expect(docker.startCalls).toHaveLength(4);
    expect(persisted[persisted.length - 1].map((ref) => ref.name)).toEqual(['app']);
    expect(cleared).toBe(false);
  });

  test('a start that succeeds on the third attempt clears the row', async () => {
    resetContainerHoldRegistryForTests();
    const docker = fakeDocker([container({ name: 'app' })]);
    docker.failStartAttempts.set('app', 2);
    const resolved = await resolveStopContainers({
      host: host(docker.run),
      config: { sourceType: 'path', stopContainers: ['app'] },
    });
    let cleared = false;
    const session = await acquireContainerStops({
      host: host(docker.run),
      containers: resolved,
      deps: {
        clear: async () => {
          cleared = true;
        },
        retryDelay: async () => {},
      },
    });
    expect(await session.release()).toBeNull();
    expect(docker.startCalls).toHaveLength(3);
    expect(cleared).toBe(true);
  });
});

describe('listRunningContainersUsingVolume', () => {
  test('returns volume users with database image kind and skips paused', async () => {
    const docker = fakeDocker([
      container({ name: 'db', image: 'postgres:16', volumes: ['data'] }),
      container({ name: 'web', image: 'nginx', volumes: ['data'] }),
      container({ name: 'paused', image: 'mongo:7', volumes: ['data'], paused: true }),
    ]);
    const users = await listRunningContainersUsingVolume(docker.run, 'data');
    expect(users).toEqual([
      { name: 'web', image: 'nginx', databaseEngine: null },
      { name: 'db', image: 'postgres:16', databaseEngine: 'postgres' },
    ].sort((a, b) => (a.name < b.name ? -1 : 1)));
  });
});
