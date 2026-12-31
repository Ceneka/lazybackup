import { describe, expect, test } from 'bun:test';
import {
  parsePersistedStoppedContainers,
  resumeStoppedContainersAtStartup,
} from './stopped-containers-startup';
import type { DockerCommandRunner } from '@/lib/docker/stop-containers';

const state = (hostKind: 'local' | 'server', serverId?: string) =>
  JSON.stringify({
    hostKind,
    ...(serverId ? { serverId } : {}),
    hostLabel: hostKind === 'local' ? 'this host' : 'server box',
    containers: [
      { id: 'aaa', name: 'app' },
      { id: 'bbb', name: 'db' },
    ],
  });

describe('parsePersistedStoppedContainers', () => {
  test('accepts valid local/server records and rejects malformed ones', () => {
    expect(parsePersistedStoppedContainers(state('local'))?.containers).toHaveLength(2);
    expect(parsePersistedStoppedContainers(state('server', 'srv1'))?.serverId).toBe('srv1');
    expect(parsePersistedStoppedContainers('{bad')).toBeNull();
    expect(parsePersistedStoppedContainers(JSON.stringify({ hostKind: 'server' }))).toBeNull();
    expect(
      parsePersistedStoppedContainers(
        JSON.stringify({ hostKind: 'local', containers: [] })
      )
    ).toBeNull();
  });
});

describe('resumeStoppedContainersAtStartup', () => {
  test('retries an unreachable server in the background and clears the row', async () => {
    let connections = 0;
    const started: string[] = [];
    const updates: Array<{ id: string; value: string | null }> = [];
    const result = await resumeStoppedContainersAtStartup({
      listRows: async () => [{ id: 'h1', stoppedContainers: state('server', 'srv1') }],
      updateRow: async (id, value) => {
        updates.push({ id, value });
      },
      serverRunner: async () => {
        connections += 1;
        if (connections < 3) throw new Error('connect ECONNREFUSED');
        const run: DockerCommandRunner = async (command) => {
          started.push(command);
          return { code: 0, stdout: '', stderr: '' };
        };
        return { run };
      },
      delay: async () => {},
      delayMs: 1,
      log: () => {},
    });
    expect(result).toEqual({ rows: 1, started: 2, remaining: 0 });
    expect(connections).toBe(3);
    expect(started).toHaveLength(2);
    expect(updates).toEqual([{ id: 'h1', value: null }]);
  });

  test('keeps only containers that failed to start and retries them', async () => {
    let appAttempts = 0;
    const updates: Array<{ id: string; value: string | null }> = [];
    const logs: string[] = [];
    const run: DockerCommandRunner = async (command) => {
      if (command.includes("'aaa'")) {
        appAttempts += 1;
        return { code: 1, stdout: '', stderr: 'still daemon down' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const result = await resumeStoppedContainersAtStartup({
      listRows: async () => [{ id: 'h2', stoppedContainers: state('local') }],
      updateRow: async (id, value) => {
        updates.push({ id, value });
      },
      localRunner: () => ({ run }),
      attempts: 1,
      delay: async () => {},
      delayMs: 1,
      log: (line) => logs.push(line),
    });
    expect(appAttempts).toBe(2);
    expect(result).toEqual({ rows: 1, started: 1, remaining: 1 });
    const saved = parsePersistedStoppedContainers(updates[0].value);
    expect(saved?.containers).toEqual([{ id: 'aaa', name: 'app' }]);
    expect(logs.some((line) => line.includes('app'))).toBe(true);
  });

  test('forgets a container that no longer exists', async () => {
    const updates: Array<string | null> = [];
    const result = await resumeStoppedContainersAtStartup({
      listRows: async () => [{ id: 'h3', stoppedContainers: state('local') }],
      updateRow: async (_id, value) => {
        updates.push(value);
      },
      localRunner: () => ({
        run: async () => ({ code: 1, stdout: '', stderr: 'Error: No such container: aaa' }),
      }),
      delay: async () => {},
      log: () => {},
    });
    expect(result.remaining).toBe(0);
    expect(updates).toEqual([null]);
  });

  test('leaves malformed rows untouched', async () => {
    const updates: Array<{ id: string; value: string | null }> = [];
    const logs: string[] = [];
    const result = await resumeStoppedContainersAtStartup({
      listRows: async () => [{ id: 'bad', stoppedContainers: '{not json' }],
      updateRow: async (id, value) => {
        updates.push({ id, value });
      },
      localRunner: () => ({
        run: async () => ({ code: 0, stdout: '', stderr: '' }),
      }),
      log: (line) => logs.push(line),
    });
    expect(result).toEqual({ rows: 1, started: 0, remaining: 0 });
    expect(updates).toEqual([]);
    expect(logs).toHaveLength(1);
  });
});
