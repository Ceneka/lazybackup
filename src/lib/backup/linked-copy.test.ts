import { describe, expect, test } from 'bun:test';
import {
  buildLinkedCopyLogHeader,
  buildLinkedCopySnapshot,
  copyOfConfigIdChangeIssue,
  deriveLinkedCopySource,
  isDestinationNested,
  isSameDestination,
  linkedCopyParentIssue,
  linkedCopyParentIssueTitle,
  linkedCopyRuleIssues,
  LINKED_COPY_IMMUTABLE_MESSAGE,
  LINKED_COPY_INSTANCE_PARENT_MESSAGE,
  LINKED_COPY_NESTED_DESTINATION_MESSAGE,
  LINKED_COPY_NO_CHAIN_MESSAGE,
  LINKED_COPY_PEER_PARENT_MESSAGE,
  LINKED_COPY_SAME_DESTINATION_MESSAGE,
  LINKED_COPY_SCHEDULE,
  type LinkedCopyParentLike,
} from './linked-copy';
import { effectiveRestoreConfig, buildRestoreSnapshot, restoreDefaultsFromSnapshot } from './restore-snapshot';
import type { RestoreSnapshotConfigLike } from './restore-snapshot';
import { backupConfigSchema } from './schema';

const baseParent: LinkedCopyParentLike = {
  id: 'parent-1',
  name: 'Daily web',
  copyOfConfigId: null,
  destinationKind: 'local',
  destinationServerId: null,
  destinationS3ProfileId: null,
  destinationPeerId: null,
  destinationPath: '/backups/web',
};

const baseCopy = {
  destinationKind: 'local' as const,
  destinationServerId: null,
  destinationS3ProfileId: null,
  destinationPeerId: null,
  destinationPath: '/backups/web-second',
};

