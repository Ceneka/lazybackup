import { afterEach, describe, expect, test } from 'bun:test';
import {
  beginContainerStopsForRun,
  releaseContainerStops,
  stopContainersRunDeps,
} from './stop-containers-run';
import type { DockerCommandRunner } from '@/lib/docker/stop-containers';
import type { BackupConfigWithEndpoints } from './index';

const originalDeps = { ...stopContainersRunDeps };

afterEach(() => {
  stopContainersRunDeps.detectOwnIdentity = originalDeps.detectOwnIdentity;
  stopContainersRunDeps.createLocalRunner = originalDeps.createLocalRunner;
  stopContainersRunDeps.acquireDeps = originalDeps.acquireDeps;
  stopContainersRunDeps.resolve = originalDeps.resolve;
});

function config(overrides: Partial<BackupConfigWithEndpoints> = {}): BackupConfigWithEndpoints {
  return {
    id: 'cfg1',
    name: 'Data',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/data',
    destinationPath: '/backups/data',
    schedule: '0 2 * * *',
    enabled: true,
    enableVersioning: true,
    ...overrides,
  };
}

function fakeRunner(state: { running: boolean; calls: string[] }): DockerCommandRunner {
  return async (command) => {
    state.calls.push(command);
    if (command.includes('docker inspect')) {
      return {
        code: 0,
        stdout: JSON.stringify([
          {
            Id: 'app123',
            Name: '/app',
            State: { Running: state.running, Paused: false, StartedAt: '2026-01-01T00:00:00Z' },
            HostConfig: { AutoRemove: false },
            Config: { Image: 'nginx', Hostname: 'x' },
            Mounts: [],
          },
        ]),
        stderr: '',
      };
    }
    if (command.includes('docker stop ')) {
      state.running = false;
      return { code: 0, stdout: 'app', stderr: '' };
    }
    if (command.includes('docker start ')) {
      state.running = true;
      return { code: 0, stdout: 'app', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unsupported' };
  };
}

describe('beginContainerStopsForRun', () => {
  test('returns null when the config stops nothing', async () => {
    const session = await beginContainerStopsForRun({
      config: config(),
      historyId: 'h1',
      sourceSsh: null,
      connectSourceSsh: async () => {
        throw new Error('must not connect');
      },
      persist: async () => {},
      onLog: () => {},
    });
    expect(session).toBeNull();
  });

  test('persists, stops before the transfer and clears after release', async () => {
    const state = { running: true, calls: [] as string[] };
    stopContainersRunDeps.createLocalRunner = () => fakeRunner(state);
    stopContainersRunDeps.detectOwnIdentity = async () => null;
    stopContainersRunDeps.acquireDeps = { retryDelay: async () => {} };
    const persisted: Array<unknown> = [];
    const logs: string[] = [];
    const session = await beginContainerStopsForRun({
      config: config({ stopContainers: ['app'] }),
      historyId: 'h1',
      sourceSsh: null,
      connectSourceSsh: async () => {
        throw new Error('must not connect');
      },
      persist: async (value) => {
        persisted.push(value);
      },
      onLog: (line) => logs.push(line),
    });
    expect(session).not.toBeNull();
    expect(persisted[0]).toEqual({
      hostKind: 'local',
      hostLabel: 'this host',
      containers: [{ id: 'app123', name: 'app' }],
    });
    expect(state.running).toBe(false);
    expect(logs.some((line) => line.includes('Stopped container app'))).toBe(true);

    expect(await releaseContainerStops(session)).toBeNull();
    expect(state.running).toBe(true);
    expect(persisted[persisted.length - 1]).toBeNull();
  });
});
