import { beforeEach, afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { SshSession } from '@/lib/ssh/session';
import { applyDestinationRetention, type RetentionConfig } from './retention-apply';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-retention-apply-'));
});

afterEach(async () => {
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
