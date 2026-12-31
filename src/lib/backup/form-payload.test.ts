import { describe, expect, test } from 'bun:test';
import { formDataToPayload, type BackupFormData } from './form-payload';

function makeFormData(overrides: Partial<BackupFormData> = {}): BackupFormData {
  return {
    name: 'Local copy',
    sourceKind: 'local',
    serverId: '',
    sourceS3ProfileId: '',
    sourceGitRepoId: '',
    destinationKind: 'local',
    destinationServerId: '',
    destinationS3ProfileId: '',
    destinationPeerId: '',
    sourceType: 'path',
    sourcePath: '/tmp/src',
    destinationPath: '/tmp/dst',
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
    dbUser: '',
    dbPassword: '',
    instanceBackupPassphrase: '',
    enabled: true,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    preserveMetadata: false,
    allowEmptySource: false,
    stopContainers: [],
    stopVolumeContainers: false,
    bandwidthLimitMbps: '',
    runTimeoutMinutes: '',
    restoreTestIntervalDays: '',
    restoreTestImage: '',
    successPingUrl: '',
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
    ...overrides,
  };
}

describe('formDataToPayload preBackupCommands', () => {
  test('empty string becomes null so the PUT clears the stored value', () => {
    const payload = formDataToPayload(makeFormData({ preBackupCommands: '' }));
    expect(payload.preBackupCommands).toBeNull();
    expect(JSON.stringify(payload)).toContain('"preBackupCommands":null');
  });

  test('whitespace-only becomes null', () => {
    const payload = formDataToPayload(makeFormData({ preBackupCommands: ' \n\t ' }));
    expect(payload.preBackupCommands).toBeNull();
  });

  test('trims surrounding whitespace and keeps inner newlines', () => {
    const commands = '  echo "before"\n/opt/app/stop.sh  \n';
    const payload = formDataToPayload(makeFormData({ preBackupCommands: commands }));
    expect(payload.preBackupCommands).toBe('echo "before"\n/opt/app/stop.sh');
  });

  test('is omitted for S3 and Git sources, cleared for instance backups', () => {
    const value = 'echo hi';
    expect(
      formDataToPayload(
        makeFormData({ sourceKind: 's3', sourceS3ProfileId: 's3p1', preBackupCommands: value })
      ).preBackupCommands
    ).toBeUndefined();
    expect(
      formDataToPayload(
        makeFormData({ sourceKind: 'git', sourceGitRepoId: 'repo1', preBackupCommands: value })
      ).preBackupCommands
    ).toBeUndefined();
    expect(
      formDataToPayload(
        makeFormData({ sourceType: 'lazybackup_instance', preBackupCommands: value })
      ).preBackupCommands
    ).toBeNull();
  });
});

describe('formDataToPayload post-backup / on-failure commands', () => {
  test('empty becomes null so the PUT clears the stored value', () => {
    const payload = formDataToPayload(
      makeFormData({ postBackupCommands: '  ', onFailureCommands: '' })
    );
    expect(payload.postBackupCommands).toBeNull();
    expect(payload.onFailureCommands).toBeNull();
  });

  test('trims and keeps inner newlines', () => {
    const payload = formDataToPayload(
      makeFormData({
        postBackupCommands: '  docker restart app  \n',
        onFailureCommands: '  /opt/notify.sh\n',
      })
    );
    expect(payload.postBackupCommands).toBe('docker restart app');
    expect(payload.onFailureCommands).toBe('/opt/notify.sh');
  });

  test('is omitted for S3 and Git sources, cleared for instance backups', () => {
    const value = 'echo hi';
    for (const field of ['postBackupCommands', 'onFailureCommands'] as const) {
      expect(
        formDataToPayload(
          makeFormData({ sourceKind: 's3', sourceS3ProfileId: 's3p1', [field]: value })
        )[field]
      ).toBeUndefined();
      expect(
        formDataToPayload(
          makeFormData({ sourceKind: 'git', sourceGitRepoId: 'repo1', [field]: value })
        )[field]
      ).toBeUndefined();
      expect(
        formDataToPayload(
          makeFormData({ sourceType: 'lazybackup_instance', [field]: value })
        )[field]
      ).toBeNull();
    }
  });

  test('is null for linked copies (their commands are never run)', () => {
    const payload = formDataToPayload(
      makeFormData({
        postBackupCommands: 'echo post',
        onFailureCommands: 'echo fail',
      }),
      'parent-1'
    );
    expect(payload.postBackupCommands).toBeNull();
    expect(payload.onFailureCommands).toBeNull();
  });
});

