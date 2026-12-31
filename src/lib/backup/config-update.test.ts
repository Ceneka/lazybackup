import { describe, expect, test } from 'bun:test';
import {
  buildBackupConfigUpdate,
  type BackupConfigRow,
} from './config-update';
import { backupConfigUpdateSchema } from './schema';

function makeExisting(overrides: Partial<BackupConfigRow> = {}): BackupConfigRow {
  return {
    id: 'cfg1',
    name: 'Test',
    sourceKind: 'server',
    serverId: 'srv1',
    sourceS3ProfileId: null,
    sourceGitRepoId: null,
    destinationKind: 'local',
    destinationServerId: null,
    destinationS3ProfileId: null,
    destinationPeerId: null,
    sourceType: 'path',
    sourcePath: '/var/www',
    destinationPath: '/backups/test',
    schedule: '0 0 * * *',
    excludePatterns: '*.log',
    includePaths: null,
    preBackupCommands: 'echo before',
    postBackupCommands: 'echo after',
    onFailureCommands: 'echo failed',
    dbEngine: null,
    dbClient: null,
    dbContainer: null,
    dbHost: null,
    dbPort: null,
    dbUser: null,
    dbPassword: null,
    instanceBackupPassphrase: null,
    enabled: true,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    preserveMetadata: false,
    bandwidthLimitKbps: null,
    runTimeoutMinutes: null,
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

function update(
  existing: BackupConfigRow,
  body: unknown
): ReturnType<typeof buildBackupConfigUpdate> {
  return buildBackupConfigUpdate(existing, backupConfigUpdateSchema.parse(body));
}

describe('buildBackupConfigUpdate omitted fields', () => {
  test('keeps stored booleans and numbers when the body omits them', () => {
    const existing = makeExisting({
      enabled: false,
      deleteExtraneous: true,
      enableVersioning: true,
      versionsToKeep: 9,
      retentionMaxAge: 90,
      retentionMinKeep: 12,
    });

    const { candidate, update: patch } = update(existing, { name: 'Renamed' });

    expect(patch.name).toBe('Renamed');
    expect(patch).not.toHaveProperty('enabled');
    expect(patch).not.toHaveProperty('deleteExtraneous');
    expect(patch).not.toHaveProperty('enableVersioning');
    expect(patch).not.toHaveProperty('versionsToKeep');
    expect(patch).not.toHaveProperty('retentionMaxAge');
    expect(patch).not.toHaveProperty('retentionMinKeep');
    expect(candidate.enabled).toBe(false);
    expect(candidate.deleteExtraneous).toBe(true);
    expect(candidate.enableVersioning).toBe(true);
    expect(candidate.versionsToKeep).toBe(9);
  });

  test('keeps stored exclude patterns and commands when omitted', () => {
    const existing = makeExisting({
      excludePatterns: '*.log',
      preBackupCommands: 'echo before',
      postBackupCommands: 'echo after',
      onFailureCommands: 'echo failed',
    });
    const { update: patch } = update(existing, { enabled: false });
    expect(patch).not.toHaveProperty('excludePatterns');
    expect(patch).not.toHaveProperty('preBackupCommands');
    expect(patch).not.toHaveProperty('postBackupCommands');
    expect(patch).not.toHaveProperty('onFailureCommands');
    expect(patch).not.toHaveProperty('bandwidthLimitKbps');
  });
});

describe('buildBackupConfigUpdate explicit fields', () => {
  test('null clears nullable columns', () => {
    const existing = makeExisting({
      excludePatterns: '*.log',
      preBackupCommands: 'echo before',
      versionsToKeep: 9,
      retentionMaxAge: 90,
      retentionMaxAgeUnit: 'months',
      retentionMinKeep: 12,
    });

    const { update: patch } = update(existing, {
      excludePatterns: null,
      preBackupCommands: null,
      postBackupCommands: null,
      onFailureCommands: null,
      versionsToKeep: null,
      retentionMaxAge: null,
      retentionMaxAgeUnit: null,
      retentionMinKeep: null,
    });

    expect(patch.excludePatterns).toBeNull();
    expect(patch.preBackupCommands).toBeNull();
    expect(patch.postBackupCommands).toBeNull();
    expect(patch.onFailureCommands).toBeNull();
    expect(patch.versionsToKeep).toBeNull();
    expect(patch.retentionMaxAge).toBeNull();
    expect(patch.retentionMaxAgeUnit).toBeNull();
    expect(patch.retentionMinKeep).toBeNull();
  });

  test('includePaths merges, normalizes, clears and is cleared on source type switch', () => {
    const existing = makeExisting({ includePaths: 'public' });
    expect(update(existing, { name: 'Renamed' }).update).not.toHaveProperty('includePaths');
    expect(update(existing, { includePaths: null }).update.includePaths).toBeNull();
    expect(update(existing, { includePaths: '/var/www/a//b/' }).update.includePaths).toBe('a/b');
    expect(
      update(existing, { sourceType: 'docker_volume', sourcePath: 'vol' }).update.includePaths
    ).toBeNull();
    expect(
      update(existing, { sourceKind: 's3', sourceS3ProfileId: 's3p1', includePaths: null }).update
        .includePaths
    ).toBeNull();
    expect(() =>
      update(existing, { sourceKind: 's3', sourceS3ProfileId: 's3p1' })
    ).toThrow();
  });

  test('bandwidth limit merges like other nullable numbers', () => {
    const existing = makeExisting({ bandwidthLimitKbps: 2048 });

    expect(update(existing, { name: 'Renamed' }).update.bandwidthLimitKbps).toBeUndefined();
    expect(update(existing, { bandwidthLimitKbps: 2560 }).update.bandwidthLimitKbps).toBe(2560);
    expect(update(existing, { bandwidthLimitKbps: null }).update.bandwidthLimitKbps).toBeNull();
    expect(update(existing, { bandwidthLimitKbps: '' }).update.bandwidthLimitKbps).toBeNull();
  });

  test('run time limit merges, clears, and validates its range', () => {
    const existing = makeExisting({ runTimeoutMinutes: 60 });

    expect(update(existing, { name: 'Renamed' }).update.runTimeoutMinutes).toBeUndefined();
    expect(update(existing, { runTimeoutMinutes: 90 }).update.runTimeoutMinutes).toBe(90);
    expect(update(existing, { runTimeoutMinutes: null }).update.runTimeoutMinutes).toBeNull();
    expect(update(existing, { runTimeoutMinutes: '' }).update.runTimeoutMinutes).toBeNull();

    expect(() => update(existing, { runTimeoutMinutes: 0 })).toThrow();
    expect(() => update(existing, { runTimeoutMinutes: -5 })).toThrow();
    expect(() => update(existing, { runTimeoutMinutes: 10081 })).toThrow();
    expect(() => update(existing, { runTimeoutMinutes: 1.5 })).toThrow();
  });

  test('null resets NOT NULL booleans to their documented defaults', () => {
    const existing = makeExisting({
      enabled: false,
      deleteExtraneous: true,
      enableDedup: true,
      enableVersioning: true,
    });

    const { update: patch } = update(existing, {
      enabled: null,
      deleteExtraneous: null,
      enableDedup: null,
      enableVersioning: null,
    });

    expect(patch.enabled).toBe(true);
    expect(patch.deleteExtraneous).toBe(false);
    expect(patch.enableDedup).toBe(false);
    expect(patch.enableVersioning).toBe(false);
  });

  test('enableDedup is preserved on partial updates and written explicitly', () => {
    const existing = makeExisting({ enableDedup: true });
    const partial = update(existing, { name: 'Renamed' });
    expect(partial.update).not.toHaveProperty('enableDedup');
    expect(partial.candidate.enableDedup).toBe(true);
    expect(update(existing, { enableDedup: false }).update.enableDedup).toBe(false);
  });

  test('B4 enabling dedup forces deleteExtraneous off and disabling keeps it off', () => {
    const existing = makeExisting({
      sourceKind: 'local',
      serverId: null,
      deleteExtraneous: true,
      enableDedup: false,
    });
    const enabled = update(existing, { enableDedup: true });
    expect(enabled.update.enableDedup).toBe(true);
    expect(enabled.update.deleteExtraneous).toBe(false);
    expect(enabled.candidate.deleteExtraneous).toBe(false);

    const stored = { ...existing, enableDedup: true, deleteExtraneous: false };
    const disabled = update(stored, { enableDedup: false });
    expect(disabled.update.enableDedup).toBe(false);
    expect(disabled.update.deleteExtraneous).toBe(false);
    expect(disabled.candidate.deleteExtraneous).toBe(false);
  });

  test('B2 merged PUT validates server/S3 dedup paths against the merged config', () => {
    const serverExisting = makeExisting({
      destinationKind: 'server',
      destinationServerId: 'srv1',
      destinationPath: '/backups//web',
      enableDedup: false,
    });
    expect(() => update(serverExisting, { enableDedup: true })).toThrow(
      /normalized destination path/i
    );

    const dedupServer = makeExisting({
      destinationKind: 'server',
      destinationServerId: 'srv1',
      destinationPath: '/backups/web/',
      enableDedup: true,
    });
    expect(() =>
      update(dedupServer, { destinationPath: '/backups/./web' })
    ).toThrow(/normalized destination path/i);
    expect(
      update(dedupServer, { destinationPath: '/backups/web2' }).candidate
        .destinationPath
    ).toBe('/backups/web2');

    const s3Existing = makeExisting({
      destinationKind: 's3',
      destinationS3ProfileId: 's3p1',
      destinationPath: 'prod/./db',
      enableDedup: false,
    });
    expect(() => update(s3Existing, { enableDedup: true })).toThrow(
      /normalized destination path/i
    );
  });

  test('values are written', () => {
    const existing = makeExisting({ enabled: true });

    const { update: patch } = update(existing, {
      enabled: false,
      versionsToKeep: 12,
      preBackupCommands: 'echo next',
      postBackupCommands: 'echo next after',
      onFailureCommands: 'echo next failed',
      excludePatterns: 'node_modules',
      retentionMaxAgeUnit: 'months',
    });

    expect(patch.enabled).toBe(false);
    expect(patch.versionsToKeep).toBe(12);
    expect(patch.preBackupCommands).toBe('echo next');
    expect(patch.postBackupCommands).toBe('echo next after');
    expect(patch.onFailureCommands).toBe('echo next failed');
    expect(patch.excludePatterns).toBe('node_modules');
    expect(patch.retentionMaxAgeUnit).toBe('months');
  });

  test('rejects an invalid cron only when schedule is part of the update', () => {
    const existing = makeExisting();
    expect(() => update(existing, { schedule: '99 * * * *' })).toThrow();
    expect(() => update(existing, { name: 'No schedule change' })).not.toThrow();
  });
});

describe('buildBackupConfigUpdate type changes', () => {
  const databaseExisting = makeExisting({
    sourceKind: 'local',
    serverId: null,
    sourceType: 'database',
    sourcePath: 'appdb',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: '127.0.0.1',
    dbPort: 5432,
    dbUser: 'app',
    dbPassword: 'db-secret',
  });

  test('keeps the stored database password on a same-type update', () => {
    const { update: patch } = update(databaseExisting, { name: 'Renamed' });
    expect(patch.dbPassword).toBe('db-secret');
    expect(patch.instanceBackupPassphrase).toBeNull();
  });

  test('keeps the stored password when the field is blank', () => {
    const { update: patch } = update(databaseExisting, { dbPassword: '   ' });
    expect(patch.dbPassword).toBe('db-secret');
  });

  test('clears the database password and db fields when leaving database', () => {
    const { update: patch } = update(databaseExisting, {
      sourceType: 'path',
      sourceKind: 'local',
      sourcePath: '/var/www',
    });

    expect(patch.sourceType).toBe('path');
    expect(patch.dbEngine).toBeNull();
    expect(patch.dbClient).toBeNull();
    expect(patch.dbContainer).toBeNull();
    expect(patch.dbHost).toBeNull();
    expect(patch.dbPort).toBeNull();
    expect(patch.dbUser).toBeNull();
    expect(patch.dbPassword).toBeNull();
  });

  test('clears an instance passphrase when leaving instance', () => {
    const existing = makeExisting({
      sourceKind: 'local',
      serverId: null,
      sourceType: 'lazybackup_instance',
      sourcePath: 'lazybackup-instance',
      instanceBackupPassphrase: 'passphrase-123',
    });

    const { update: patch } = update(existing, {
      sourceType: 'path',
      sourcePath: '/var/www',
    });

    expect(patch.instanceBackupPassphrase).toBeNull();
  });

  test('keeps an instance passphrase when omitted on a same-type update', () => {
    const existing = makeExisting({
      sourceKind: 'local',
      serverId: null,
      sourceType: 'lazybackup_instance',
      sourcePath: 'lazybackup-instance',
      instanceBackupPassphrase: 'passphrase-123',
    });

    const { update: patch } = update(existing, { name: 'Renamed' });
    expect(patch.instanceBackupPassphrase).toBe('passphrase-123');
  });

  test('a stored instance passphrase satisfies a destination change to a server', () => {
    const existing = makeExisting({
      sourceKind: 'local',
      serverId: null,
      sourceType: 'lazybackup_instance',
      sourcePath: 'lazybackup-instance',
      instanceBackupPassphrase: 'passphrase-123',
    });

    const { candidate, update: patch } = update(existing, {
      destinationKind: 'server',
      destinationServerId: 'srv2',
      destinationPath: '/srv/backups/lb',
    });
    expect(patch.instanceBackupPassphrase).toBe('passphrase-123');
    expect(candidate.destinationKind).toBe('server');
  });

  test('changing an instance backup to a non-local destination without a passphrase fails', () => {
    const existing = makeExisting({
      sourceKind: 'local',
      serverId: null,
      sourceType: 'lazybackup_instance',
      sourcePath: 'lazybackup-instance',
      instanceBackupPassphrase: null,
    });

    expect(() =>
      update(existing, {
        destinationKind: 's3',
        destinationS3ProfileId: 's3p1',
        destinationPath: 'backups/lb',
      })
    ).toThrow(/archive passphrase/);
  });

  test('clears a dangling peer id when the destination kind changes', () => {
    const existing = makeExisting({
      destinationKind: 'peer',
      destinationPeerId: 'peer1',
      enableEncryption: true,
    });

    const { update: patch } = update(existing, { destinationKind: 'local' });
    expect(patch.destinationKind).toBe('local');
    expect(patch.destinationPeerId).toBeNull();
  });

  test('clears stale ids when the source kind changes', () => {
    const { update: patch } = update(makeExisting(), { sourceKind: 'local' });
    expect(patch.sourceKind).toBe('local');
    expect(patch.serverId).toBeNull();
    expect(patch.sourceS3ProfileId).toBeNull();
    expect(patch.sourceGitRepoId).toBeNull();
  });
});

describe('buildBackupConfigUpdate source leftovers', () => {
  function existingWithLeftovers() {
    return makeExisting({
      excludePatterns: '*.log',
      preBackupCommands: 'echo before',
      postBackupCommands: 'echo after',
      onFailureCommands: 'echo failed',
      allowEmptySource: true,
    });
  }

  test('an unrelated edit keeps stored commands, excludes and allowEmptySource', () => {
    const { update: patch } = update(existingWithLeftovers(), { name: 'Renamed' });
    expect(patch).not.toHaveProperty('preBackupCommands');
    expect(patch).not.toHaveProperty('postBackupCommands');
    expect(patch).not.toHaveProperty('onFailureCommands');
    expect(patch).not.toHaveProperty('excludePatterns');
    expect(patch).not.toHaveProperty('allowEmptySource');
  });

  test('switching to an S3 source clears commands but keeps path-only fields', () => {
    const { update: patch } = update(existingWithLeftovers(), {
      sourceKind: 's3',
      sourceS3ProfileId: 's3p1',
      sourcePath: 'prefix/data',
    });
    expect(patch.preBackupCommands).toBeNull();
    expect(patch.postBackupCommands).toBeNull();
    expect(patch.onFailureCommands).toBeNull();
    expect(patch).not.toHaveProperty('excludePatterns');
    expect(patch).not.toHaveProperty('allowEmptySource');
  });

  test('switching to database clears exclude patterns but keeps commands and allowEmptySource', () => {
    const { candidate, update: patch } = update(existingWithLeftovers(), {
      sourceKind: 'local',
      serverId: null,
      sourceType: 'database',
      sourcePath: 'appdb',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'app',
    });
    expect(patch.excludePatterns).toBeNull();
    expect(patch).not.toHaveProperty('preBackupCommands');
    expect(patch).not.toHaveProperty('postBackupCommands');
    expect(patch).not.toHaveProperty('onFailureCommands');
    expect(patch).not.toHaveProperty('allowEmptySource');
    expect(candidate.allowEmptySource).toBe(true);
  });

  test('switching to an instance source clears every leftover', () => {
    const { update: patch } = update(existingWithLeftovers(), {
      sourceKind: 'local',
      serverId: null,
      sourceType: 'lazybackup_instance',
      sourcePath: 'lazybackup-instance',
    });
    expect(patch.preBackupCommands).toBeNull();
    expect(patch.postBackupCommands).toBeNull();
    expect(patch.onFailureCommands).toBeNull();
    expect(patch.excludePatterns).toBeNull();
    expect(patch.allowEmptySource).toBe(false);
  });

  test('switching to Git clears every leftover', () => {
    const { update: patch } = update(existingWithLeftovers(), {
      sourceKind: 'git',
      sourceGitRepoId: 'git1',
      sourceType: 'git_repo',
      sourcePath: 'git-mirror',
    });
    expect(patch.preBackupCommands).toBeNull();
    expect(patch.postBackupCommands).toBeNull();
    expect(patch.onFailureCommands).toBeNull();
    expect(patch.excludePatterns).toBeNull();
    expect(patch.allowEmptySource).toBe(false);
  });

  test('switching to a Docker volume keeps commands and excludes', () => {
    const { candidate, update: patch } = update(existingWithLeftovers(), {
      sourceType: 'docker_volume',
      sourcePath: 'appdata',
    });
    expect(patch).not.toHaveProperty('preBackupCommands');
    expect(patch).not.toHaveProperty('postBackupCommands');
    expect(patch).not.toHaveProperty('onFailureCommands');
    expect(patch).not.toHaveProperty('excludePatterns');
    expect(patch).not.toHaveProperty('allowEmptySource');
    expect(candidate.allowEmptySource).toBe(true);
  });
});

describe('buildBackupConfigUpdate smart retention', () => {
  test('omitted retention fields keep the stored mode and slots', () => {
    const existing = makeExisting({
      enableVersioning: true,
      versionRetentionMode: 'gfs',
      gfsKeepDaily: 14,
      gfsKeepWeekly: 8,
      gfsKeepMonthly: 24,
    });

    const { update: patch, candidate } = update(existing, { name: 'Renamed' });
    expect(patch).not.toHaveProperty('versionRetentionMode');
    expect(patch).not.toHaveProperty('gfsKeepDaily');
    expect(candidate.versionRetentionMode).toBe('gfs');
    expect(candidate.gfsKeepDaily).toBe(14);
  });

  test('switching back to count keeps the stored smart slots unused', () => {
    const existing = makeExisting({
      enableVersioning: true,
      versionRetentionMode: 'gfs',
      gfsKeepDaily: 14,
      gfsKeepWeekly: 8,
      gfsKeepMonthly: 24,
    });

    const { update: patch, candidate } = update(existing, {
      versionRetentionMode: 'count',
      versionsToKeep: 5,
    });
    expect(patch.versionRetentionMode).toBe('count');
    expect(candidate.versionRetentionMode).toBe('count');
    // The GFS numbers survive a mode switch, so toggling back is lossless.
    expect(candidate.gfsKeepDaily).toBe(14);
    expect(candidate.gfsKeepWeekly).toBe(8);
    expect(candidate.gfsKeepMonthly).toBe(24);
  });

  test('a legacy row without stored slots must set them when switching to gfs', () => {
    const existing = makeExisting({
      gfsKeepDaily: null,
      gfsKeepWeekly: null,
      gfsKeepMonthly: null,
    });
    expect(() => update(existing, { versionRetentionMode: 'gfs' })).toThrow();

    const { candidate } = update(existing, {
      versionRetentionMode: 'gfs',
      gfsKeepDaily: 7,
      gfsKeepWeekly: 4,
      gfsKeepMonthly: 12,
    });
    expect(candidate.versionRetentionMode).toBe('gfs');
    expect(candidate.gfsKeepDaily).toBe(7);
  });
});


describe('preserveMetadata merge validation', () => {
  test('omitted keeps stored, null resets to false, value sets it', () => {
    const existing = makeExisting({
      sourceKind: 'local',
      serverId: null,
      preserveMetadata: true,
    });
    const kept = update(existing, { name: 'Renamed' });
    expect(kept.update).not.toHaveProperty('preserveMetadata');
    expect(kept.candidate.preserveMetadata).toBe(true);

    const cleared = update(existing, { preserveMetadata: null });
    expect(cleared.update.preserveMetadata).toBe(false);
    expect(cleared.candidate.preserveMetadata).toBe(false);

    const falseExisting = base(false);
    const set = update(falseExisting, { preserveMetadata: true });
    expect(set.update.preserveMetadata).toBe(true);
  });

  test('a partial PUT that enables dedup while preserveMetadata is stored is rejected', () => {
    const existing = makeExisting({
      sourceKind: 'local',
      serverId: null,
      preserveMetadata: true,
    });
    expect(() => update(existing, { enableDedup: true })).toThrow(
      /preserveMetadata cannot be combined with deduplicated storage/i
    );
    // Clearing it in the same request succeeds.
    expect(
      update(existing, { enableDedup: true, preserveMetadata: null }).candidate
        .preserveMetadata
    ).toBe(false);
  });

  test('a partial PUT that enables encryption while preserveMetadata is stored is rejected', () => {
    const existing = makeExisting({
      sourceKind: 'local',
      serverId: null,
      preserveMetadata: true,
    });
    expect(() => update(existing, { enableEncryption: true })).toThrow(
      /preserveMetadata cannot be combined with encryption/i
    );
  });

  test('rejects preserveMetadata on non-path or non-local/server configs', () => {
    expect(() =>
      update(
        makeExisting({ sourceType: 'database', sourcePath: 'appdb', dbEngine: 'postgres', dbClient: 'native', dbUser: 'app' }),
        { preserveMetadata: true }
      )
    ).toThrow(/only supported for path backups/i);
    expect(() =>
      update(makeExisting({ sourceKind: 'local', serverId: null }), {
        destinationKind: 's3',
        destinationS3ProfileId: 's3p1',
        destinationPath: 'prefix/x',
        preserveMetadata: true,
      })
    ).toThrow(/local or SSH server destination/i);
  });
});

function base(existingTrue: boolean): BackupConfigRow {
  return makeExisting({
    sourceKind: 'local',
    serverId: null,
    destinationKind: 'local',
    destinationServerId: null,
    preserveMetadata: existingTrue,
  });
}