describe('linkedCopyRuleIssues', () => {
  test('accepts a local parent and a different destination', () => {
    expect(linkedCopyRuleIssues({ parent: baseParent, copy: baseCopy })).toEqual([]);
  });

  test('reports a missing parent', () => {
    const issues = linkedCopyRuleIssues({ parent: null, copy: baseCopy });
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toBe('Parent backup not found');
  });

  test('rejects chains (a copy cannot be a parent)', () => {
    const issues = linkedCopyRuleIssues({
      parent: { ...baseParent, copyOfConfigId: 'grandparent' },
      copy: baseCopy,
    });
    expect(issues.map((issue) => issue.message)).toContain(LINKED_COPY_NO_CHAIN_MESSAGE);
  });

  test('rejects a Bro Space peer parent', () => {
    const issues = linkedCopyRuleIssues({
      parent: {
        ...baseParent,
        destinationKind: 'peer',
        destinationPeerId: 'peer-1',
        destinationPath: 'folders/web',
      },
      copy: baseCopy,
    });
    expect(issues.map((issue) => issue.message)).toContain(
      LINKED_COPY_PEER_PARENT_MESSAGE
    );
  });

  test('rejects a password-only parent destination server', () => {
    const issues = linkedCopyRuleIssues({
      parent: {
        ...baseParent,
        destinationKind: 'server',
        destinationServerId: 'srv-1',
        destinationServerAuthType: 'password',
        destinationPath: '/backups/web',
      },
      copy: baseCopy,
    });
    expect(issues.some((issue) => issue.message.includes('SSH key'))).toBe(true);
  });

  test('rejects the parent destination (same endpoint, trailing slash ignored)', () => {
    const issues = linkedCopyRuleIssues({
      parent: baseParent,
      copy: { ...baseCopy, destinationPath: '/backups/web/' },
    });
    expect(issues.map((issue) => issue.message)).toContain(
      LINKED_COPY_SAME_DESTINATION_MESSAGE
    );
  });

  test('dot segments / duplicate slashes cannot bypass the same-destination rule', () => {
    for (const destinationPath of [
      '/backups/./web',
      '/backups//web',
      '/backups/other/../web',
      '/backups/web/.',
    ]) {
      expect(isSameDestination(baseParent, { ...baseCopy, destinationPath })).toBe(
        true
      );
      const issues = linkedCopyRuleIssues({
        parent: baseParent,
        copy: { ...baseCopy, destinationPath },
      });
      expect(issues.map((issue) => issue.message)).toContain(
        LINKED_COPY_SAME_DESTINATION_MESSAGE
      );
    }
  });

  test('rejects a copy nested inside the parent destination (or containing it)', () => {
    const inside = linkedCopyRuleIssues({
      parent: baseParent,
      copy: { ...baseCopy, destinationPath: '/backups/web/copy' },
    });
    expect(inside.map((issue) => issue.message)).toContain(
      LINKED_COPY_NESTED_DESTINATION_MESSAGE
    );

    const contains = linkedCopyRuleIssues({
      parent: baseParent,
      copy: { ...baseCopy, destinationPath: '/backups' },
    });
    expect(contains.map((issue) => issue.message)).toContain(
      LINKED_COPY_NESTED_DESTINATION_MESSAGE
    );

    // A sibling with a shared prefix is not nested.
    expect(isDestinationNested(baseParent, { ...baseCopy, destinationPath: '/backups/web2/copy' })).toBe(false);
  });

  test('nested prefixes are compared per endpoint (server/S3)', () => {
    const s3Parent: LinkedCopyParentLike = {
      ...baseParent,
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'web',
    };
    expect(
      isDestinationNested(s3Parent, {
        destinationKind: 's3',
        destinationServerId: null,
        destinationS3ProfileId: 's3-1',
        destinationPeerId: null,
        destinationPath: './web//copy',
      })
    ).toBe(true);
    expect(
      isDestinationNested(s3Parent, {
        destinationKind: 's3',
        destinationServerId: null,
        destinationS3ProfileId: 's3-2',
        destinationPeerId: null,
        destinationPath: 'web/copy',
      })
    ).toBe(false);
  });

  test('rejects LazyBackup instance parents on create, keeps existing copies editable', () => {
    const instanceParent = { ...baseParent, sourceType: 'lazybackup_instance' };
    const created = linkedCopyRuleIssues({
      parent: instanceParent,
      copy: baseCopy,
    });
    expect(created.map((issue) => issue.message)).toContain(
      LINKED_COPY_INSTANCE_PARENT_MESSAGE
    );
    expect(
      linkedCopyRuleIssues({ parent: instanceParent, copy: baseCopy, creating: false })
    ).toEqual([]);
  });

  test('same server + path is the same destination; another server is not', () => {
    const parent: LinkedCopyParentLike = {
      ...baseParent,
      destinationKind: 'server',
      destinationServerId: 'srv-1',
      destinationPath: '/backups/web',
    };
    expect(
      isSameDestination(parent, {
        destinationKind: 'server',
        destinationServerId: 'srv-1',
        destinationPath: '/backups/web',
        destinationS3ProfileId: null,
        destinationPeerId: null,
      })
    ).toBe(true);
    expect(
      isSameDestination(parent, {
        destinationKind: 'server',
        destinationServerId: 'srv-2',
        destinationPath: '/backups/web',
        destinationS3ProfileId: null,
        destinationPeerId: null,
      })
    ).toBe(false);
  });

  test('S3 prefixes and peer ids are compared per endpoint', () => {
    const parent: LinkedCopyParentLike = {
      ...baseParent,
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'web/',
    };
    expect(
      isSameDestination(parent, {
        destinationKind: 's3',
        destinationS3ProfileId: 's3-1',
        destinationPath: 'web',
      })
    ).toBe(true);
    expect(
      isSameDestination(parent, {
        destinationKind: 's3',
        destinationS3ProfileId: 's3-2',
        destinationPath: 'web',
      })
    ).toBe(false);
  });
});

