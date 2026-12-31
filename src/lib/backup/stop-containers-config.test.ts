import { describe, expect, test } from 'bun:test';
import { backupConfigSchema, backupConfigUpdateSchema } from './schema';
import { buildBackupConfigUpdate } from './config-update';
import type { BackupConfigRow } from './config-update';

const base = {
  name: 'Stop containers',
  sourceKind: 'local' as const,
  sourceType: 'path' as const,
  sourcePath: '/srv/app',
  destinationKind: 'local' as const,
  destinationPath: '/backups/app',
  schedule: '0 2 * * *',
  enabled: true,
  enableEncryption: false,
  enableDedup: false,
  deleteExtraneous: false,
  preserveMetadata: false,
  allowEmptySource: false,
  stopVolumeContainers: false,
  enableVersioning: true,
  enableFileRetention: false,
};

describe('backup config stop container fields', () => {
  test('normalizes container names and keeps them for path/volume local or server', () => {
    const path = backupConfigSchema.parse({
      ...base,
      stopContainers: [' app ', 'app', 'db', ''],
      stopVolumeContainers: true,
    });
    expect(path.stopContainers).toEqual(['app', 'db']);
    // stopVolumeContainers only applies to docker volumes.
    expect(path.stopVolumeContainers).toBe(false);

    const volume = backupConfigSchema.parse({
      ...base,
      sourceKind: 'server',
      serverId: 'srv1',
      sourceType: 'docker_volume',
      sourcePath: 'appdata',
      stopContainers: ['app'],
      stopVolumeContainers: true,
    });
    expect(volume.stopContainers).toEqual(['app']);
    expect(volume.stopVolumeContainers).toBe(true);
  });

  test('empty list becomes null', () => {
    const parsed = backupConfigSchema.parse({ ...base, stopContainers: ['  '] });
    expect(parsed.stopContainers).toBeNull();
  });

  test('rejects invalid Docker container names', () => {
    const result = backupConfigSchema.safeParse({
      ...base,
      stopContainers: ['bad/name'],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.path.join('.') === 'stopContainers')).toBe(
        true
      );
    }
  });

  test('clears both fields for other source types and linked copies', () => {
    const database = backupConfigSchema.parse({
      ...base,
      sourceType: 'database',
      sourcePath: 'appdb',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'app',
      stopContainers: ['app'],
      stopVolumeContainers: true,
    });
    expect(database.stopContainers).toBeNull();
    expect(database.stopVolumeContainers).toBe(false);

    const s3 = backupConfigSchema.parse({
      ...base,
      sourceKind: 's3',
      sourceS3ProfileId: 's3p1',
      stopContainers: ['app'],
    });
    expect(s3.stopContainers).toBeNull();

    const copy = backupConfigSchema.parse({
      ...base,
      copyOfConfigId: 'parent',
      stopContainers: ['app'],
      stopVolumeContainers: true,
    });
    expect(copy.stopContainers).toBeNull();
    expect(copy.stopVolumeContainers).toBe(false);
  });

  test('partial update keeps stored value, null clears and false resets', () => {
    const existing = {
      ...backupConfigSchema.parse({
        ...base,
        sourceType: 'docker_volume',
        sourcePath: 'appdata',
        stopContainers: ['app'],
        stopVolumeContainers: true,
      }),
      id: 'cfg1',
      createdAt: new Date(),
      updatedAt: new Date(),
      lastValidatedAt: null,
      lastValidationOk: null,
      lastValidationChecks: null,
      serverId: null,
      sourceS3ProfileId: null,
      sourceGitRepoId: null,
      destinationServerId: null,
      destinationS3ProfileId: null,
      destinationPeerId: null,
      copyOfConfigId: null,
      excludePatterns: null,
      includePaths: null,
      preBackupCommands: null,
      postBackupCommands: null,
      onFailureCommands: null,
      dbEngine: null,
      dbClient: null,
      dbContainer: null,
      dbHost: null,
      dbPort: null,
      dbUser: null,
      dbPassword: null,
      instanceBackupPassphrase: null,
      bandwidthLimitKbps: null,
      runTimeoutMinutes: null,
      restoreTestIntervalDays: null,
      restoreTestImage: null,
      versionsToKeep: 7,
      versionRetentionMode: 'count',
      gfsKeepDaily: 7,
      gfsKeepWeekly: 4,
      gfsKeepMonthly: 12,
      retentionMaxAge: 30,
      retentionMaxAgeUnit: 'days',
      retentionMinKeep: 5,
    } as unknown as BackupConfigRow;

    const kept = buildBackupConfigUpdate(
      existing,
      backupConfigUpdateSchema.parse({ name: 'Renamed' })
    );
    expect(kept.update.stopContainers).toBeUndefined();
    expect(kept.candidate.stopContainers).toEqual(['app']);
    expect(kept.candidate.stopVolumeContainers).toBe(true);

    const cleared = buildBackupConfigUpdate(
      existing,
      backupConfigUpdateSchema.parse({ stopContainers: null, stopVolumeContainers: null })
    );
    expect(cleared.candidate.stopContainers).toBeNull();
    expect(cleared.candidate.stopVolumeContainers).toBe(false);
    expect(cleared.update.stopVolumeContainers).toBe(false);
  });
});
