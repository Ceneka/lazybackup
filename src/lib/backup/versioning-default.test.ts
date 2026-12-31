import { describe, expect, test } from 'bun:test';
import {
  VERSIONING_OFF_WARNING,
  defaultEnableVersioning,
  versioningCost,
  versioningCostHint,
} from './versioning-default';
import {
  backupConfigSchema,
  backupConfigUpdateSchema,
  retentionPolicySchema,
} from './schema';
import {
  cloneToFormData,
  defaultCreateFormData,
  defaultInstanceBackupFormData,
  defaultLinkedCopyFormData,
  recipeFormData,
} from '@/components/backup-config-form';

const createBase = {
  name: 'Test',
  sourceKind: 'server' as const,
  serverId: 'srv1',
  sourceType: 'path' as const,
  sourcePath: '/srv/app',
  destinationKind: 'local' as const,
  destinationPath: '/backups/test',
  schedule: '0 2 * * *',
};

describe('defaultEnableVersioning', () => {
  test('is on by default', () => {
    expect(defaultEnableVersioning({ destinationKind: 'local' })).toBe(true);
    expect(defaultEnableVersioning({ destinationKind: 's3' })).toBe(true);
  });

  test('is off for an explicit exact mirror or file retention', () => {
    expect(
      defaultEnableVersioning({ destinationKind: 'local', deleteExtraneous: true })
    ).toBe(false);
    expect(
      defaultEnableVersioning({ destinationKind: 'server', enableFileRetention: true })
    ).toBe(false);
  });

  test('is on for Bro Space peers unless file retention was asked for', () => {
    expect(
      defaultEnableVersioning({ destinationKind: 'peer', deleteExtraneous: true })
    ).toBe(true);
    expect(
      defaultEnableVersioning({ destinationKind: 'peer', enableFileRetention: true })
    ).toBe(false);
  });

  test('a peer create with file retention and no versioning flag stays valid', () => {
    const parsed = backupConfigSchema.parse({
      name: 'Peer with file retention',
      sourceKind: 'local',
      sourcePath: '/data',
      destinationKind: 'peer',
      destinationPeerId: 'peer1',
      destinationPath: 'peer-files',
      schedule: '0 2 * * *',
      enableFileRetention: true,
    });
    expect(parsed.enableVersioning).toBe(false);
  });
});

describe('versioningCost', () => {
  const base = {
    sourceType: 'path',
    sourceKind: 'local',
    destinationKind: 'local',
    enableDedup: false,
    enableEncryption: false,
  };

  test('hard-linked folders on this host or SSH', () => {
    expect(versioningCost(base)).toBe('hard-linked');
    expect(versioningCost({ ...base, sourceKind: 'server', destinationKind: 'server' })).toBe(
      'hard-linked'
    );
    expect(versioningCostHint(base)).toMatch(/hard-linked/i);
  });

  test('dedup stores only changes', () => {
    expect(versioningCost({ ...base, enableDedup: true })).toBe('dedup');
    expect(versioningCostHint({ ...base, enableDedup: true })).toMatch(/changes/i);
  });

  test('plain or encrypted archives without dedup are full copies', () => {
    expect(versioningCost({ ...base, sourceType: 'database' })).toBe('full-copy');
    expect(versioningCost({ ...base, enableEncryption: true })).toBe('full-copy');
    expect(versioningCost({ ...base, destinationKind: 's3' })).toBe('full-copy');
    expect(versioningCost({ ...base, sourceKind: 's3' })).toBe('full-copy');
    expect(versioningCostHint({ ...base, sourceType: 'docker_volume' })).toMatch(
      /full copy/i
    );
  });
});

