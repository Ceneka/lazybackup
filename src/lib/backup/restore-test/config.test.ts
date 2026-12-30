import { describe, expect, test } from 'bun:test';
import {
  backupConfigSchema,
  backupConfigUpdateSchema,
} from '@/lib/backup/schema';
import {
  buildBackupConfigUpdate,
  type BackupConfigRow,
} from '@/lib/backup/config-update';
import { formDataToPayload, type BackupFormData } from '@/lib/backup/form-payload';
import { buildConfigExport } from '@/lib/settings/export-config';
import {
  RESTORE_TEST_IMAGE_DENIED,
  assertCanSetRestoreTestImage,
  restoreTestImageChangeRequiresRemoteExec,
} from '@/lib/auth/permissions';

function baseConfig() {
  return {
    name: 'DB',
    sourceKind: 'local',
    sourceType: 'database',
    sourcePath: 'app',
    destinationKind: 'local',
    destinationPath: '/backups/db',
    schedule: '0 2 * * *',
    enabled: true,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    dbEngine: 'postgres',
    dbClient: 'native',
    dbUser: 'postgres',
    restoreTestIntervalDays: 7,
    restoreTestImage: 'postgis/postgis:16-3.4',
  };
}

function existingConfig(overrides: Partial<BackupConfigRow> = {}): BackupConfigRow {
  return {
    id: 'cfg1',
    name: 'DB',
    sourceKind: 'local',
    serverId: null,
    sourceS3ProfileId: null,
    sourceGitRepoId: null,
    destinationKind: 'local',
    destinationServerId: null,
    destinationS3ProfileId: null,
    destinationPeerId: null,
    copyOfConfigId: null,
    sourceType: 'database',
    sourcePath: 'app',
    destinationPath: '/backups/db',
    schedule: '0 2 * * *',
    excludePatterns: null,
    preBackupCommands: null,
    postBackupCommands: null,
    onFailureCommands: null,
    dbEngine: 'postgres',
    dbClient: 'native',
    dbContainer: null,
    dbHost: null,
    dbPort: null,
    dbUser: 'postgres',
    dbPassword: null,
    instanceBackupPassphrase: null,
    enabled: true,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    bandwidthLimitKbps: null,
    runTimeoutMinutes: null,
    restoreTestIntervalDays: 7,
    restoreTestImage: 'postgres:16',
    enableVersioning: false,
    versionsToKeep: 5,
    versionRetentionMode: 'count',
    gfsKeepDaily: 7,
    gfsKeepWeekly: 4,
    gfsKeepMonthly: 12,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMaxAgeUnit: 'days',
    retentionMinKeep: 5,
    lastValidatedAt: null,
    lastValidationOk: null,
    lastValidationChecks: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

describe('restore test config schema', () => {
  test('accepts interval and image, rejects injection and out-of-range values', () => {
    const parsed = backupConfigSchema.parse(baseConfig());
    expect(parsed.restoreTestIntervalDays).toBe(7);
    expect(parsed.restoreTestImage).toBe('postgis/postgis:16-3.4');

    const cleared = backupConfigSchema.parse({
      ...baseConfig(),
      restoreTestIntervalDays: null,
      restoreTestImage: '   ',
    });
    expect(cleared.restoreTestIntervalDays).toBeNull();
    expect(cleared.restoreTestImage).toBeNull();

    for (const restoreTestImage of ['postgres:16; rm -rf /', '--privileged', 'a b']) {
      expect(
        backupConfigSchema.safeParse({ ...baseConfig(), restoreTestImage }).success
      ).toBe(false);
    }
    expect(
      backupConfigSchema.safeParse({ ...baseConfig(), restoreTestIntervalDays: 366 }).success
    ).toBe(false);
    expect(
      backupConfigSchema.safeParse({ ...baseConfig(), restoreTestIntervalDays: -1 }).success
    ).toBe(false);
  });

  test('rejects scheduling a restore test for Bro Space peer destinations (create and partial PUT)', () => {
    const peer = {
      ...baseConfig(),
      destinationKind: 'peer',
      destinationPeerId: 'peer-1',
      restoreTestIntervalDays: 7,
    };
    const rejected = backupConfigSchema.safeParse(peer);
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      expect(rejected.error.issues[0]?.path).toEqual(['restoreTestIntervalDays']);
      expect(rejected.error.issues[0]?.message).toContain('Bro Space peer');
    }
    expect(
      backupConfigSchema.safeParse({ ...peer, restoreTestIntervalDays: null }).success
    ).toBe(true);

    const existingPeer = existingConfig({
      destinationKind: 'peer',
      destinationPeerId: 'peer-1',
      restoreTestIntervalDays: null,
    });
    const partial = buildBackupConfigUpdate(
      existingPeer,
      backupConfigUpdateSchema.parse({ name: 'Renamed peer' })
    );
    expect(partial.update).not.toHaveProperty('restoreTestIntervalDays');
    expect(() =>
      buildBackupConfigUpdate(
        existingPeer,
        backupConfigUpdateSchema.parse({ restoreTestIntervalDays: 7 })
      )
    ).toThrow(/Bro Space peer/);

    const scheduledLocal = existingConfig();
    expect(() =>
      buildBackupConfigUpdate(
        scheduledLocal,
        backupConfigUpdateSchema.parse({
          destinationKind: 'peer',
          destinationPeerId: 'peer-1',
        })
      )
    ).toThrow(/Bro Space peer/);
    expect(
      buildBackupConfigUpdate(
        scheduledLocal,
        backupConfigUpdateSchema.parse({ name: 'Still local' })
      ).candidate.restoreTestIntervalDays
    ).toBe(7);
  });

  test('PUT merge keeps omitted values, clears null, and updates values', () => {
    const existing = existingConfig();
    const kept = buildBackupConfigUpdate(
      existing,
      backupConfigUpdateSchema.parse({ name: 'Renamed' })
    );
    expect(kept.update).not.toHaveProperty('restoreTestIntervalDays');
    expect(kept.update).not.toHaveProperty('restoreTestImage');
    expect(kept.candidate.restoreTestIntervalDays).toBe(7);
    expect(kept.candidate.restoreTestImage).toBe('postgres:16');

    const cleared = buildBackupConfigUpdate(
      existing,
      backupConfigUpdateSchema.parse({
        restoreTestIntervalDays: null,
        restoreTestImage: null,
      })
    );
    expect(cleared.update.restoreTestIntervalDays).toBeNull();
    expect(cleared.update.restoreTestImage).toBeNull();

    const changed = buildBackupConfigUpdate(
      existing,
      backupConfigUpdateSchema.parse({
        restoreTestIntervalDays: 30,
        restoreTestImage: 'mysql:8.0',
      })
    );
    expect(changed.update.restoreTestIntervalDays).toBe(30);
    expect(changed.update.restoreTestImage).toBe('mysql:8.0');
  });

  test('changing restoreTestImage via Bearer requires remote_exec; clearing does not', () => {
    expect(restoreTestImageChangeRequiresRemoteExec('postgres:16', null)).toBe(true);
    expect(restoreTestImageChangeRequiresRemoteExec('postgres:16', 'postgres:16')).toBe(false);
    expect(restoreTestImageChangeRequiresRemoteExec(null, 'postgres:16')).toBe(false);
    expect(restoreTestImageChangeRequiresRemoteExec(undefined, 'postgres:16')).toBe(false);

    const bearer = { authorized: true, via: 'bearer' as const, apiToken: { permissions: [] } };
    const exec = {
      authorized: true,
      via: 'bearer' as const,
      apiToken: { permissions: ['remote_exec' as const] },
    };
    expect(() => assertCanSetRestoreTestImage(bearer, 'postgres:16', null)).toThrow(
      RESTORE_TEST_IMAGE_DENIED
    );
    expect(() => assertCanSetRestoreTestImage(bearer, null, 'postgres:16')).not.toThrow();
    expect(() => assertCanSetRestoreTestImage(bearer, 'postgres:16', 'postgres:16')).not.toThrow();
    expect(() => assertCanSetRestoreTestImage(exec, 'postgres:16', null)).not.toThrow();
  });

  test('form payload carries the fields and clone/export include them', () => {
    const form = {
      name: 'DB',
      sourceKind: 'local',
      serverId: '',
      sourceS3ProfileId: '',
      sourceGitRepoId: '',
      destinationKind: 'local',
      destinationServerId: '',
      destinationS3ProfileId: '',
      destinationPeerId: '',
      sourceType: 'database',
      sourcePath: 'app',
      destinationPath: '/backups/db',
      schedule: '0 2 * * *',
      excludePatterns: '',
      includePaths: '',
      preBackupCommands: '',
      postBackupCommands: '',
      onFailureCommands: '',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbContainer: '',
      dbHost: '127.0.0.1',
      dbPort: '',
      dbUser: 'postgres',
      dbPassword: '',
      instanceBackupPassphrase: '',
      enabled: true,
      enableEncryption: false,
      enableDedup: false,
      deleteExtraneous: false,
      bandwidthLimitMbps: '',
      runTimeoutMinutes: '',
      restoreTestIntervalDays: '14',
      restoreTestImage: ' postgres:16 ',
      enableVersioning: false,
      versionsToKeep: 5,
      versionRetentionMode: 'count',
      gfsKeepDaily: 7,
      gfsKeepWeekly: 4,
      gfsKeepMonthly: 12,
      enableFileRetention: false,
      retentionMaxAge: 30,
      retentionMaxAgeUnit: 'days',
      retentionMinKeep: 5,
    } satisfies BackupFormData;
    const payload = formDataToPayload(form);
    expect(payload.restoreTestIntervalDays).toBe(14);
    expect(payload.restoreTestImage).toBe('postgres:16');
    expect(
      formDataToPayload({ ...form, destinationKind: 'peer', destinationPeerId: 'peer-1' })
        .restoreTestIntervalDays
    ).toBeNull();
    expect(
      formDataToPayload({ ...form, restoreTestIntervalDays: '', restoreTestImage: '' })
    ).toMatchObject({ restoreTestIntervalDays: null, restoreTestImage: null });

    const exported = buildConfigExport({
      servers: [],
      sshKeys: [],
      s3Profiles: [],
      settings: [],
      backupConfigs: [existingConfig()],
    });
    expect(exported.backupConfigs[0]?.restoreTestIntervalDays).toBe(7);
    expect(exported.backupConfigs[0]?.restoreTestImage).toBe('postgres:16');
  });
});