describe('linked copy physical endpoint comparison', () => {
  test('compares S3 endpoint+bucket instead of profile ids when known', () => {
    const parent: LinkedCopyParentLike = {
      ...baseParent,
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationS3Profile: { endpoint: 'http://minio.lan:9000/', bucket: 'bucket' },
      destinationPath: 'web',
    };
    const samePhysical = {
      destinationKind: 's3' as const,
      destinationS3ProfileId: 's3-2',
      destinationS3Profile: { endpoint: 'http://minio.lan:9000', bucket: 'bucket' },
      destinationPath: 'web/',
    };
    expect(isSameDestination(parent, samePhysical)).toBe(true);
    expect(
      isDestinationNested(parent, { ...samePhysical, destinationPath: 'web/copy' })
    ).toBe(true);
    expect(
      isSameDestination(parent, {
        ...samePhysical,
        destinationS3Profile: { endpoint: 'http://minio.lan:9000', bucket: 'other' },
      })
    ).toBe(false);
    expect(
      isDestinationNested(parent, {
        ...samePhysical,
        destinationPath: 'web/copy',
        destinationS3Profile: { endpoint: 'http://other:9000', bucket: 'bucket' },
      })
    ).toBe(false);
  });

  test('compares server host+port (username only for relative paths) when known', () => {
    const parent: LinkedCopyParentLike = {
      ...baseParent,
      destinationKind: 'server',
      destinationServerId: 'srv-1',
      destinationServer: { host: 'Host.LAN', port: 2222, username: 'alice' },
      destinationPath: '/srv/web',
    };
    expect(
      isSameDestination(parent, {
        destinationKind: 'server',
        destinationServerId: 'srv-2',
        destinationServer: { host: 'host.lan', port: 2222, username: 'bob' },
        destinationPath: '/srv/web/',
      })
    ).toBe(true);

    const relativeParent: LinkedCopyParentLike = {
      ...parent,
      destinationPath: '~/web',
    };
    expect(
      isSameDestination(relativeParent, {
        destinationKind: 'server',
        destinationServerId: 'srv-2',
        destinationServer: { host: 'host.lan', port: 2222, username: 'bob' },
        destinationPath: '~/web',
      })
    ).toBe(false);
    expect(
      isSameDestination(relativeParent, {
        destinationKind: 'server',
        destinationServerId: 'srv-2',
        destinationServer: { host: 'host.lan', port: 2222, username: 'alice' },
        destinationPath: '~/web',
      })
    ).toBe(true);
  });
});

describe('linkedCopyParentIssue', () => {
  test('accepts a normal parent', () => {
    expect(linkedCopyParentIssue(baseParent)).toBeNull();
  });

  test('blocks a parent that is itself a copy', () => {
    const issue = linkedCopyParentIssue({
      ...baseParent,
      copyOfConfigId: 'grandparent',
    });
    expect(issue?.message).toBe(LINKED_COPY_NO_CHAIN_MESSAGE);
    expect(linkedCopyParentIssueTitle(issue)).toBe('That backup is already a copy');
  });

  test('blocks a Bro Space parent with a short reason for the UI', () => {
    const issue = linkedCopyParentIssue({
      ...baseParent,
      destinationKind: 'peer',
      destinationPeerId: 'peer-1',
      destinationPath: 'folders/web',
    });
    expect(issue?.message).toBe(LINKED_COPY_PEER_PARENT_MESSAGE);
    expect(linkedCopyParentIssueTitle(issue)).toBe(
      "Copies of Bro Space backups aren't supported yet"
    );
  });

  test('blocks an instance parent on create but keeps existing copies editable', () => {
    const parent = { ...baseParent, sourceType: 'lazybackup_instance' };
    expect(linkedCopyParentIssue(parent)?.message).toBe(
      LINKED_COPY_INSTANCE_PARENT_MESSAGE
    );
    expect(linkedCopyParentIssue(parent, { creating: false })).toBeNull();
  });

  test('blocks a password-auth parent destination server', () => {
    const issue = linkedCopyParentIssue({
      ...baseParent,
      destinationKind: 'server',
      destinationServerId: 'srv-1',
      destinationServerAuthType: 'password',
    });
    expect(issue?.message).toContain('SSH key');
    expect(linkedCopyParentIssueTitle(issue)).toBe(
      'Parent destination needs an SSH key'
    );
  });
});