describe('backupConfigSchema versioning defaults', () => {
  test('new backups keep 7 versions by default', () => {
    const parsed = backupConfigSchema.parse(createBase);
    expect(parsed.enableVersioning).toBe(true);
    expect(parsed.versionsToKeep).toBe(7);
  });

  test('an explicit value always wins', () => {
    const parsed = backupConfigSchema.parse({
      ...createBase,
      enableVersioning: false,
      versionsToKeep: 3,
    });
    expect(parsed.enableVersioning).toBe(false);
    expect(parsed.versionsToKeep).toBe(3);
  });

  test('contradicting options turn versioning off when omitted', () => {
    const mirror = backupConfigSchema.parse({
      ...createBase,
      deleteExtraneous: true,
    });
    expect(mirror.enableVersioning).toBe(false);
    expect(mirror.deleteExtraneous).toBe(true);

    const fileRetention = backupConfigSchema.parse({
      ...createBase,
      enableFileRetention: true,
    });
    expect(fileRetention.enableVersioning).toBe(false);
    expect(fileRetention.enableFileRetention).toBe(true);
  });

  test('explicit versioning with file retention is still rejected', () => {
    const result = backupConfigSchema.safeParse({
      ...createBase,
      enableVersioning: true,
      enableFileRetention: true,
    });
    expect(result.success).toBe(false);
  });

  test('peer destinations default to versioning even when omitted', () => {
    const peer = backupConfigSchema.parse({
      ...createBase,
      destinationKind: 'peer',
      destinationPeerId: 'peer1',
      destinationPath: 'test',
    });
    expect(peer.enableVersioning).toBe(true);

    const explicitOff = backupConfigSchema.parse({
      ...createBase,
      destinationKind: 'peer',
      destinationPeerId: 'peer1',
      destinationPath: 'test',
      enableVersioning: false,
    });
    expect(explicitOff.enableVersioning).toBe(false);
  });

  test('linked copies use the same default rule', () => {
    const plain = backupConfigSchema.parse({
      name: 'Copy',
      copyOfConfigId: 'parent',
      destinationKind: 'local',
      destinationPath: '/backups/copy',
    });
    expect(plain.enableVersioning).toBe(true);
    expect(plain.versionsToKeep).toBe(7);

    const mirror = backupConfigSchema.parse({
      name: 'Mirror copy',
      copyOfConfigId: 'parent',
      destinationKind: 'local',
      destinationPath: '/backups/copy',
      deleteExtraneous: true,
    });
    expect(mirror.enableVersioning).toBe(false);

    const peer = backupConfigSchema.parse({
      name: 'Peer copy',
      copyOfConfigId: 'parent',
      destinationKind: 'peer',
      destinationPeerId: 'peer1',
      destinationPath: 'copy',
    });
    expect(peer.enableVersioning).toBe(true);
  });

  test('update schema leaves omitted fields out and keeps stored values', () => {
    const patch = backupConfigUpdateSchema.parse({ name: 'Renamed' });
    expect(patch).not.toHaveProperty('enableVersioning');
    expect(patch).not.toHaveProperty('versionsToKeep');

    const candidate = backupConfigSchema.parse({
      ...createBase,
      enableVersioning: false,
      versionsToKeep: 2,
      ...patch,
    });
    expect(candidate.enableVersioning).toBe(false);
    expect(candidate.versionsToKeep).toBe(2);
  });

  test('retention preview schema keeps its stored-value defaults for omitted values', () => {
    const policy = retentionPolicySchema.parse({});
    expect(policy.enableVersioning).toBe(false);
    expect(policy.versionsToKeep).toBe(5);
  });
});

describe('form retention defaults', () => {
  test('from scratch keeps 7 versions with versioning on', () => {
    const data = defaultCreateFormData();
    expect(data.enableVersioning).toBe(true);
    expect(data.versionsToKeep).toBe(7);
    expect(VERSIONING_OFF_WARNING).toBe(
      'Each run replaces the last one. You will have only one restore point.'
    );
  });

  test('recipes keep versioning on and have no harmful source presets', () => {
    for (const recipe of [
      'server-path-local',
      'volume-local',
      'database-local',
      'path-s3',
      'bro-peer',
      'instance',
    ] as const) {
      const data = recipeFormData(recipe);
      expect(data.enableVersioning).toBe(true);
      expect(data.versionsToKeep).toBe(7);
    }
    const database = recipeFormData('database-local');
    expect(database.sourceKind).toBe('server');
    expect(database.sourcePath).toBe('');
    expect(database.dbClient).toBe('docker');
    expect(recipeFormData('server-path-local').sourcePath).toBe('');
    expect(recipeFormData('path-s3').sourcePath).toBe('');
  });

  test('instance recipe keeps a local destination so the warning shows', () => {
    const data = defaultInstanceBackupFormData();
    expect(data.destinationPath).toBe('/backups/_lazybackup');
    expect(data.enableVersioning).toBe(true);
  });

  test('clone keeps the source value and linked copy inherits the parent', () => {
    const oldBackup = {
      id: 'b1',
      name: 'Old',
      sourceKind: 'local' as const,
      destinationKind: 'local' as const,
      sourceType: 'path' as const,
      sourcePath: '/srv/old',
      destinationPath: '/backups/old',
      schedule: '0 2 * * *',
      enabled: true,
      enableEncryption: false,
      enableDedup: false,
      deleteExtraneous: false,
      enableVersioning: false,
      versionsToKeep: 2,
      enableFileRetention: false,
    };
    // Only the fields used by the pure form mappers are needed here.
    const cloned = cloneToFormData(oldBackup as never);
    expect(cloned.enableVersioning).toBe(false);
    expect(cloned.versionsToKeep).toBe(2);

    const copy = defaultLinkedCopyFormData(oldBackup as never);
    expect(copy.enableVersioning).toBe(false);
    expect(copy.versionsToKeep).toBe(2);
  });
});
