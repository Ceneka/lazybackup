import { describe, expect, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { BackupConfigWithEndpoints } from './index';
import {
  attachLastValidation,
  formatLastValidation,
  validateBackupConfig,
  type ValidateBackupDeps,
} from './validate';

process.env.NEXT_RUNTIME = 'nodejs';

function baseConfig(
  overrides: Partial<BackupConfigWithEndpoints> & {
    sourcePath: string;
    destinationPath: string;
  }
): BackupConfigWithEndpoints {
  return {
    id: 'cfg-validate',
    name: 'Validate me',
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    schedule: '0 0 * * *',
    enabled: true,
    enableVersioning: false,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: null,
    ...overrides,
  };
}

describe('formatLastValidation', () => {
  test('returns null when never validated', () => {
    expect(formatLastValidation({})).toBeNull();
    expect(formatLastValidation({ lastValidatedAt: null })).toBeNull();
  });

  test('parses stored checks JSON', () => {
    const at = new Date('2026-08-11T12:00:00.000Z');
    const result = formatLastValidation({
      lastValidatedAt: at,
      lastValidationOk: true,
      lastValidationChecks: JSON.stringify([
        { id: 'schedule', label: 'Cron schedule', status: 'pass', message: 'ok' },
      ]),
    });
    expect(result).toEqual({
      ok: true,
      at: at.toISOString(),
      checks: [
        { id: 'schedule', label: 'Cron schedule', status: 'pass', message: 'ok' },
      ],
    });
  });

  test('attachLastValidation replaces raw columns', () => {
    const at = new Date('2026-08-11T12:00:00.000Z');
    const shaped = attachLastValidation({
      id: 'cfg',
      lastValidatedAt: at,
      lastValidationOk: false,
      lastValidationChecks: '[]',
    });
    expect(shaped.lastValidation).toEqual({ ok: false, at: at.toISOString(), checks: [] });
    expect('lastValidatedAt' in shaped).toBe(false);
    expect('lastValidationOk' in shaped).toBe(false);
    expect('lastValidationChecks' in shaped).toBe(false);
  });
});

describe('validateBackupConfig', () => {
  test('passes for local→local with existing source path', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-validate-'));
    const prev = process.env.BACKUP_STORAGE_PATH;
    process.env.BACKUP_STORAGE_PATH = tmp;
    try {
      const dest = path.join(tmp, 'dest');
      const result = await validateBackupConfig(
        baseConfig({
          sourcePath: process.cwd(),
          destinationPath: dest,
        })
      );
      expect(result.ok).toBe(true);
      expect(result.checks.some((c) => c.id === 'source-path' && c.status === 'pass')).toBe(
        true
      );
      expect(result.checks.some((c) => c.id === 'dest-local' && c.status === 'pass')).toBe(
        true
      );
      expect(result.checks.some((c) => c.id === 'schedule' && c.status === 'pass')).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
      else process.env.BACKUP_STORAGE_PATH = prev;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test('a missing local source in a container explains the container path', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-validate-container-'));
    const prev = process.env.BACKUP_STORAGE_PATH;
    process.env.BACKUP_STORAGE_PATH = tmp;
    const baseDeps = {
      testServerBackupCapabilities: (async () => {
        throw new Error('unused');
      }) as unknown as ValidateBackupDeps['testServerBackupCapabilities'],
      connectToServer: (async () => {
        throw new Error('unused');
      }) as unknown as ValidateBackupDeps['connectToServer'],
      probeSourceCanReachDest: (async () => ({ ok: false, detail: '' })) as unknown as ValidateBackupDeps['probeSourceCanReachDest'],
    };
    try {
      const missing = path.join(tmp, 'not-mounted');
      const config = baseConfig({ sourcePath: missing, destinationPath: path.join(tmp, 'dest') });
      const inContainer = await validateBackupConfig(config, {
        ...baseDeps,
        detectContainer: async () => true,
      });
      const containerCheck = inContainer.checks.find((c) => c.id === 'source-path');
      expect(containerCheck?.status).toBe('fail');
      expect(containerCheck?.message).toContain(`Not accessible: ${missing}`);
      expect(containerCheck?.message).toContain('inside the LazyBackup container');
      expect(containerCheck?.message).toContain('-v /srv/data:/source/data:ro');

      const outsideContainer = await validateBackupConfig(config, {
        ...baseDeps,
        detectContainer: async () => false,
      });
      expect(
        outsideContainer.checks.find((c) => c.id === 'source-path')?.message
      ).toBe(`Not accessible: ${missing}`);
    } finally {
      if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
      else process.env.BACKUP_STORAGE_PATH = prev;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test('accepts enableDedup with a peer destination and still checks its normalized path', async () => {
    const peer = {
      id: 'peer-1',
      name: 'bro',
      status: 'active',
      outboundToken: 'tok',
      quotaBytes: 1024,
      usedBytes: 0,
    } as never;
    const result = await validateBackupConfig(
      baseConfig({
        sourcePath: process.cwd(),
        destinationKind: 'peer',
        destinationPath: 'folders/web',
        destinationPeer: peer,
        enableDedup: true,
      })
    );
    expect(
      result.checks.some((c) => c.id === 'config-dedup' && c.status === 'fail')
    ).toBe(false);
    expect(result.checks.some((c) => c.id === 'dest-peer' && c.status === 'pass')).toBe(
      true
    );

    const badPath = await validateBackupConfig(
      baseConfig({
        sourcePath: process.cwd(),
        destinationKind: 'peer',
        destinationPath: 'folders/./web',
        destinationPeer: peer,
        enableDedup: true,
      })
    );
    expect(
      badPath.checks.some((c) => c.id === 'config-dedup' && c.status === 'fail')
    ).toBe(true);
  });

  test('checks selected folders (includePaths) on local sources', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-validate-include-'));
    const prev = process.env.BACKUP_STORAGE_PATH;
    process.env.BACKUP_STORAGE_PATH = tmp;
    try {
      const src = path.join(tmp, 'src');
      await fs.mkdir(path.join(src, 'public'), { recursive: true });
      const dest = path.join(tmp, 'dest');
      const missing = await validateBackupConfig(
        baseConfig({ sourcePath: src, destinationPath: dest, includePaths: 'public\nrenamed' })
      );
      const failed = missing.checks.find((c) => c.id === 'include-paths');
      expect(failed?.status).toBe('fail');
      expect(failed?.message).toContain('not found in the source: renamed');
      const ok = await validateBackupConfig(
        baseConfig({ sourcePath: src, destinationPath: dest, includePaths: 'public' })
      );
      expect(ok.checks.find((c) => c.id === 'include-paths')?.status).toBe('pass');
      const allowed = await validateBackupConfig(
        baseConfig({
          sourcePath: src,
          destinationPath: dest,
          includePaths: 'renamed',
          allowEmptySource: true,
        })
      );
      expect(allowed.checks.find((c) => c.id === 'include-paths')?.status).toBe('warn');
    } finally {
      if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
      else process.env.BACKUP_STORAGE_PATH = prev;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test('fails when enableDedup is combined with a LazyBackup instance source', async () => {
    const result = await validateBackupConfig(
      baseConfig({
        sourceType: 'lazybackup_instance',
        sourcePath: 'lazybackup-instance',
        destinationPath: '/tmp/dedup-instance',
        enableDedup: true,
      })
    );
    expect(
      result.checks.some((c) => c.id === 'config-dedup' && c.status === 'fail')
    ).toBe(true);
  });

  test('fails when source server is missing', async () => {
    const result = await validateBackupConfig(
      baseConfig({
        sourceKind: 'server',
        server: null,
        sourcePath: '/data',
        destinationPath: `/tmp/lazybackup-validate-${Date.now()}`,
      })
    );
    expect(result.ok).toBe(false);
    expect(
      result.checks.some((c) => c.id === 'config-source' && c.status === 'fail')
    ).toBe(true);
  });

  test('fails for S3 source with database sourceType', async () => {
    const result = await validateBackupConfig(
      baseConfig({
        sourceKind: 's3',
        sourceType: 'database',
        sourcePath: 'prefix/',
        destinationPath: `/tmp/lazybackup-validate-${Date.now()}`,
        sourceS3Profile: {
          id: 's3',
          name: 'x',
          endpoint: 'http://localhost:9000',
          region: 'us-east-1',
          bucket: 'b',
          accessKeyId: 'a',
          secretAccessKey: 's',
          forcePathStyle: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      })
    );
    expect(result.ok).toBe(false);
    expect(
      result.checks.some((c) => c.id === 'config-source-type' && c.status === 'fail')
    ).toBe(true);
  });

  test('fails on invalid cron', async () => {
    const result = await validateBackupConfig(
      baseConfig({
        sourcePath: process.cwd(),
        destinationPath: `/tmp/lazybackup-validate-${Date.now()}`,
        schedule: 'not a cron',
      })
    );
    expect(result.ok).toBe(false);
    expect(result.checks.some((c) => c.id === 'schedule' && c.status === 'fail')).toBe(
      true
    );
  });
});

describe('validateBackupConfig server → server transfer check', () => {
  function serverRow(id: string, host: string, port = 22) {
    return {
      id,
      name: id,
      host,
      port,
      username: 'backup',
      authType: 'key',
      password: null,
      privateKey: null,
      sshKeyId: null,
      systemKeyPath: null,
    } as unknown as NonNullable<BackupConfigWithEndpoints['destinationServer']>;
  }

  function s2sConfig(
    overrides: Partial<BackupConfigWithEndpoints> = {}
  ): BackupConfigWithEndpoints {
    return baseConfig({
      sourceKind: 'server',
      destinationKind: 'server',
      sourceType: 'path',
      sourcePath: '/srv/data',
      destinationPath: '/srv/backups',
      server: serverRow('src', '10.0.0.1'),
      destinationServer: serverRow('dst', '10.0.0.2', 2222),
      ...overrides,
    });
  }

  function makeDeps(options: {
    rsyncAvailable?: boolean;
    sourceSuccess?: boolean;
    probe?: { ok: boolean; detail?: string };
    destPathWritable?: boolean;
  } = {}) {
    const probeCalls: Array<{ host: string; port: number }> = [];
    const fakeSsh = {
      execCommand: async () => ({
        code: options.destPathWritable === false ? 1 : 0,
        stdout: '',
        stderr: '',
      }),
      dispose: () => {},
    };
    const deps: ValidateBackupDeps = {
      testServerBackupCapabilities: (async () => ({
        success: options.sourceSuccess ?? true,
        rsyncAvailable: options.rsyncAvailable ?? true,
        scpAvailable: true,
        dockerAvailable: true,
        message: 'ok',
      })) as unknown as ValidateBackupDeps['testServerBackupCapabilities'],
      connectToServer: (async () => fakeSsh) as unknown as ValidateBackupDeps['connectToServer'],
      probeSourceCanReachDest: (async (_ssh, host, port) => {
        probeCalls.push({ host, port });
        return { ok: options.probe?.ok ?? true, detail: options.probe?.detail ?? 'reachable' };
      }) as unknown as ValidateBackupDeps['probeSourceCanReachDest'],
    };
    return { deps, probeCalls };
  }

  function sourcePathCheck(result: Awaited<ReturnType<typeof validateBackupConfig>>) {
    return result.checks.find((check) => check.id === 'source-remote-path');
  }

  function depsWithSourceProbe(result: { code: number; stdout?: string; stderr?: string }) {
    const { deps } = makeDeps();
    const commands: string[] = [];
    deps.connectToServer = (async () => ({
      execCommand: async (command: string) => {
        commands.push(command);
        if (command.includes('ls -A')) {
          return { stdout: '', stderr: '', ...result };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      dispose: () => {},
    })) as unknown as ValidateBackupDeps['connectToServer'];
    return { deps, commands };
  }

  test('source path check passes only when the SSH user can list it', async () => {
    const { deps, commands } = depsWithSourceProbe({ code: 0 });
    const result = await validateBackupConfig(s2sConfig(), deps);
    expect(sourcePathCheck(result)).toEqual({
      id: 'source-remote-path',
      label: 'Source path on server',
      status: 'pass',
      message: 'Readable by backup: /srv/data',
    });
    expect(commands.some((c) => c.startsWith('sh -lc ') && c.includes("'\\''/srv/data'\\''"))).toBe(true);
  });

  test('source path check reports a missing path', async () => {
    const { deps } = depsWithSourceProbe({ code: 2 });
    const result = await validateBackupConfig(s2sConfig(), deps);
    expect(sourcePathCheck(result)?.status).toBe('fail');
    expect(sourcePathCheck(result)?.message).toBe('Not found: /srv/data');
    expect(result.ok).toBe(false);
  });

  test('source path check fails an existing path the SSH user cannot read', async () => {
    const { deps } = depsWithSourceProbe({
      code: 3,
      stderr: "sh: cd: line 0: can't cd to /srv/data: Permission denied\n",
    });
    const result = await validateBackupConfig(s2sConfig(), deps);
    expect(sourcePathCheck(result)?.status).toBe('fail');
    expect(sourcePathCheck(result)?.message).toBe(
      "Not readable by SSH user backup: /srv/data (sh: cd: line 0: can't cd to /srv/data: Permission denied)"
    );
    expect(result.ok).toBe(false);
  });

  function s2sCheck(result: Awaited<ReturnType<typeof validateBackupConfig>>) {
    return result.checks.find((check) => check.id === 's2s-transfer');
  }

  test('passes with the destination host:port when the source can reach it', async () => {
    const { deps, probeCalls } = makeDeps();
    const result = await validateBackupConfig(s2sConfig(), deps);

    expect(s2sCheck(result)).toEqual({
      id: 's2s-transfer',
      label: 'Source → destination',
      status: 'pass',
      message: 'Direct transfer possible (10.0.0.2:2222)',
    });
    expect(probeCalls).toEqual([{ host: '10.0.0.2', port: 2222 }]);
    expect(result.ok).toBe(true);
  });

  test('warns with the exact relay reason when the TCP probe fails', async () => {
    const { deps } = makeDeps({
      probe: { ok: false, detail: 'Connection refused' },
    });
    const result = await validateBackupConfig(s2sConfig(), deps);

    const check = s2sCheck(result);
    expect(check?.status).toBe('warn');
    expect(check?.message).toBe(
      'Source cannot reach 10.0.0.2:2222; every run relays through this host (2× bandwidth, temp space on this host)'
    );
    // A warning is not a validation failure.
    expect(result.ok).toBe(true);
  });

  test('warns without probing when the source has no rsync', async () => {
    const { deps, probeCalls } = makeDeps({ rsyncAvailable: false });
    const result = await validateBackupConfig(s2sConfig(), deps);

    expect(probeCalls).toHaveLength(0);
    expect(s2sCheck(result)?.status).toBe('warn');
    expect(s2sCheck(result)?.message).toBe(
      'Source server has no rsync; every run relays through this host'
    );
  });

  test('warns without probing for encrypted path backups', async () => {
    const { deps, probeCalls } = makeDeps();
    const result = await validateBackupConfig(
      s2sConfig({ enableEncryption: true }),
      deps
    );

    expect(probeCalls).toHaveLength(0);
    expect(s2sCheck(result)?.status).toBe('warn');
    expect(s2sCheck(result)?.message).toBe(
      'Encrypted backups are relayed through this host'
    );
  });

  test('warns without probing for docker volume archives', async () => {
    const { deps, probeCalls } = makeDeps();
    const result = await validateBackupConfig(
      s2sConfig({ sourceType: 'docker_volume' }),
      deps
    );

    expect(probeCalls).toHaveLength(0);
    expect(s2sCheck(result)?.status).toBe('warn');
    expect(s2sCheck(result)?.message).toBe(
      'Docker volume archives are relayed through this host'
    );
  });
});


describe('validateBackupConfig - incremental dedup source', () => {
  function serverRow(id: string) {
    return {
      id,
      name: id,
      host: '10.0.0.1',
      port: 22,
      username: 'backup',
      authType: 'key',
      password: null,
      privateKey: null,
      sshKeyId: null,
      systemKeyPath: null,
    } as unknown as NonNullable<BackupConfigWithEndpoints['destinationServer']>;
  }

  function config(overrides: Partial<BackupConfigWithEndpoints> = {}): BackupConfigWithEndpoints {
    return baseConfig({
      sourceKind: 'server',
      destinationKind: 'server',
      sourceType: 'path',
      sourcePath: '/srv/data',
      destinationPath: '/srv/backups',
      server: serverRow('src'),
      destinationServer: serverRow('dst'),
      enableDedup: true,
      ...overrides,
    });
  }

  function depsWith(options: {
    sourceRsync: boolean;
    sourceScp: boolean;
    sourceProbeStdout: string;
  }) {
    const deps: ValidateBackupDeps = {
      testServerBackupCapabilities: (async (server: { id?: string }) => {
        const isSource = server.id === 'src';
        return {
          success: true,
          rsyncAvailable: isSource ? options.sourceRsync : true,
          scpAvailable: isSource ? options.sourceScp : true,
          dockerAvailable: true,
          message: 'ok',
        };
      }) as unknown as ValidateBackupDeps['testServerBackupCapabilities'],
      connectToServer: (async () => ({
        execCommand: async (command: string) => {
          if (command.includes('ls -A')) return { code: 0, stdout: '', stderr: '' };
          if (command.includes('find --version')) {
            return { code: 0, stdout: options.sourceProbeStdout, stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
        dispose: () => {},
      })) as unknown as ValidateBackupDeps['connectToServer'],
      probeSourceCanReachDest: (async () => ({ ok: true, detail: 'reachable' })) as unknown as ValidateBackupDeps['probeSourceCanReachDest'],
    };
    return deps;
  }

  const GNU_PROBE =
    '\n__LAZYBACKUP_SOURCE_IS_DIR__\nfind (GNU findutils) 4.9.0\n__LAZYBACKUP_VERSION_SPLIT__\ntar (GNU tar) 1.35\n';

  test('server dedup path passes with GNU find+tar even without rsync/scp on the source', async () => {
    const deps = depsWith({
      sourceRsync: false,
      sourceScp: false,
      sourceProbeStdout: GNU_PROBE,
    });
    const result = await validateBackupConfig(config(), deps);
    expect(result.ok).toBe(true);
    expect(result.checks.find((c) => c.id === 'source-ssh')?.status).toBe('pass');
    expect(result.checks.find((c) => c.id === 'source-incremental')).toMatchObject({
      status: 'pass',
    });
  });

  test('reports unavailable incremental mode as a warning when classic transfer works', async () => {
    const deps = depsWith({
      sourceRsync: true,
      sourceScp: true,
      sourceProbeStdout: '',
    });
    const result = await validateBackupConfig(config(), deps);
    expect(result.ok).toBe(true);
    const check = result.checks.find((c) => c.id === 'source-incremental');
    expect(check?.status).toBe('warn');
    expect(check?.message).toContain('runs fall back to full transfer');
  });
});


describe('validateBackupConfig preserveMetadata check', () => {
  async function withFakeLocalRsync<T>(
    versionOutput: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-validate-rsync-'));
    const previousPath = process.env.PATH;
    try {
      await fs.writeFile(
        path.join(dir, 'rsync'),
        `#!/bin/sh\necho '${versionOutput}'\n`,
        { mode: 0o755 }
      );
      process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ''}`;
      return await fn();
    } finally {
      process.env.PATH = previousPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  test('fails the check with an actionable message when local rsync lacks ACLs/xattrs', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-validate-preserve-'));
    const prev = process.env.BACKUP_STORAGE_PATH;
    process.env.BACKUP_STORAGE_PATH = tmp;
    try {
      const result = await withFakeLocalRsync(
        'rsync  version 3.0.9  protocol version 30\nCapabilities:\n  no ACLs, no xattrs',
        () =>
          validateBackupConfig(
            baseConfig({
              sourceKind: 'local',
              destinationKind: 'local',
              sourcePath: process.cwd(),
              destinationPath: path.join(tmp, 'dest'),
              preserveMetadata: true,
            })
          )
      );
      const check = result.checks.find((c) => c.id === 'preserve-metadata');
      expect(check?.status).toBe('fail');
      expect(check?.message).toContain('does not support ACLs and xattrs');
      expect(check?.message).toContain('preserveMetadata');
      expect(result.ok).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
      else process.env.BACKUP_STORAGE_PATH = prev;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test('passes when rsync reports ACLs and xattrs', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-validate-preserve-ok-'));
    const prev = process.env.BACKUP_STORAGE_PATH;
    process.env.BACKUP_STORAGE_PATH = tmp;
    try {
      const result = await withFakeLocalRsync(
        'rsync  version 3.2.8  protocol version 31\nCapabilities:\n  ACLs, xattrs',
        () =>
          validateBackupConfig(
            baseConfig({
              sourceKind: 'local',
              destinationKind: 'local',
              sourcePath: process.cwd(),
              destinationPath: path.join(tmp, 'dest'),
              preserveMetadata: true,
            })
          )
      );
      const check = result.checks.find((c) => c.id === 'preserve-metadata');
      expect(check?.status).toBe('pass');
    } finally {
      if (prev === undefined) delete process.env.BACKUP_STORAGE_PATH;
      else process.env.BACKUP_STORAGE_PATH = prev;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