describe('copyOfConfigIdChangeIssue', () => {
  test('allows keeping the same parent (or omitting it)', () => {
    expect(copyOfConfigIdChangeIssue('parent-1', 'parent-1')).toBeNull();
    expect(copyOfConfigIdChangeIssue('parent-1', undefined)).toBeNull();
    expect(copyOfConfigIdChangeIssue(null, undefined)).toBeNull();
    expect(copyOfConfigIdChangeIssue(null, null)).toBeNull();
  });

  test('rejects converting a backup into a copy, re-parenting, or clearing the parent', () => {
    expect(copyOfConfigIdChangeIssue(null, 'parent-1')?.message).toBe(
      LINKED_COPY_IMMUTABLE_MESSAGE
    );
    expect(copyOfConfigIdChangeIssue('parent-1', 'parent-2')?.message).toBe(
      LINKED_COPY_IMMUTABLE_MESSAGE
    );
    expect(copyOfConfigIdChangeIssue('parent-1', null)?.message).toBe(
      LINKED_COPY_IMMUTABLE_MESSAGE
    );
  });
});

describe('deriveLinkedCopySource', () => {
  test('local parent: the version folder is the source path', () => {
    expect(
      deriveLinkedCopySource(
        { destinationKind: 'local' },
        '/backups/web/2026-12-12_02-00-00'
      )
    ).toEqual({
      sourceKind: 'local',
      serverId: null,
      sourceS3ProfileId: null,
      sourcePath: '/backups/web/2026-12-12_02-00-00',
    });
  });

  test('server parent: keeps the destination server id', () => {
    expect(
      deriveLinkedCopySource(
        { destinationKind: 'server', destinationServerId: 'srv-1' },
        '/backups/web/2026-12-12_02-00-00'
      )
    ).toEqual({
      sourceKind: 'server',
      serverId: 'srv-1',
      sourceS3ProfileId: null,
      sourcePath: '/backups/web/2026-12-12_02-00-00',
    });
  });

  test('S3 parent: strips s3://bucket/ and keeps the profile + prefix', () => {
    expect(
      deriveLinkedCopySource(
        {
          destinationKind: 's3',
          destinationS3ProfileId: 's3-1',
        },
        's3://bucket/web/2026-12-12_02-00-00'
      )
    ).toEqual({
      sourceKind: 's3',
      serverId: null,
      sourceS3ProfileId: 's3-1',
      sourcePath: 'web/2026-12-12_02-00-00',
    });
  });

  test('non-versioned runs use the base destination path unchanged', () => {
    expect(
      deriveLinkedCopySource({ destinationKind: 'local' }, '/backups/web').sourcePath
    ).toBe('/backups/web');
  });
});

const parentDatabaseConfig: RestoreSnapshotConfigLike = {
  sourceKind: 'server',
  sourceType: 'database',
  serverId: 'srv-db',
  sourcePath: 'appdb',
  dbEngine: 'postgres',
  dbClient: 'native',
  dbHost: '10.0.0.5',
  dbPort: 5432,
  dbUser: 'app',
  destinationKind: 'local',
  destinationPath: '/backups/db',
  enableEncryption: true,
  enableVersioning: true,
};

