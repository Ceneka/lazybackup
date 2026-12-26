import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import type { RestoreTestDockerHost } from './command';
import {
  checkDockerLoadDiskSpace,
  dockerLoadDiskNeedBytes,
  estimateDatabaseLoadRawBytes,
  parseDfAvailableBytes,
  runDatabaseRestoreTest,
} from './database';
import { RestoreTestUnavailableError } from './types';

const GIB = 1024 * 1024 * 1024;

async function makeDump(text: string): Promise<{ dir: string; dumpPath: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-restore-db-test-'));
  const dumpPath = path.join(dir, 'dump.sql.gz');
  await fs.writeFile(dumpPath, gzipSync(Buffer.from(text)));
  return { dir, dumpPath };
}

const PG_DUMP =
  '-- PostgreSQL database dump\n-- Dumped from database version 16.4\nCREATE TABLE public.t (id int);\n';

type FakeHostOptions = {
  commands: string[];
  runFailure?: string;
  running?: boolean;
  oomKilled?: boolean;
  containerImage?: string | null;
  serverId?: string;
  df?: (dir: string, command: string) => { code: number; stdout: string; stderr: string };
};

function fakeHost(options: FakeHostOptions): RestoreTestDockerHost {
  const dfOutput = (kb: number) =>
    `Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 1000000 1 ${kb} 1% /var/lib/postgresql/data\n`;
  return {
    kind: options.serverId ? 'server' : 'local',
    label: options.serverId ? 'source server' : 'this host',
    display: options.serverId ? 'the source server' : 'this host',
    server: options.serverId
      ? ({ id: options.serverId, name: 'source', host: 'h', port: 22, username: 'u' } as never)
      : undefined,
    dispose: async () => {},
    exec: async (command) => {
      options.commands.push(command);
      if (command.includes("docker 'run'")) {
        if (options.runFailure) {
          return { code: 125, stdout: '', stderr: options.runFailure };
        }
        return { code: 0, stdout: 'container-id\n', stderr: '' };
      }
      if (command.includes("'inspect'") && command.includes('{{.State.Running}}')) {
        return { code: 0, stdout: `${options.running === false ? 'false' : 'true'}\n`, stderr: '' };
      }
      if (command.includes("'inspect'") && command.includes('{{.State.OOMKilled}}')) {
        return { code: 0, stdout: `${options.oomKilled ? 'true' : 'false'}\n`, stderr: '' };
      }
      if (command.includes("'inspect'") && command.includes('{{.Config.Image}}')) {
        if (!options.containerImage) return { code: 1, stdout: '', stderr: 'No such object' };
        return { code: 0, stdout: `${options.containerImage}\n`, stderr: '' };
      }
      if (command.includes("'logs'")) {
        return { code: 0, stdout: '', stderr: '' };
      }
      if (command.includes("'rm' '-fv'")) {
        return { code: 0, stdout: 'container-id\n', stderr: '' };
      }
      if (command.includes("'df' '-Pk'")) {
        const match = command.match(/'([^']+)'\s*$/);
        const dir = match?.[1] ?? '';
        if (options.df) return options.df(dir, command);
        return { code: 0, stdout: dfOutput(5_000_000_000), stderr: '' };
      }
      if (command.includes("SELECT 1")) {
        return { code: 0, stdout: '1\n', stderr: '' };
      }
      if (command.includes('information_schema.tables')) {
        return { code: 0, stdout: 'public|t\n', stderr: '' };
      }
      if (command.includes('count(*)')) {
        return { code: 0, stdout: '2\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
}

function baseOptions(dumpPath: string, host: RestoreTestDockerHost) {
  return {
    input: { kind: 'file' as const, path: dumpPath },
    host,
    runId: 'run-1',
    sourceType: 'database',
    sourceKind: 'local',
    sourceServerId: null,
    engineHint: 'postgres',
    dbName: 'app',
    dbClient: 'native',
    dbContainer: null,
    restoreTestImage: null,
    signal: new AbortController().signal,
    log: () => {},
    skipHostCleanup: true,
    instanceId: 'inst-test',
    loadDump: async () => {},
  };
}

describe('restore-test database helpers', () => {
  test('estimates raw size from stream rawSize or compressed file bytes × 10', async () => {
    expect(
      await estimateDatabaseLoadRawBytes({
        kind: 'stream',
        label: 'dump.sql.gz',
        open: () => {
          throw new Error('unused');
        },
        rawSize: 1234,
      })
    ).toBe(1234);
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      const stat = await fs.stat(dumpPath);
      expect(await estimateDatabaseLoadRawBytes({ kind: 'file', path: dumpPath })).toBe(
        stat.size * 10
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
    expect(dockerLoadDiskNeedBytes(1000)).toBe(Math.ceil(1000 * 2.5) + GIB);
  });

  test('parses POSIX df output', () => {
    expect(
      parseDfAvailableBytes(
        'Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 1000 200 800 20% /var/lib/postgresql/data\n'
      )
    ).toBe(800 * 1024);
    expect(parseDfAvailableBytes('garbage')).toBeNull();
  });
});

describe('runDatabaseRestoreTest infrastructure handling', () => {
  test('loads a Postgres dump without --rm, checks disk and cleans up', async () => {
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      const commands: string[] = [];
      const host = fakeHost({ commands });
      const result = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, host),
        log: () => {},
      });
      expect(result.engine).toBe('postgres');
      expect(result.image).toBe('postgres:16');
      expect(result.tables).toBe(1);
      expect(result.rows).toBe(2);
      const runCommand = commands.find((command) => command.includes("docker 'run'"));
      expect(runCommand).toBeDefined();
      expect(runCommand).not.toContain("'--rm'");
      expect(runCommand).toContain('--network');
      expect(commands.some((command) => command.includes("'df' '-Pk'"))).toBe(true);
      expect(commands.some((command) => command.includes("'rm' '-fv'"))).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('docker run failure (missing image / no network / auth) is unavailable', async () => {
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      const commands: string[] = [];
      const host = fakeHost({
        commands,
        runFailure: 'Error response from daemon: pull access denied for postgres:99',
      });
      const error = await runDatabaseRestoreTest(baseOptions(dumpPath, host)).catch(
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(RestoreTestUnavailableError);
      expect((error as RestoreTestUnavailableError).reason).toBe('docker-run-failed');
      expect((error as Error).message).toContain('pull access denied');
      expect(commands.some((command) => command.includes("'rm' '-fv'"))).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('a container that exits before becoming ready is unavailable', async () => {
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      const commands: string[] = [];
      const host = fakeHost({ commands, running: false });
      const error = await runDatabaseRestoreTest(baseOptions(dumpPath, host)).catch(
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(RestoreTestUnavailableError);
      expect((error as RestoreTestUnavailableError).reason).toBe('container-not-ready');
      expect((error as Error).message).toContain('exited');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('an undeterminable image is unavailable with the restoreTestImage hint', async () => {
    const { dir, dumpPath } = await makeDump('SELECT 1;\n');
    try {
      const commands: string[] = [];
      const host = fakeHost({ commands });
      const error = await runDatabaseRestoreTest(baseOptions(dumpPath, host)).catch(
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(RestoreTestUnavailableError);
      expect((error as RestoreTestUnavailableError).reason).toBe('image-unknown');
      expect((error as Error).message).toContain('restore test image');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('an OOM-killed container during the load is unavailable and stays inspectable', async () => {
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      const commands: string[] = [];
      const host = fakeHost({ commands, oomKilled: true });
      const error = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, host),
        loadDump: async () => {
          throw new Error('connection to server closed unexpectedly');
        },
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RestoreTestUnavailableError);
      expect((error as RestoreTestUnavailableError).reason).toBe('oom-killed');
      expect((error as Error).message).toContain('OOMKilled');
      expect((error as Error).message).toContain('connection to server closed unexpectedly');
      const runCommand = commands.find((command) => command.includes("docker 'run'"));
      expect(runCommand).not.toContain("'--rm'");
      expect(
        commands.some(
          (command) =>
            command.includes("'inspect'") && command.includes('{{.State.OOMKilled}}')
        )
      ).toBe(true);
      expect(commands.some((command) => command.includes("'rm' '-fv'"))).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('a missing extension in the image is unavailable with the image suggestion', async () => {
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      const commands: string[] = [];
      const host = fakeHost({ commands });
      const error = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, host),
        restoreTestImage: 'postgres:16',
        loadDump: async () => {
          throw new Error(
            'Failed to restore database app: ERROR: extension "postgis" is not available'
          );
        },
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RestoreTestUnavailableError);
      expect((error as RestoreTestUnavailableError).reason).toBe('missing-extension');
      expect((error as Error).message).toContain('postgis');
      expect((error as Error).message).toContain('restoreTestImage');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('No space left on device during the load is unavailable; a SQL error stays failed', async () => {
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      const commands: string[] = [];
      const host = fakeHost({ commands });
      const noSpace = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, host),
        loadDump: async () => {
          throw new Error('could not extend file: No space left on device');
        },
      }).catch((caught: unknown) => caught);
      expect(noSpace).toBeInstanceOf(RestoreTestUnavailableError);
      expect((noSpace as RestoreTestUnavailableError).reason).toBe('no-space');

      const sqlError = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, host),
        loadDump: async () => {
          throw new Error('ERROR: syntax error at or near "BOGUS"');
        },
      }).catch((caught: unknown) => caught);
      expect(sqlError).not.toBeInstanceOf(RestoreTestUnavailableError);
      expect((sqlError as Error).message).toContain('syntax error');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('low Docker host disk space is unavailable with the numbers; a failed df only logs', async () => {
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      let loadCalled = false;
      const commands: string[] = [];
      const lowHost = fakeHost({
        commands,
        df: () => ({
          code: 0,
          stdout:
            'Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 1000000 999900 100 99% /var/lib/postgresql/data\n',
          stderr: '',
        }),
      });
      const error = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, lowHost),
        loadDump: async () => {
          loadCalled = true;
        },
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RestoreTestUnavailableError);
      expect((error as RestoreTestUnavailableError).reason).toBe('insufficient-docker-space');
      expect((error as Error).message).toContain('102400');
      expect((error as Error).message).toContain('bytes free');
      expect(loadCalled).toBe(false);

      const logs: string[] = [];
      const dfFailsHost = fakeHost({
        commands: [],
        df: () => ({ code: 1, stdout: '', stderr: 'df: not found' }),
      });
      const result = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, dfFailsHost),
        log: (line) => logs.push(line),
      });
      expect(result.engine).toBe('postgres');
      expect(logs.some((line) => line.includes('Could not check free disk space'))).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('fails when views, routines or tables recorded at backup time are missing', async () => {
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      const host = fakeHost({ commands: [] });
      const exec = host.exec;
      host.exec = async (command, ...rest) =>
        command.includes('counts')
          ? { code: 0, stdout: 'counts|1|1|0|0|0\n', stderr: '' }
          : exec(command, ...rest);
      const recorded = { tables: 1, views: 1, routines: 0, triggers: 0, events: 0 };
      const options = baseOptions(dumpPath, host);
      expect((await runDatabaseRestoreTest({ ...options, recordedObjects: recorded })).engine).toBe(
        'postgres'
      );
      const error = await runDatabaseRestoreTest({
        ...options,
        recordedObjects: { ...recorded, tables: 4, routines: 2 },
      }).catch((caught: unknown) => caught);
      expect(error).not.toBeInstanceOf(RestoreTestUnavailableError);
      expect((error as Error).message).toContain('3 of 4 tables, 2 of 2 routines');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('falls back to / when the data directory does not exist', async () => {
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      const logs: string[] = [];
      const seenDirs: string[] = [];
      const host = fakeHost({
        commands: [],
        df: (target) => {
          seenDirs.push(target);
          if (target === '/var/lib/postgresql/data') {
            return { code: 1, stdout: '', stderr: 'No such file or directory' };
          }
          return {
            code: 0,
            stdout:
              'Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 999999999 1 999999998 1% /\n',
            stderr: '',
          };
        },
      });
      const result = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, host),
        log: (line) => logs.push(line),
      });
      expect(result.engine).toBe('postgres');
      expect(seenDirs).toEqual(['/var/lib/postgresql/data', '/']);
      expect(logs.some((line) => line.includes('checking / instead'))).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('inspects the source container only on the host where it runs', async () => {
    const { dir, dumpPath } = await makeDump(PG_DUMP);
    try {
      const remoteCommands: string[] = [];
      const remoteSourceHost = fakeHost({ commands: remoteCommands });
      const onOtherHost = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, remoteSourceHost),
        sourceKind: 'server',
        sourceServerId: 'srv-a',
        dbClient: 'docker',
        dbContainer: 'db',
        host: remoteSourceHost,
      });
      expect(
        remoteCommands.some((command) => command.includes('{{.Config.Image}}'))
      ).toBe(false);
      expect(onOtherHost.image).toBe('postgres:16');

      const sameHostCommands: string[] = [];
      const sameServerHost = fakeHost({
        commands: sameHostCommands,
        serverId: 'srv-a',
        containerImage: 'postgis/postgis:16-3.4',
      });
      const onSameHost = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, sameServerHost),
        sourceKind: 'server',
        sourceServerId: 'srv-a',
        dbClient: 'docker',
        dbContainer: 'db',
        host: sameServerHost,
      });
      expect(
        sameHostCommands.some((command) => command.includes('{{.Config.Image}}'))
      ).toBe(true);
      expect(onSameHost.image).toBe('postgis/postgis:16-3.4');

      const localCommands: string[] = [];
      const localHost = fakeHost({
        commands: localCommands,
        containerImage: 'postgres:15',
      });
      const localResult = await runDatabaseRestoreTest({
        ...baseOptions(dumpPath, localHost),
        sourceKind: 'local',
        dbClient: 'docker',
        dbContainer: 'db',
        host: localHost,
      });
      expect(localResult.image).toBe('postgres:15');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('checkDockerLoadDiskSpace continues when the dump size is unknown', async () => {
    const logs: string[] = [];
    const host = fakeHost({ commands: [] });
    await checkDockerLoadDiskSpace({
      host,
      container: 'c',
      engine: 'mysql',
      input: {
        kind: 'stream',
        label: 'x',
        open: () => {
          throw new Error('unused');
        },
      },
      signal: new AbortController().signal,
      log: (line) => logs.push(line),
    });
    expect(logs.some((line) => line.includes('Could not estimate the dump size'))).toBe(true);
  });
});
