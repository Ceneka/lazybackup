import { afterAll, beforeEach, afterEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { SshSession } from '@/lib/ssh/session';
import { useMigratedTestDb } from '@/lib/db/test-db';
import type { RetentionConfig } from './retention-apply';

const testDb = await useMigratedTestDb(mock);
afterAll(() => testDb.close());

const { applyDestinationRetention } = await import('./retention-apply');
const { beginRestoreTest, resetRestoreLocksForTests } = await import('./concurrent-run');

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-retention-apply-'));
});

afterEach(async () => {
  resetRestoreLocksForTests();
  await fs.rm(root, { recursive: true, force: true });
});

function baseConfig(
  overrides: Partial<RetentionConfig> & { destinationPath: string }
): RetentionConfig {
  return {
    id: 'cfg-retention',
    destinationKind: 'local',
    enableVersioning: false,
    enableFileRetention: false,
    destinationServer: null,
    destinationPeer: null,
    ...overrides,
  };
}

describe('applyDestinationRetention failure reporting', () => {
  test('local retention failure is logged as Retention failed, not thrown', async () => {
    const versionDir = path.join(root, 'backups', '2026-01-01_00-00-00');
    const config = baseConfig({
      destinationKind: 'local',
      destinationPath: `${root}/bad\npath`,
      enableFileRetention: true,
      retentionMaxAge: 1,
      retentionMaxAgeUnit: 'days',
      retentionMinKeep: 1,
    });

    const result = await applyDestinationRetention({
      config,
      localDestination: versionDir,
      artifactPath: versionDir,
    });

    expect(result.fileRetentionLog).toContain('Retention failed:');
    expect(result.fileRetentionLog).toContain('invalid characters');
  });

  test('SSH retention failure is logged as Retention failed, not thrown', async () => {
    const fakeSsh = {
      execCommand: async () => {
        throw new Error('SSH connection lost');
      },
    } as unknown as SshSession;
    const config = baseConfig({
      destinationKind: 'server',
      destinationPath: '/srv/backups',
      enableVersioning: true,
      versionRetentionMode: 'count',
      versionsToKeep: 1,
    });

    const result = await applyDestinationRetention({
      config,
      remoteDestination: '/srv/backups/2026-01-01_00-00-00',
      destSsh: fakeSsh,
      artifactPath: '/srv/backups/2026-01-01_00-00-00',
    });

    expect(result.fileRetentionLog).toContain('Retention failed:');
    expect(result.fileRetentionLog).toContain('SSH connection lost');
    expect(result.destSsh).toBe(fakeSsh);
  });

  test('S3 retention failure is logged as Retention failed, not thrown', async () => {
    const config = baseConfig({
      destinationKind: 's3',
      destinationPath: 'backups',
      enableVersioning: true,
      versionRetentionMode: 'count',
      versionsToKeep: 1,
    });

    const result = await applyDestinationRetention({
      config,
      s3DestProfile: {
        endpoint: 'http://127.0.0.1:9000',
        region: 'us-east-1',
        bucket: 'bucket',
        accessKeyId: 'access',
        secretAccessKey: 'secret',
        forcePathStyle: true,
        allowPrivateEndpoint: false,
      },
      s3DestinationPrefix: 'backups/2026-01-01_00-00-00',
      artifactPath: 's3://bucket/backups/2026-01-01_00-00-00',
    });

    expect(result.fileRetentionLog).toContain('Retention failed:');
  });
});

describe('applyDestinationRetention during a restore test', () => {
  test('skips retention and chunk GC while a test is active, then applies on the next run', async () => {
    const base = path.join(root, 'backups');
    const oldVersion = path.join(base, '2026-01-01_00-00-00');
    const newVersion = path.join(base, '2026-01-02_00-00-00');
    await fs.mkdir(oldVersion, { recursive: true });
    await fs.mkdir(newVersion, { recursive: true });
    await fs.writeFile(path.join(oldVersion, 'old.txt'), 'old');
    await fs.writeFile(path.join(newVersion, 'new.txt'), 'new');
    const config = baseConfig({
      id: 'cfg-restore-test-retention',
      destinationKind: 'local',
      destinationPath: base,
      enableVersioning: true,
      versionRetentionMode: 'count',
      versionsToKeep: 1,
    });
    const release = await beginRestoreTest(config.id, 'test-1');
    try {
      const skipped = await applyDestinationRetention({
        config,
        localDestination: newVersion,
        artifactPath: newVersion,
      });
      expect(skipped.fileRetentionLog).toBe(
        'Retention skipped: a restore test is reading this backup; the next run applies it'
      );
      expect(await fs.readdir(base)).toEqual(
        expect.arrayContaining(['2026-01-01_00-00-00', '2026-01-02_00-00-00'])
      );
    } finally {
      release();
    }
    const applied = await applyDestinationRetention({
      config,
      localDestination: newVersion,
      artifactPath: newVersion,
    });
    expect(applied.fileRetentionLog).not.toContain('Retention skipped');
    expect(await fs.readdir(base)).toEqual(['2026-01-02_00-00-00']);
  });
});