const copyDatabaseConfig: RestoreSnapshotConfigLike = {
  // Copy rows store placeholders; the snapshot must NOT use these.
  sourceKind: 'local',
  sourceType: 'path',
  sourcePath: 'linked-copy',
  destinationKind: 's3',
  destinationS3ProfileId: 's3-offsite',
  destinationPath: 'offsite/db',
  enableEncryption: true,
  enableVersioning: true,
};

describe('buildLinkedCopySnapshot', () => {
  test('archive parent: restore target comes from the parent source, destination from the copy', () => {
    const parentSnapshot = buildRestoreSnapshot(parentDatabaseConfig, {
      capturedAt: new Date('2026-12-12T02:00:00.000Z'),
    });
    const snapshot = buildLinkedCopySnapshot({
      parentSnapshot,
      parentConfig: parentDatabaseConfig,
      copyConfig: copyDatabaseConfig,
      parentHistoryId: 'hist-parent',
      copyOfConfigId: 'cfg-parent',
      capturedAt: new Date('2026-12-12T02:05:00.000Z'),
    });

    expect(snapshot.sourceType).toBe('database');
    expect(snapshot.serverId).toBe('srv-db');
    expect(snapshot.sourcePath).toBe('appdb');
    expect(snapshot.dbEngine).toBe('postgres');
    expect(snapshot.dbName).toBe('appdb');
    expect(snapshot.dbHost).toBe('10.0.0.5');
    expect(snapshot.destinationKind).toBe('s3');
    expect(snapshot.destinationS3ProfileId).toBe('s3-offsite');
    expect(snapshot.destinationPath).toBe('offsite/db');
    expect(snapshot.copyOfConfigId).toBe('cfg-parent');
    expect(snapshot.parentHistoryId).toBe('hist-parent');
    expect(snapshot.enableDedup).toBe(false);

    const parentEffective = effectiveRestoreConfig(parentSnapshot, parentDatabaseConfig);
    const copyEffective = effectiveRestoreConfig(snapshot, copyDatabaseConfig);
    // Restoring the copy run targets the same original database/host.
    expect(copyEffective.sourceType).toBe(parentEffective.sourceType);
    expect(copyEffective.sourceKind).toBe(parentEffective.sourceKind);
    expect(copyEffective.serverId).toBe(parentEffective.serverId);
    expect(copyEffective.sourcePath).toBe(parentEffective.sourcePath);
    expect(copyEffective.dbEngine).toBe(parentEffective.dbEngine);
    expect(copyEffective.dbHost).toBe(parentEffective.dbHost);
    expect(copyEffective.dbPort).toBe(parentEffective.dbPort);
    expect(copyEffective.dbUser).toBe(parentEffective.dbUser);
    // …but pulls the artifact from the copy's destination.
    expect(copyEffective.destinationKind).toBe('s3');
    expect(copyEffective.destinationPath).toBe('offsite/db');

    // Restore defaults derived from the copy run point at the original database.
    const defaults = restoreDefaultsFromSnapshot(snapshot, copyDatabaseConfig);
    expect(defaults?.databaseName).toBe('appdb');
    expect(defaults?.targetServerId).toBe('srv-db');
    // The copy row stores placeholders for source fields: only the destination
    // is compared, so the user does not see a false "config changed" warning.
    expect(defaults?.configChangedSinceRun).toBe(false);
  });

  test('path parent: falls back to the parent live config when it has no snapshot', () => {
    const parentConfig: RestoreSnapshotConfigLike = {
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: '/srv/www',
      destinationKind: 'server',
      destinationServerId: 'srv-backup',
      destinationPath: '/backups/www',
      enableVersioning: false,
    };
    const copyConfig: RestoreSnapshotConfigLike = {
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: 'linked-copy',
      destinationKind: 'local',
      destinationPath: '/backups/www-copy',
    };

    const snapshot = buildLinkedCopySnapshot({
      parentSnapshot: null,
      parentConfig,
      copyConfig,
      parentHistoryId: 'hist-2',
      copyOfConfigId: 'cfg-2',
    });
    const copyEffective = effectiveRestoreConfig(snapshot, copyConfig);
    expect(copyEffective.sourceKind).toBe('local');
    expect(copyEffective.sourcePath).toBe('/srv/www');
    expect(copyEffective.sourceType).toBe('path');
    expect(copyEffective.destinationKind).toBe('local');
    expect(copyEffective.destinationPath).toBe('/backups/www-copy');

    const defaults = restoreDefaultsFromSnapshot(snapshot, copyConfig);
    expect(defaults?.targetPath).toBe('/srv/www');
    expect(defaults?.targetServerId).toBeNull();
    expect(defaults?.configChangedSinceRun).toBe(false);
  });

  test('volume parent: keeps the volume name for the restore target', () => {
    const parentConfig: RestoreSnapshotConfigLike = {
      sourceKind: 'server',
      sourceType: 'docker_volume',
      serverId: 'srv-app',
      sourcePath: 'app_data',
      destinationKind: 'local',
      destinationPath: '/backups/vol',
    };
    const snapshot = buildLinkedCopySnapshot({
      parentSnapshot: buildRestoreSnapshot(parentConfig),
      parentConfig,
      copyConfig: copyDatabaseConfig,
      parentHistoryId: 'hist-3',
      copyOfConfigId: 'cfg-3',
    });
    expect(snapshot.sourceType).toBe('docker_volume');
    expect(snapshot.volumeName).toBe('app_data');
    expect(snapshot.serverId).toBe('srv-app');
  });

  test('copy enableDedup is the copy destination flag, not the parent one', () => {
    const snapshot = buildLinkedCopySnapshot({
      parentSnapshot: null,
      parentConfig: { ...parentDatabaseConfig, enableDedup: true },
      copyConfig: { ...copyDatabaseConfig, enableDedup: false },
      parentHistoryId: 'hist-5',
      copyOfConfigId: 'cfg-5',
    });
    expect(snapshot.enableDedup).toBe(false);

    const snapshotCopyTrue = buildLinkedCopySnapshot({
      parentSnapshot: null,
      parentConfig: { ...parentDatabaseConfig, enableDedup: false },
      copyConfig: { ...copyDatabaseConfig, enableDedup: true },
      parentHistoryId: 'hist-6',
      copyOfConfigId: 'cfg-6',
    });
    expect(snapshotCopyTrue.enableDedup).toBe(true);

    // B3: encryption is a destination property too, so the copy's flag wins.
    const plainCopy = buildLinkedCopySnapshot({
      parentSnapshot: buildRestoreSnapshot({
        ...parentDatabaseConfig,
        enableEncryption: true,
      }),
      parentConfig: { ...parentDatabaseConfig, enableEncryption: true },
      copyConfig: { ...copyDatabaseConfig, enableEncryption: false },
      parentHistoryId: 'hist-7',
      copyOfConfigId: 'cfg-7',
    });
    expect(plainCopy.enableEncryption).toBe(false);
    const encryptedCopy = buildLinkedCopySnapshot({
      parentSnapshot: buildRestoreSnapshot({
        ...parentDatabaseConfig,
        enableEncryption: false,
      }),
      parentConfig: { ...parentDatabaseConfig, enableEncryption: false },
      copyConfig: { ...copyDatabaseConfig, enableEncryption: true },
      parentHistoryId: 'hist-8',
      copyOfConfigId: 'cfg-8',
    });
    expect(encryptedCopy.enableEncryption).toBe(true);
  });

  test('copy snapshots inherit preserveMetadata from the parent snapshot/config', () => {
    const snapshot = buildLinkedCopySnapshot({
      parentSnapshot: null,
      parentConfig: { ...parentDatabaseConfig, sourceType: 'path', preserveMetadata: true },
      copyConfig: {
        ...copyDatabaseConfig,
        sourceType: 'path',
        preserveMetadata: false,
      },
      parentHistoryId: 'hist-meta',
      copyOfConfigId: 'cfg-meta',
    });
    expect(snapshot.preserveMetadata).toBe(true);
  });

  test('the parent recipient fingerprint never carries over to the copy', () => {
    const parentSnapshot = {
      ...buildRestoreSnapshot({
        ...parentDatabaseConfig,
        enableEncryption: true,
      }),
      encryptionRecipientsHash: 'a'.repeat(64),
    };
    const plainCopy = buildLinkedCopySnapshot({
      parentSnapshot,
      parentConfig: { ...parentDatabaseConfig, enableEncryption: true },
      copyConfig: { ...copyDatabaseConfig, enableEncryption: false },
      parentHistoryId: 'hist-9',
      copyOfConfigId: 'cfg-9',
    });
    expect(plainCopy.enableEncryption).toBe(false);
    expect(plainCopy.encryptionRecipientsHash).toBeUndefined();
  });

  test('peer copy destinations force encryption in the snapshot', () => {
    const snapshot = buildLinkedCopySnapshot({
      parentSnapshot: null,
      parentConfig: parentDatabaseConfig,
      copyConfig: {
        ...copyDatabaseConfig,
        destinationKind: 'peer',
        destinationPeerId: 'peer-1',
        destinationS3ProfileId: null,
        destinationPath: 'db',
        enableEncryption: false,
      },
      parentHistoryId: 'hist-4',
      copyOfConfigId: 'cfg-4',
    });
    expect(snapshot.destinationKind).toBe('peer');
    expect(snapshot.enableEncryption).toBe(true);
  });
});

