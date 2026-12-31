import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

process.env.NEXT_RUNTIME = 'nodejs';

const realHistory = { ...(await import('./history')) };
const realSsh = { ...(await import('@/lib/ssh')) };

const updateSuccess = mock(
  async (_historyId: string, _stats: Record<string, unknown>) => ({ id: _historyId })
);
const updateFailure = mock(
  async (_historyId: string, _error: unknown, _options?: unknown) => ({ id: _historyId })
);

type ExecCall = { command: string; signal?: AbortSignal };
let execCalls: ExecCall[] = [];
let resolveExecStarted: (() => void) | null = null;
let execStarted: Promise<void> = Promise.resolve();

const fakeSsh = {
  execCommand: async (command: string, options?: { signal?: AbortSignal }) => {
    // The run's early capability probe gets an immediate healthy answer.
    if (command.includes('command -v rsync')) {
      return { code: 0, signal: null, stdout: '/usr/bin/rsync\n', stderr: '' };
    }
    execCalls.push({ command, signal: options?.signal });
    resolveExecStarted?.();
    return await new Promise<never>((_resolve, reject) => {
      const signal = options?.signal;
      if (!signal) {
        reject(new Error('ssh.execCommand called without a signal'));
        return;
      }
      const abort = () =>
        reject(Object.assign(new Error('Command aborted'), { name: 'AbortError' }));
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener('abort', abort, { once: true });
    });
  },
  dispose: () => {},
};

mock.module('@/lib/ssh', () => ({
  ...realSsh,
  connectToServer: async () => fakeSsh,
}));

const historyMock = {
  ...realHistory,
  createBackupHistoryEntry: mock(async (configId: string) => ({
    id: 'hist-created',
    configId,
    status: 'running',
  })),
  updateBackupHistorySuccess: updateSuccess,
  updateBackupHistoryFailure: updateFailure,
};
mock.module('@/lib/backup/history', () => historyMock);
mock.module('./history', () => historyMock);

const { executeBackup } = await import(`./index.ts?real=${Date.now()}`);
const { cancelRun, resetRunControlForTests } = await import('./run-control');
import type { BackupConfigWithEndpoints } from './index';

beforeEach(() => {
  execCalls = [];
  execStarted = new Promise<void>((resolve) => {
    resolveExecStarted = resolve;
  });
  updateSuccess.mockClear();
  updateFailure.mockClear();
});

afterEach(() => {
  resetRunControlForTests();
  resolveExecStarted = null;
});

afterAll(() => {
  mock.module('@/lib/ssh', () => realSsh);
  mock.module('@/lib/backup/history', () => realHistory);
  mock.module('./history', () => realHistory);
});

describe('remote pre-backup command abort signal', () => {
  test('passes the run signal to ssh.execCommand and a user cancel stops it', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-pre-signal-'));
    try {
      const config: BackupConfigWithEndpoints = {
        id: 'cfg-remote-pre',
        name: 'Remote pre-backup',
        sourceKind: 'server',
        destinationKind: 'local',
        sourceType: 'path',
        sourcePath: '/srv/data',
        destinationPath: path.join(root, 'dest'),
        schedule: '0 0 * * *',
        enabled: true,
        enableVersioning: false,
        preBackupCommands: 'sleep 60',
        server: {
          id: 'srv-1',
          name: 'Source',
          host: 'source.example',
          port: 22,
          username: 'root',
          authType: 'key',
          password: null,
          privateKey: 'KEY',
          sshKeyId: null,
          systemKeyPath: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        destinationServer: null,
        sourceS3Profile: null,
        destinationS3Profile: null,
        destinationPeer: null,
        sourceGitRepo: null,
      };

      const run = executeBackup(config, 'hist-remote-pre');
      await execStarted;

      expect(execCalls).toHaveLength(1);
      expect(execCalls[0]!.command).toBe('sleep 60');
      expect(execCalls[0]!.signal).toBeDefined();
      expect(execCalls[0]!.signal?.aborted).toBe(false);

      expect(cancelRun('hist-remote-pre')).toBe(true);
      await expect(run).rejects.toThrow('Cancelled by user');

      expect(execCalls[0]!.signal?.aborted).toBe(true);
      expect(updateFailure).toHaveBeenCalledTimes(1);
      expect(updateFailure.mock.calls[0]?.[1]).toBe('Cancelled by user');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