describe('formDataToPayload bandwidth limit', () => {
  test('converts MB/s to KiB/s and empty means unlimited', () => {
    expect(formDataToPayload(makeFormData({ bandwidthLimitMbps: '2.5' })).bandwidthLimitKbps).toBe(
      2560
    );
    expect(formDataToPayload(makeFormData({ bandwidthLimitMbps: '' })).bandwidthLimitKbps).toBeNull();
    expect(formDataToPayload(makeFormData({ bandwidthLimitMbps: '0' })).bandwidthLimitKbps).toBeNull();
  });
});

describe('formDataToPayload run time limit', () => {
  test('sends minutes as a number and empty means no limit', () => {
    expect(formDataToPayload(makeFormData({ runTimeoutMinutes: '90' })).runTimeoutMinutes).toBe(90);
    expect(formDataToPayload(makeFormData({ runTimeoutMinutes: '' })).runTimeoutMinutes).toBeNull();
    expect(formDataToPayload(makeFormData({ runTimeoutMinutes: '  ' })).runTimeoutMinutes).toBeNull();
  });
});

describe('formDataToPayload linked copies', () => {
  test('forwards bandwidth and smart-retention fields with the parent id', () => {
    const payload = formDataToPayload(
      makeFormData({
        name: 'Offsite copy',
        destinationPath: '/backups/copy',
        bandwidthLimitMbps: '1.5',
        enableVersioning: true,
        versionRetentionMode: 'gfs',
        gfsKeepDaily: 3,
        gfsKeepWeekly: 2,
        gfsKeepMonthly: 1,
      }),
      'parent-1'
    );

    expect(payload).toMatchObject({
      copyOfConfigId: 'parent-1',
      name: 'Offsite copy',
      destinationPath: '/backups/copy',
      sourcePath: 'linked-copy',
      bandwidthLimitKbps: 1536,
      enableVersioning: true,
      versionRetentionMode: 'gfs',
      gfsKeepDaily: 3,
      gfsKeepWeekly: 2,
      gfsKeepMonthly: 1,
    });
  });
});

describe('formDataToPayload excludePatterns', () => {
  test('empty string becomes null so the PUT clears the stored value', () => {
    const payload = formDataToPayload(makeFormData({ excludePatterns: '' }));
    expect(payload.excludePatterns).toBeNull();
    expect(JSON.stringify(payload)).toContain('"excludePatterns":null');
  });

  test('whitespace-only becomes null', () => {
    const payload = formDataToPayload(makeFormData({ excludePatterns: '  \n ' }));
    expect(payload.excludePatterns).toBeNull();
  });

  test('trims surrounding whitespace and keeps inner newlines', () => {
    const patterns = '  *.log\nnode_modules\n.cache  ';
    const payload = formDataToPayload(makeFormData({ excludePatterns: patterns }));
    expect(payload.excludePatterns).toBe('*.log\nnode_modules\n.cache');
  });

  test('is omitted for database sources and cleared for instance/Git sources', () => {
    const value = '*.log';
    expect(
      formDataToPayload(makeFormData({ sourceType: 'database', excludePatterns: value }))
        .excludePatterns
    ).toBeUndefined();
    expect(
      formDataToPayload(makeFormData({ sourceType: 'lazybackup_instance', excludePatterns: value }))
        .excludePatterns
    ).toBeNull();
    expect(
      formDataToPayload(makeFormData({ sourceType: 'git_repo', excludePatterns: value }))
        .excludePatterns
    ).toBeNull();
  });
});

describe('formDataToPayload includePaths', () => {
  test('empty becomes null so the PUT clears the stored value', () => {
    const payload = formDataToPayload(makeFormData({ includePaths: '' }));
    expect(payload.includePaths).toBeNull();
    expect(JSON.stringify(payload)).toContain('"includePaths":null');
    expect(formDataToPayload(makeFormData({ includePaths: '  \n ' })).includePaths).toBeNull();
  });

  test('trims surrounding whitespace and keeps inner newlines', () => {
    const payload = formDataToPayload(
      makeFormData({ includePaths: '  public\n./a/b/  ' })
    );
    expect(payload.includePaths).toBe('public\n./a/b/');
  });

  test('is null for S3, non-path source types and linked copies', () => {
    const value = 'public';
    expect(
      formDataToPayload(
        makeFormData({ sourceKind: 's3', sourceS3ProfileId: 's3p1', includePaths: value })
      ).includePaths
    ).toBeNull();
    expect(
      formDataToPayload(
        makeFormData({ sourceType: 'database', includePaths: value })
      ).includePaths
    ).toBeNull();
    expect(
      formDataToPayload(
        makeFormData({ sourceType: 'lazybackup_instance', includePaths: value })
      ).includePaths
    ).toBeNull();
    expect(
      formDataToPayload(makeFormData({ includePaths: value }), 'parent-1').includePaths
    ).toBeNull();
  });
});