describe('backupConfigSchema linked copies', () => {
  test('a copy needs only name, parent, destination and retention fields', () => {
    const parsed = backupConfigSchema.parse({
      name: 'Offsite copy',
      copyOfConfigId: 'parent-1',
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'offsite/web',
      enableEncryption: true,
      deleteExtraneous: false,
      enabled: true,
      enableVersioning: false,
      enableFileRetention: true,
      retentionMaxAge: 30,
    });
    expect(parsed.copyOfConfigId).toBe('parent-1');
    expect(parsed.schedule).toBe(LINKED_COPY_SCHEDULE);
    expect(parsed.sourceKind).toBe('local');
    expect(parsed.sourceType).toBe('path');
    expect(parsed.sourcePath).toBe('linked-copy');
    expect(parsed.serverId).toBeNull();
    expect(parsed.preBackupCommands).toBeNull();
    expect(parsed.postBackupCommands).toBeNull();
    expect(parsed.onFailureCommands).toBeNull();
    expect(parsed.destinationKind).toBe('s3');
    expect(parsed.destinationS3ProfileId).toBe('s3-1');
    expect(parsed.enableEncryption).toBe(true);
  });

  test('a normal config still requires a schedule', () => {
    const result = backupConfigSchema.safeParse({
      name: 'Web',
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: '/srv/www',
      destinationKind: 'local',
      destinationPath: '/backups/web',
      enabled: true,
      enableEncryption: false,
      deleteExtraneous: false,
      enableVersioning: false,
      enableFileRetention: false,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some(
          (issue) => issue.path.join('.') === 'schedule'
        )
      ).toBe(true);
    }
  });
});

describe('linked copy log + schedule constants', () => {
  test('the log names the parent run', () => {
    const header = buildLinkedCopyLogHeader({
      parentConfigId: 'cfg-parent',
      parentName: 'Daily web',
      parentHistoryId: 'hist-9',
      parentArtifactPath: '/backups/web/2026-12-12_02-00-00',
    });
    expect(header).toContain('Linked copy of "Daily web" (run hist-9)');
    expect(header).toContain('/backups/web/2026-12-12_02-00-00');
  });

  test('the placeholder schedule is a valid 5-field cron', () => {
    expect(LINKED_COPY_SCHEDULE.split(' ')).toHaveLength(5);
  });
});