describe('formDataToPayload instance passphrase', () => {
  test('blank with a stored passphrase is omitted so PUT keeps it', () => {
    const payload = formDataToPayload(
      makeFormData({
        sourceType: 'lazybackup_instance',
        instanceBackupPassphrase: '   ',
        hasInstanceBackupPassphrase: true,
      })
    );
    expect(payload.instanceBackupPassphrase).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain('instanceBackupPassphrase');
  });

  test('blank without a stored passphrase sends null', () => {
    const payload = formDataToPayload(
      makeFormData({ sourceType: 'lazybackup_instance', instanceBackupPassphrase: '' })
    );
    expect(payload.instanceBackupPassphrase).toBeNull();
  });

  test('a non-empty passphrase is sent as-is', () => {
    const payload = formDataToPayload(
      makeFormData({
        sourceType: 'lazybackup_instance',
        instanceBackupPassphrase: '  secret-pass-12  ',
      })
    );
    expect(payload.instanceBackupPassphrase).toBe('  secret-pass-12  ');
  });
});

describe('formDataToPayload other fields', () => {
  test('does not alter unrelated payload fields', () => {
    const data = makeFormData({
      name: 'Web data',
      destinationPath: '/backups/web',
      sourcePath: '/var/www',
      schedule: '30 3 * * *',
      enabled: false,
      versionsToKeep: 12,
    });
    const payload = formDataToPayload(data);

    expect(payload.name).toBe('Web data');
    expect(payload.destinationPath).toBe('/backups/web');
    expect(payload.sourcePath).toBe('/var/www');
    expect(payload.schedule).toBe('30 3 * * *');
    expect(payload.enabled).toBe(false);
    expect(payload.versionsToKeep).toBe(12);
    expect(payload.sourceKind).toBe('local');
    expect(payload.destinationKind).toBe('local');
    expect(payload.sourceType).toBe('path');
    expect(payload.serverId).toBeNull();
    expect(payload.destinationServerId).toBeNull();
    expect(payload.dbEngine).toBeNull();
  });
});

describe('formDataToPayload enableDedup', () => {
  test('sends the flag for local, server and S3 destinations', () => {
    expect(formDataToPayload(makeFormData({ enableDedup: true })).enableDedup).toBe(true);
    expect(
      formDataToPayload(
        makeFormData({
          destinationKind: 'server',
          destinationServerId: 'srv1',
          enableDedup: true,
        })
      ).enableDedup
    ).toBe(true);
    expect(
      formDataToPayload(
        makeFormData({
          destinationKind: 's3',
          destinationS3ProfileId: 's3p1',
          enableDedup: true,
        })
      ).enableDedup
    ).toBe(true);
  });

  test('is kept for Bro Space destinations and forced off for LazyBackup instance backups', () => {
    expect(
      formDataToPayload(
        makeFormData({
          destinationKind: 'peer',
          destinationPeerId: 'peer1',
          destinationPath: 'files',
          enableDedup: true,
        })
      ).enableDedup
    ).toBe(true);
    expect(
      formDataToPayload(
        makeFormData({
          sourceType: 'lazybackup_instance',
          sourcePath: 'lazybackup-instance',
          enableDedup: true,
        })
      ).enableDedup
    ).toBe(false);
  });

  test('turns deleteExtraneous off (no effect on chunks)', () => {
    const payload = formDataToPayload(
      makeFormData({ enableDedup: true, deleteExtraneous: true })
    );
    expect(payload.deleteExtraneous).toBe(false);
  });

  test('linked copies carry their own flag, including for a Bro peer destination', () => {
    expect(
      formDataToPayload(makeFormData({ enableDedup: true }), 'parent-1').enableDedup
    ).toBe(true);
    expect(
      formDataToPayload(
        makeFormData({
          destinationKind: 'peer',
          destinationPeerId: 'peer1',
          destinationPath: 'files',
          enableDedup: true,
        }),
        'parent-1'
      ).enableDedup
    ).toBe(true);
    expect(
      formDataToPayload(
        makeFormData({
          sourceType: 'lazybackup_instance',
          sourcePath: 'lazybackup-instance',
          destinationKind: 'peer',
          destinationPeerId: 'peer1',
          destinationPath: 'files',
          enableDedup: true,
        }),
        'parent-1'
      ).enableDedup
    ).toBe(false);
  });
});

describe('formDataToPayload Bro (peer) destinations', () => {
  test('regular path to peer forces age encryption and versioning', () => {
    const payload = formDataToPayload(
      makeFormData({
        destinationKind: 'peer',
        destinationPeerId: 'peer1',
        destinationPath: 'files',
        enableEncryption: false,
        enableVersioning: false,
      })
    );
    expect(payload.enableEncryption).toBe(true);
    expect(payload.enableVersioning).toBe(true);
    expect(payload.destinationPeerId).toBe('peer1');
  });

  test('instance to peer keeps age encryption off (passphrase wrap only)', () => {
    const payload = formDataToPayload(
      makeFormData({
        sourceType: 'lazybackup_instance',
        sourcePath: 'lazybackup-instance',
        destinationKind: 'peer',
        destinationPeerId: 'peer1',
        destinationPath: 'instance',
        enableEncryption: true,
        instanceBackupPassphrase: 'secret-pass-12',
      })
    );
    expect(payload.enableEncryption).toBe(false);
    expect(payload.instanceBackupPassphrase).toBe('secret-pass-12');
    expect(payload.destinationKind).toBe('peer');
  });
});


describe('formDataToPayload stop containers', () => {
  test('sends trimmed names for local/server path and volume, drops unsupported', () => {
    expect(
      formDataToPayload(
        makeFormData({
          sourceKind: 'server',
          serverId: 'srv1',
          stopContainers: [' app ', 'app', 'db'],
        })
      ).stopContainers
    ).toEqual(['app', 'db']);

    const volume = formDataToPayload(
      makeFormData({
        sourceType: 'docker_volume',
        sourcePath: 'appdata',
        stopVolumeContainers: true,
      })
    );
    expect(volume.stopVolumeContainers).toBe(true);
    expect(volume.stopContainers).toBeNull();

    const database = formDataToPayload(
      makeFormData({
        sourceType: 'database',
        sourcePath: 'appdb',
        stopContainers: ['app'],
        stopVolumeContainers: true,
      })
    );
    expect(database.stopContainers).toBeNull();
    expect(database.stopVolumeContainers).toBe(false);
  });

  test('clears both fields for linked copies', () => {
    const payload = formDataToPayload(
      makeFormData({
        sourceType: 'docker_volume',
        sourcePath: 'appdata',
        stopContainers: ['app'],
        stopVolumeContainers: true,
      }),
      'parent-cfg'
    );
    expect(payload.stopContainers).toBeNull();
    expect(payload.stopVolumeContainers).toBe(false);
  });
});

describe('formDataToPayload allowEmptySource', () => {
  test('is sent for path, volume, database and copy, and dropped for other types', () => {
    const send = (
      sourceType: 'path' | 'docker_volume' | 'database' | 'lazybackup_instance' | 'git_repo',
      copyOf?: string
    ) =>
      formDataToPayload(makeFormData({ allowEmptySource: true, sourceType }), copyOf)
        .allowEmptySource;
    expect(send('path')).toBe(true);
    expect(send('docker_volume')).toBe(true);
    expect(send('database')).toBe(true);
    expect(send('path', 'parent-1')).toBe(true);
    expect(send('lazybackup_instance')).toBe(false);
    expect(send('git_repo')).toBe(false);
  });
});

describe('formDataToPayload preserveMetadata', () => {
  test('forwards preserveMetadata for a plain path backup', () => {
    const payload = formDataToPayload(makeFormData({ preserveMetadata: true }));
    expect(payload.preserveMetadata).toBe(true);
  });

  test('drops preserveMetadata for invalid combinations and linked copies', () => {
    expect(
      formDataToPayload(makeFormData({ preserveMetadata: true, enableDedup: true }))
        .preserveMetadata
    ).toBe(false);
    expect(
      formDataToPayload(makeFormData({ preserveMetadata: true, enableEncryption: true }))
        .preserveMetadata
    ).toBe(false);
    expect(
      formDataToPayload(
        makeFormData({ preserveMetadata: true, destinationKind: 'peer' })
      ).preserveMetadata
    ).toBe(false);
    expect(
      formDataToPayload(
        makeFormData({ preserveMetadata: true, sourceType: 'database' })
      ).preserveMetadata
    ).toBe(false);
    expect(formDataToPayload(makeFormData({ preserveMetadata: true }), 'parent-1').preserveMetadata).toBe(false);
  });
});
