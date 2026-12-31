import { describe, expect, test } from 'bun:test';
import { collectBackupConfigReferenceChecks } from './config-update';
import { backupConfigSchema } from './schema';

describe('backupConfigSchema', () => {
  const base = {
    sourceKind: 'server' as const,
    serverId: 'srv1',
    destinationKind: 'local' as const,
    name: 'Test',
    destinationPath: '/backups/test',
    schedule: '0 0 * * *',
  };

  test('defaults sourceType to path', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourcePath: '/var/www',
    });
    expect(parsed.sourceType).toBe('path');
    expect(parsed.sourceKind).toBe('server');
    expect(parsed.destinationKind).toBe('local');
  });

  test('rejects invalid 5-field cron expressions', () => {
    for (const schedule of ['not a cron', '0 0 * *', '60 0 * * *', '0 0 * * 8']) {
      const result = backupConfigSchema.safeParse({
        ...base,
        sourcePath: '/var/www',
        schedule,
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(
          result.error.issues.some(
            (issue) =>
              issue.path.join('.') === 'schedule' &&
              issue.message ===
                'Invalid cron expression — use 5 fields (minute hour day month weekday)'
          )
        ).toBe(true);
      }
    }
  });

  test('accepts valid cron expressions with five fields', () => {
    for (const schedule of ['*/5 * * * *', '0 0 1 1 *', '0 0 * * mon']) {
      const parsed = backupConfigSchema.parse({
        ...base,
        sourcePath: '/var/www',
        schedule,
      });
      expect(parsed.schedule).toBe(schedule);
    }
  });

  test('accepts valid docker volume source', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourceType: 'docker_volume',
      sourcePath: 'app_data',
    });
    expect(parsed.sourceType).toBe('docker_volume');
    expect(parsed.sourcePath).toBe('app_data');
  });

  test('accepts docker volume on local source', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourceKind: 'local',
      serverId: null,
      sourceType: 'docker_volume',
      sourcePath: 'app_data',
    });
    expect(parsed.sourceType).toBe('docker_volume');
    expect(parsed.sourceKind).toBe('local');
    expect(parsed.serverId).toBeNull();
  });

  test('rejects docker volume on S3 source', () => {
    const result = backupConfigSchema.safeParse({
      ...base,
      sourceKind: 's3',
      sourceS3ProfileId: 's3p1',
      serverId: null,
      sourceType: 'docker_volume',
      sourcePath: 'app_data',
    });
    expect(result.success).toBe(false);
  });

  test('requires destination server when destinationKind is server', () => {
    const result = backupConfigSchema.safeParse({
      ...base,
      destinationKind: 'server',
      destinationServerId: '',
      sourcePath: '/data',
    });
    expect(result.success).toBe(false);
  });

  test('accepts server to server', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      destinationKind: 'server',
      destinationServerId: 'srv2',
      sourcePath: '/data',
      destinationPath: '/backups/data',
    });
    expect(parsed.destinationServerId).toBe('srv2');
    expect(parsed.serverId).toBe('srv1');
  });

  test('clears server ids for local endpoints', () => {
    const parsed = backupConfigSchema.parse({
      sourceKind: 'local',
      serverId: 'ignored',
      destinationKind: 'local',
      destinationServerId: 'ignored',
      name: 'Local copy',
      sourcePath: '/tmp/a',
      destinationPath: '/tmp/b',
      schedule: '0 0 * * *',
    });
    expect(parsed.serverId).toBeNull();
    expect(parsed.destinationServerId).toBeNull();
  });

  test('rejects same path on same endpoint', () => {
    const result = backupConfigSchema.safeParse({
      sourceKind: 'local',
      destinationKind: 'local',
      name: 'Nope',
      sourcePath: '/tmp/same',
      destinationPath: '/tmp/same',
      schedule: '0 0 * * *',
    });
    expect(result.success).toBe(false);
  });

  test('rejects invalid docker volume names', () => {
    const result = backupConfigSchema.safeParse({
      ...base,
      sourceType: 'docker_volume',
      sourcePath: '../evil',
    });
    expect(result.success).toBe(false);
  });

  test('accepts database dump on local source', () => {
    const parsed = backupConfigSchema.parse({
      sourceKind: 'local',
      destinationKind: 'local',
      name: 'DB dump',
      sourceType: 'database',
      sourcePath: 'appdb',
      destinationPath: '/backups/db',
      schedule: '0 0 * * *',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'app',
      dbPassword: 'secret',
      dbHost: '127.0.0.1',
    });
    expect(parsed.sourceType).toBe('database');
    expect(parsed.dbEngine).toBe('postgres');
    expect(parsed.dbHost).toBe('127.0.0.1');
    expect(parsed.serverId).toBeNull();
  });

  test('accepts sqlite dump with file path and no user', () => {
    const parsed = backupConfigSchema.parse({
      sourceKind: 'local',
      destinationKind: 'local',
      name: 'SQLite dump',
      sourceType: 'database',
      sourcePath: '/var/lib/app/data.db',
      destinationPath: '/backups/sqlite',
      schedule: '0 0 * * *',
      dbEngine: 'sqlite',
      dbClient: 'native',
    });
    expect(parsed.dbEngine).toBe('sqlite');
    expect(parsed.dbClient).toBe('native');
    expect(parsed.dbUser).toBeNull();
    expect(parsed.sourcePath).toBe('/var/lib/app/data.db');
  });

  test('rejects sqlite with docker client', () => {
    const result = backupConfigSchema.safeParse({
      sourceKind: 'local',
      destinationKind: 'local',
      name: 'SQLite dump',
      sourceType: 'database',
      sourcePath: '/var/lib/app/data.db',
      destinationPath: '/backups/sqlite',
      schedule: '0 0 * * *',
      dbEngine: 'sqlite',
      dbClient: 'docker',
      dbContainer: 'sqlite_1',
    });
    expect(result.success).toBe(false);
  });

  test('requires container for docker database client', () => {
    const result = backupConfigSchema.safeParse({
      ...base,
      sourceType: 'database',
      sourcePath: 'appdb',
      dbEngine: 'mysql',
      dbClient: 'docker',
      dbUser: 'root',
    });
    expect(result.success).toBe(false);
  });

  test('accepts docker database client with container', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourceType: 'database',
      sourcePath: 'appdb',
      dbEngine: 'postgres',
      dbClient: 'docker',
      dbContainer: 'postgres',
      dbUser: 'postgres',
      dbPassword: '',
    });
    expect(parsed.dbContainer).toBe('postgres');
    expect(parsed.dbPassword).toBe('');
    expect(parsed.dbHost).toBe('127.0.0.1');
  });

  test('preserves custom dbHost for docker database client', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourceType: 'database',
      sourcePath: 'appdb',
      dbEngine: 'postgres',
      dbClient: 'docker',
      dbContainer: 'dump-tools',
      dbHost: '10.8.0.12',
      dbUser: 'postgres',
      dbPassword: '',
    });
    expect(parsed.dbHost).toBe('10.8.0.12');
    expect(parsed.dbContainer).toBe('dump-tools');
  });

  test('clears db fields when sourceType is path', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourcePath: '/data',
      sourceType: 'path',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'x',
    });
    expect(parsed.dbEngine).toBeNull();
    expect(parsed.dbUser).toBeNull();
  });

  test('allows database name equal to destination path string', () => {
    const parsed = backupConfigSchema.parse({
      sourceKind: 'local',
      destinationKind: 'local',
      name: 'OK',
      sourceType: 'database',
      sourcePath: 'same',
      destinationPath: 'same',
      schedule: '0 0 * * *',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'u',
    });
    expect(parsed.sourcePath).toBe('same');
  });

  test('enableDedup defaults on except for folder → local/SSH, instances and copies', () => {
    // Folder → local / SSH keeps the browsable hard-linked mirror.
    expect(backupConfigSchema.parse({ ...base, sourcePath: '/data' }).enableDedup).toBe(false);
    expect(
      backupConfigSchema.parse({
        ...base,
        sourcePath: '/data',
        destinationKind: 'server',
        destinationServerId: 'srv2',
      }).enableDedup
    ).toBe(false);
    // Archive sources and S3 / Bro destinations dedup by default.
    expect(
      backupConfigSchema.parse({ ...base, sourceType: 'docker_volume', sourcePath: 'app_data' })
        .enableDedup
    ).toBe(true);
    expect(
      backupConfigSchema.parse({
        ...base,
        sourcePath: '/data',
        destinationKind: 's3',
        destinationS3ProfileId: 's3-1',
        destinationPath: 'backups/web',
      }).enableDedup
    ).toBe(true);
    expect(
      backupConfigSchema.parse({
        ...base,
        sourcePath: '/data',
        destinationKind: 'peer',
        destinationPeerId: 'peer-1',
        destinationPath: 'files/web',
      }).enableDedup
    ).toBe(true);
    // A path the dedup rules reject falls back to off instead of failing the save.
    const unnormalized = backupConfigSchema.parse({
      ...base,
      sourceType: 'docker_volume',
      sourcePath: 'app_data',
      destinationKind: 'server',
      destinationServerId: 'srv2',
      destinationPath: '/backups/./web',
    });
    expect(unnormalized.enableDedup).toBe(false);
    // An explicit choice always wins.
    expect(
      backupConfigSchema.parse({
        ...base,
        sourceType: 'docker_volume',
        sourcePath: 'app_data',
        enableDedup: false,
      }).enableDedup
    ).toBe(false);
    expect(
      backupConfigSchema.parse({ ...base, sourcePath: '/data', enableDedup: true }).enableDedup
    ).toBe(true);
    // Instance archives and linked copies stay off.
    expect(
      backupConfigSchema.parse({
        sourceKind: 'local',
        destinationKind: 'local',
        name: 'Instance',
        sourceType: 'lazybackup_instance',
        destinationPath: '/backups/instance',
        schedule: '0 0 * * *',
      }).enableDedup
    ).toBe(false);
    expect(
      backupConfigSchema.parse({
        name: 'Copy',
        copyOfConfigId: 'parent-1',
        destinationKind: 's3',
        destinationS3ProfileId: 's3-1',
        destinationPath: 'copies/web',
      }).enableDedup
    ).toBe(false);
  });

  test('enableDedup accepts peer destinations and still rejects instance', () => {

    const peer = backupConfigSchema.safeParse({
      ...base,
      sourcePath: '/data',
      destinationKind: 'peer',
      destinationPeerId: 'peer-1',
      destinationPath: 'files/web',
      enableDedup: true,
    });
    expect(peer.success).toBe(true);
    if (peer.success) {
      expect(peer.data.enableDedup).toBe(true);
      // Bro Space destinations remain always age-encrypted.
      expect(peer.data.enableEncryption).toBe(true);
    }
    const badPeerPath = backupConfigSchema.safeParse({
      ...base,
      sourcePath: '/data',
      destinationKind: 'peer',
      destinationPeerId: 'peer-1',
      destinationPath: 'files/./web',
      enableDedup: true,
    });
    expect(badPeerPath.success).toBe(false);

    const instance = backupConfigSchema.safeParse({
      sourceKind: 'local',
      serverId: null,
      destinationKind: 'local',
      name: 'Instance',
      sourceType: 'lazybackup_instance',
      sourcePath: 'lazybackup-instance',
      destinationPath: '/backups/instance',
      schedule: '0 0 * * *',
      instanceBackupPassphrase: 'passphrase-1234',
      enableDedup: true,
    });
    expect(instance.success).toBe(false);
    if (!instance.success) {
      expect(
        instance.error.issues.some(
          (issue) =>
            issue.path.join('.') === 'enableDedup' && /instance/i.test(issue.message)
        )
      ).toBe(true);
    }
  });

  test('B2 rejects non-normalized server/S3 destination paths when dedup is enabled', () => {
    const serverConfig = (destinationPath: string, enableDedup = true) => ({
      ...base,
      sourcePath: '/var/www',
      destinationKind: 'server',
      destinationServerId: 'srv1',
      destinationPath,
      enableDedup,
    });
    for (const bad of ['/backups//web', '/backups/./web', '~/x/../web']) {
      const result = backupConfigSchema.safeParse(serverConfig(bad));
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(
          result.error.issues.some(
            (issue) =>
              issue.path.join('.') === 'destinationPath' &&
              /normalized destination path/i.test(issue.message)
          )
        ).toBe(true);
      }
    }
    for (const good of ['/backups/web', '/backups/web/', '~/backups/web', 'backups/web/']) {
      expect(backupConfigSchema.safeParse(serverConfig(good)).success).toBe(true);
    }
    // Non-dedup configs keep the legacy permissive path behavior.
    expect(
      backupConfigSchema.safeParse(serverConfig('/backups//web', false)).success
    ).toBe(true);

    const s3Config = (destinationPath: string, enableDedup = true) => ({
      ...base,
      sourcePath: '/var/www',
      destinationKind: 's3',
      destinationS3ProfileId: 's3p1',
      destinationPath,
      enableDedup,
    });
    for (const bad of ['prod//db', 'prod/./db', 'prod/../db']) {
      const result = backupConfigSchema.safeParse(s3Config(bad));
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(
          result.error.issues.some(
            (issue) =>
              issue.path.join('.') === 'destinationPath' &&
              /normalized destination path/i.test(issue.message)
          )
        ).toBe(true);
      }
    }
    for (const good of ['prod/db', '/prod/db/', 'prod/db/']) {
      expect(backupConfigSchema.safeParse(s3Config(good)).success).toBe(true);
    }
  });

  test('linked copies keep their own enableDedup destination field', () => {
    const parsed = backupConfigSchema.parse({
      name: 'Dedup copy',
      copyOfConfigId: 'parent-1',
      destinationKind: 'local',
      destinationPath: '/backups/copy',
      enableEncryption: false,
      enableDedup: true,
      deleteExtraneous: false,
      enabled: true,
      enableVersioning: false,
      enableFileRetention: false,
    });
    expect(parsed.enableDedup).toBe(true);
    expect(parsed.copyOfConfigId).toBe('parent-1');
  });

  test('rejects versioning with file retention', () => {
    const result = backupConfigSchema.safeParse({
      ...base,
      sourcePath: '/data',
      enableVersioning: true,
      enableFileRetention: true,
    });
    expect(result.success).toBe(false);
  });

  test('defaults to count retention with smart slots prefilled', () => {
    const parsed = backupConfigSchema.parse({ ...base, sourcePath: '/data' });
    expect(parsed.versionRetentionMode).toBe('count');
    expect(parsed.versionsToKeep).toBe(7);
    expect(parsed.gfsKeepDaily).toBe(7);
    expect(parsed.gfsKeepWeekly).toBe(4);
    expect(parsed.gfsKeepMonthly).toBe(12);
  });

  test('accepts smart retention with at least one tier', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourcePath: '/data',
      enableVersioning: true,
      versionRetentionMode: 'gfs',
      gfsKeepDaily: 0,
      gfsKeepWeekly: 4,
      gfsKeepMonthly: 0,
    });
    expect(parsed.versionRetentionMode).toBe('gfs');
    expect(parsed.gfsKeepDaily).toBe(0);
    expect(parsed.gfsKeepWeekly).toBe(4);
  });

  test('rejects smart retention with every tier at zero', () => {
    const result = backupConfigSchema.safeParse({
      ...base,
      sourcePath: '/data',
      enableVersioning: true,
      versionRetentionMode: 'gfs',
      gfsKeepDaily: 0,
      gfsKeepWeekly: 0,
      gfsKeepMonthly: 0,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some((issue) => issue.path.join('.') === 'gfsKeepDaily')
      ).toBe(true);
    }
  });

  test('rejects out-of-range smart slots', () => {
    for (const value of [-1, 1001, 1.5]) {
      const result = backupConfigSchema.safeParse({
        ...base,
        sourcePath: '/data',
        enableVersioning: true,
        versionRetentionMode: 'gfs',
        gfsKeepDaily: value,
      });
      expect(result.success).toBe(false);
    }
  });

  test('accepts S3 destination with profile id', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourcePath: '/data',
      destinationKind: 's3',
      destinationS3ProfileId: 's3p1',
      destinationPath: 'backups/app',
    });
    expect(parsed.destinationKind).toBe('s3');
    expect(parsed.destinationS3ProfileId).toBe('s3p1');
    expect(parsed.destinationServerId).toBeNull();
  });

  test('rejects S3 source with database type', () => {
    const result = backupConfigSchema.safeParse({
      sourceKind: 's3',
      sourceS3ProfileId: 's3p1',
      destinationKind: 'local',
      name: 'Bad',
      sourceType: 'database',
      sourcePath: 'app',
      destinationPath: '/backups/x',
      schedule: '0 0 * * *',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'u',
    });
    expect(result.success).toBe(false);
  });

  test('accepts S3 path source', () => {
    const parsed = backupConfigSchema.parse({
      sourceKind: 's3',
      sourceS3ProfileId: 's3p1',
      destinationKind: 'local',
      name: 'From S3',
      sourceType: 'path',
      sourcePath: 'incoming/data',
      destinationPath: '/backups/from-s3',
      schedule: '0 0 * * *',
    });
    expect(parsed.sourceKind).toBe('s3');
    expect(parsed.serverId).toBeNull();
  });

  test('accepts lazybackup_instance and forces local + no age encrypt', () => {
    const parsed = backupConfigSchema.parse({
      sourceKind: 'local',
      destinationKind: 'local',
      name: 'LB data',
      sourceType: 'lazybackup_instance',
      sourcePath: '',
      destinationPath: '/backups/_lazybackup',
      schedule: '0 0 * * *',
      enableEncryption: true,
      instanceBackupPassphrase: 'secret-pass-12',
    });
    expect(parsed.sourceKind).toBe('local');
    expect(parsed.sourcePath).toBe('lazybackup-instance');
    expect(parsed.enableEncryption).toBe(false);
    expect(parsed.instanceBackupPassphrase).toBe('secret-pass-12');
    expect(parsed.serverId).toBeNull();
  });

  test('rejects short instance meta-backup passphrases', () => {
    const result = backupConfigSchema.safeParse({
      sourceKind: 'local',
      destinationKind: 'local',
      name: 'LB data',
      sourceType: 'lazybackup_instance',
      sourcePath: '',
      destinationPath: '/backups/_lazybackup',
      schedule: '0 0 * * *',
      instanceBackupPassphrase: 'short',
    });
    expect(result.success).toBe(false);
  });

  test('requires an instance passphrase for server and S3 destinations', () => {
    for (const destination of [
      { destinationKind: 'server' as const, destinationServerId: 'srv1', destinationPath: '/srv/backups' },
      { destinationKind: 's3' as const, destinationS3ProfileId: 's3p1', destinationPath: 'backups/lb' },
    ]) {
      const result = backupConfigSchema.safeParse({
        sourceKind: 'local',
        name: 'LB data',
        sourceType: 'lazybackup_instance',
        sourcePath: '',
        schedule: '0 0 * * *',
        ...destination,
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(
          result.error.issues.some(
            (issue) =>
              issue.path.join('.') === 'instanceBackupPassphrase' &&
              /passphrase/.test(issue.message)
          )
        ).toBe(true);
      }

      const withPassphrase = backupConfigSchema.safeParse({
        sourceKind: 'local',
        name: 'LB data',
        sourceType: 'lazybackup_instance',
        sourcePath: '',
        schedule: '0 0 * * *',
        instanceBackupPassphrase: 'secret-pass-12',
        ...destination,
      });
      expect(withPassphrase.success).toBe(true);
    }
  });

  test('requires an instance passphrase for a local destination outside the storage root', () => {
    const outside = backupConfigSchema.safeParse({
      sourceKind: 'local',
      destinationKind: 'local',
      name: 'LB data',
      sourceType: 'lazybackup_instance',
      sourcePath: '',
      destinationPath: '/var/lib/instance-backups',
      schedule: '0 0 * * *',
    });
    expect(outside.success).toBe(false);

    const underStorage = backupConfigSchema.safeParse({
      sourceKind: 'local',
      destinationKind: 'local',
      name: 'LB data',
      sourceType: 'lazybackup_instance',
      sourcePath: '',
      destinationPath: '/backups/lb',
      schedule: '0 0 * * *',
    });
    expect(underStorage.success).toBe(true);
  });

  test('accepts deleteExtraneous for unencrypted path transfers', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourcePath: '/var/www',
      deleteExtraneous: true,
    });
    expect(parsed.deleteExtraneous).toBe(true);
  });

  test('forces deleteExtraneous off for S3 destinations', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourcePath: '/var/www',
      destinationKind: 's3',
      destinationS3ProfileId: 's3p1',
      destinationPath: 'backups/test',
      deleteExtraneous: true,
    });
    expect(parsed.deleteExtraneous).toBe(false);
  });

  test('forces deleteExtraneous off when encrypting', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourcePath: '/var/www',
      enableEncryption: true,
      deleteExtraneous: true,
    });
    expect(parsed.deleteExtraneous).toBe(false);
  });

  test('B4 forces deleteExtraneous off when dedup is enabled', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourceKind: 'local',
      serverId: null,
      sourcePath: '/var/www',
      enableDedup: true,
      deleteExtraneous: true,
    });
    expect(parsed.enableDedup).toBe(true);
    expect(parsed.deleteExtraneous).toBe(false);
  });

  test('forces deleteExtraneous off for docker volume', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      sourceType: 'docker_volume',
      sourcePath: 'app_data',
      deleteExtraneous: true,
    });
    expect(parsed.deleteExtraneous).toBe(false);
  });

  test('accepts git_repo source and forces git-mirror path', () => {
    const parsed = backupConfigSchema.parse({
      sourceKind: 'git',
      sourceGitRepoId: 'repo1',
      destinationKind: 'local',
      name: 'Mirror',
      sourceType: 'git_repo',
      sourcePath: '',
      destinationPath: '/backups/git/mirror',
      schedule: '0 0 * * *',
      deleteExtraneous: true,
    });
    expect(parsed.sourceKind).toBe('git');
    expect(parsed.sourceType).toBe('git_repo');
    expect(parsed.sourcePath).toBe('git-mirror');
    expect(parsed.sourceGitRepoId).toBe('repo1');
    expect(parsed.serverId).toBeNull();
    expect(parsed.deleteExtraneous).toBe(false);
  });

  test('rejects git source without repo id', () => {
    const result = backupConfigSchema.safeParse({
      sourceKind: 'git',
      destinationKind: 'local',
      name: 'Mirror',
      sourceType: 'git_repo',
      sourcePath: 'git-mirror',
      destinationPath: '/backups/git/mirror',
      schedule: '0 0 * * *',
    });
    expect(result.success).toBe(false);
  });

  test('accepts lazybackup_instance to peer with passphrase and no age encrypt', () => {
    const parsed = backupConfigSchema.parse({
      sourceKind: 'local',
      destinationKind: 'peer',
      destinationPeerId: 'peer1',
      name: 'LB peer',
      sourceType: 'lazybackup_instance',
      sourcePath: 'lazybackup-instance',
      destinationPath: 'backups',
      schedule: '0 0 * * *',
      enableEncryption: true,
      instanceBackupPassphrase: 'secret-pass-12',
    });
    expect(parsed.destinationKind).toBe('peer');
    expect(parsed.destinationPeerId).toBe('peer1');
    expect(parsed.enableEncryption).toBe(false);
  });

  test('rejects lazybackup_instance to peer without passphrase', () => {
    const result = backupConfigSchema.safeParse({
      sourceKind: 'local',
      destinationKind: 'peer',
      destinationPeerId: 'peer1',
      name: 'LB peer',
      sourceType: 'lazybackup_instance',
      sourcePath: 'lazybackup-instance',
      destinationPath: 'backups',
      schedule: '0 0 * * *',
    });
    expect(result.success).toBe(false);
  });

  test('forces age encryption for a regular path to peer', () => {
    const parsed = backupConfigSchema.parse({
      sourceKind: 'local',
      destinationKind: 'peer',
      destinationPeerId: 'peer1',
      name: 'Files peer',
      sourceType: 'path',
      sourcePath: '/var/www',
      destinationPath: 'backups',
      schedule: '0 0 * * *',
      enableEncryption: false,
    });
    expect(parsed.enableEncryption).toBe(true);
  });
});

describe('backupConfigSchema null clears by source type', () => {
  const nulls = {
    name: 'nulls',
    destinationKind: 'local' as const,
    destinationPath: '/backups/nulls',
    schedule: '0 0 * * *',
    excludePatterns: null,
    preBackupCommands: null,
    postBackupCommands: null,
    onFailureCommands: null,
  };

  test('path source keeps explicit nulls', () => {
    const parsed = backupConfigSchema.parse({
      ...nulls,
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: '/tmp/src',
    });
    expect(parsed.excludePatterns).toBeNull();
    expect(parsed.preBackupCommands).toBeNull();
    expect(parsed.postBackupCommands).toBeNull();
    expect(parsed.onFailureCommands).toBeNull();
  });

  test('database source keeps explicit nulls', () => {
    const parsed = backupConfigSchema.parse({
      ...nulls,
      sourceKind: 'local',
      sourceType: 'database',
      sourcePath: 'appdb',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'app',
    });
    expect(parsed.excludePatterns).toBeNull();
    expect(parsed.preBackupCommands).toBeNull();
    expect(parsed.postBackupCommands).toBeNull();
    expect(parsed.onFailureCommands).toBeNull();
  });

  test('instance source keeps explicit nulls', () => {
    const parsed = backupConfigSchema.parse({
      ...nulls,
      sourceKind: 'local',
      sourceType: 'lazybackup_instance',
      sourcePath: '',
    });
    expect(parsed.excludePatterns).toBeNull();
    expect(parsed.preBackupCommands).toBeNull();
    expect(parsed.postBackupCommands).toBeNull();
    expect(parsed.onFailureCommands).toBeNull();
  });

  test('git source keeps explicit nulls', () => {
    const parsed = backupConfigSchema.parse({
      ...nulls,
      sourceKind: 'git',
      sourceGitRepoId: 'repo1',
      sourceType: 'git_repo',
      sourcePath: '',
    });
    expect(parsed.excludePatterns).toBeNull();
    expect(parsed.preBackupCommands).toBeNull();
    expect(parsed.postBackupCommands).toBeNull();
    expect(parsed.onFailureCommands).toBeNull();
  });

  test('omitted values stay undefined for the update path', () => {
    const parsed = backupConfigSchema.parse({
      sourceKind: 'local',
      sourceType: 'lazybackup_instance',
      sourcePath: '',
      name: 'omitted',
      destinationKind: 'local',
      destinationPath: '/backups/omitted',
      schedule: '0 0 * * *',
    });
    expect(parsed.excludePatterns).toBeUndefined();
    expect(parsed.preBackupCommands).toBeUndefined();
    expect(parsed.postBackupCommands).toBeUndefined();
    expect(parsed.onFailureCommands).toBeUndefined();
  });
});

describe('backup config reference checks', () => {
  test('reports FK-shaped paths/messages for candidate ids', () => {
    const checks = collectBackupConfigReferenceChecks({
      serverId: 'srv1',
      sourceS3ProfileId: null,
      sourceGitRepoId: 'git1',
      destinationServerId: 'srv2',
      destinationS3ProfileId: 's3p1',
      destinationPeerId: 'peer1',
    });
    expect(checks).toEqual([
      { path: ['serverId'], id: 'srv1', message: 'Server not found' },
      {
        path: ['sourceGitRepoId'],
        id: 'git1',
        message: 'Git repository not found',
      },
      { path: ['destinationServerId'], id: 'srv2', message: 'Server not found' },
      {
        path: ['destinationS3ProfileId'],
        id: 's3p1',
        message: 'S3 profile not found',
      },
      { path: ['destinationPeerId'], id: 'peer1', message: 'Bro peer not found' },
    ]);
  });

  test('ignores null and blank ids', () => {
    expect(
      collectBackupConfigReferenceChecks({
        serverId: null,
        destinationPeerId: '   ',
      })
    ).toEqual([]);
  });
});

describe('backupConfigSchema null round-trip', () => {
  const roundTripBase = {
    name: 'rt',
    sourceKind: 'local' as const,
    sourcePath: '/tmp/src',
    destinationKind: 'local' as const,
    destinationPath: '/backups/rt',
    schedule: '0 2 * * *',
  };

  test('keeps explicit null for excludePatterns / preBackupCommands', () => {
    const parsed = backupConfigSchema.safeParse({
      ...roundTripBase,
      excludePatterns: null,
      preBackupCommands: null,
      postBackupCommands: null,
      onFailureCommands: null,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.excludePatterns).toBeNull();
      expect(parsed.data.preBackupCommands).toBeNull();
      expect(parsed.data.postBackupCommands).toBeNull();
      expect(parsed.data.onFailureCommands).toBeNull();
    }
  });

  test('keeps omitted fields undefined', () => {
    const parsed = backupConfigSchema.parse(roundTripBase);
    expect(parsed.excludePatterns).toBeUndefined();
    expect(parsed.preBackupCommands).toBeUndefined();
    expect(parsed.postBackupCommands).toBeUndefined();
    expect(parsed.onFailureCommands).toBeUndefined();
  });

  test('keeps string values as-is', () => {
    const parsed = backupConfigSchema.parse({
      ...roundTripBase,
      excludePatterns: '*.log\nnode_modules',
      preBackupCommands: 'echo hi\nfalse',
      postBackupCommands: 'docker restart app',
      onFailureCommands: 'notify.sh "$LB_ERROR"',
    });
    expect(parsed.excludePatterns).toBe('*.log\nnode_modules');
    expect(parsed.preBackupCommands).toBe('echo hi\nfalse');
    expect(parsed.postBackupCommands).toBe('docker restart app');
    expect(parsed.onFailureCommands).toBe('notify.sh "$LB_ERROR"');
  });
});


describe('includePaths', () => {
  const base = {
    name: 'x',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/volumes',
    destinationPath: '/backups/x',
    schedule: '0 0 * * *',
  };

  test('normalizes and stores selected paths for local/server path backups', () => {
    const parsed = backupConfigSchema.parse({
      ...base,
      includePaths: './public/\n/srv/volumes/a/b/\n\npublic/sub',
    });
    expect(parsed.includePaths).toBe('public\na/b');
    expect(backupConfigSchema.parse({ ...base, includePaths: '  \n' }).includePaths).toBeNull();
    expect(
      backupConfigSchema.parse({
        ...base,
        sourceKind: 'server',
        serverId: 'srv1',
        includePaths: 'public',
      }).includePaths
    ).toBe('public');
  });

  test('rejects invalid paths on includePaths', () => {
    for (const includePaths of ['/etc/passwd', '../x', 'a/../b', '.', '/srv/volumes']) {
      const result = backupConfigSchema.safeParse({ ...base, includePaths });
      expect(result.success, includePaths).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((issue) => issue.path[0] === 'includePaths')).toBe(
          true
        );
      }
    }
  });

  test('rejects non-empty includePaths for S3 sources and clears it elsewhere/copies', () => {
    const s3 = backupConfigSchema.safeParse({
      ...base,
      sourceKind: 's3',
      sourceS3ProfileId: 's3p1',
      includePaths: 'public',
    });
    expect(s3.success).toBe(false);
    if (!s3.success) {
      expect(s3.error.issues[0]?.message).toContain('not supported for S3 sources');
    }
    expect(
      backupConfigSchema.parse({ ...base, sourceType: 'docker_volume', sourcePath: 'vol', includePaths: 'public' })
        .includePaths
    ).toBeNull();
    expect(
      backupConfigSchema.parse({
        ...base,
        sourceType: 'git_repo',
        sourceKind: 'git',
        sourceGitRepoId: 'repo1',
        includePaths: 'public',
      }).includePaths
    ).toBeNull();
    expect(
      backupConfigSchema.parse({ ...base, copyOfConfigId: 'parent', includePaths: 'public' })
        .includePaths
    ).toBeNull();
  });
});

describe('allowEmptySource', () => {
  const base = {
    name: 'x',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/x',
    destinationPath: '/backups/x',
    schedule: '0 0 * * *',
  };
  test('defaults to off, is kept for paths, databases and copies, and cleared elsewhere', () => {
    expect(backupConfigSchema.parse(base).allowEmptySource).toBe(false);
    const on = { ...base, allowEmptySource: true };
    expect(backupConfigSchema.parse(on).allowEmptySource).toBe(true);
    expect(backupConfigSchema.parse({ ...on, copyOfConfigId: 'p' }).allowEmptySource).toBe(true);
    expect(
      backupConfigSchema.parse({
        ...on,
        sourceType: 'database',
        sourcePath: '/srv/app.db',
        dbEngine: 'sqlite',
        dbClient: 'native',
      }).allowEmptySource
    ).toBe(true);
    expect(
      backupConfigSchema.parse({ ...on, sourceType: 'lazybackup_instance' }).allowEmptySource
    ).toBe(false);
  });
});

describe('preserveMetadata validation', () => {
  const pathBase = {
    name: 'Tree',
    sourceKind: 'server' as const,
    serverId: 'srv1',
    destinationKind: 'local' as const,
    sourceType: 'path' as const,
    sourcePath: '/srv/data',
    destinationPath: '/backups/data',
    schedule: '0 2 * * *',
    enabled: true,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  };

  test('defaults false and accepts true for unencrypted non-dedup path local/server endpoints', () => {
    const off = backupConfigSchema.parse(pathBase);
    expect(off.preserveMetadata).toBe(false);
    const on = backupConfigSchema.parse({ ...pathBase, preserveMetadata: true });
    expect(on.preserveMetadata).toBe(true);
  });

  test('rejects dedup, encryption, non-path, S3 and peer destinations with clear messages', () => {
    const dedup = backupConfigSchema.safeParse({ ...pathBase, preserveMetadata: true, enableDedup: true });
    expect(dedup.success).toBe(false);
    if (!dedup.success) {
      expect(dedup.error.issues.some((i) => /preserveMetadata/.test(i.message) && /deduplicated/i.test(i.message))).toBe(true);
    }
    const encrypted = backupConfigSchema.safeParse({ ...pathBase, preserveMetadata: true, enableEncryption: true });
    expect(encrypted.success).toBe(false);
    if (!encrypted.success) {
      expect(encrypted.error.issues.some((i) => /preserveMetadata/.test(i.message) && /encryption/i.test(i.message))).toBe(true);
    }
    const database = backupConfigSchema.safeParse({
      ...pathBase,
      sourceType: 'database',
      sourcePath: 'appdb',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'app',
      preserveMetadata: true,
    });
    expect(database.success).toBe(false);
    if (!database.success) {
      expect(database.error.issues.some((i) => /only supported for path/i.test(i.message))).toBe(true);
    }
    const s3 = backupConfigSchema.safeParse({
      ...pathBase,
      sourceKind: 'local',
      serverId: null,
      destinationKind: 's3',
      destinationS3ProfileId: 's3p1',
      destinationPath: 'backups/data',
      preserveMetadata: true,
    });
    expect(s3.success).toBe(false);
    if (!s3.success) {
      expect(s3.error.issues.some((i) => /local or SSH server destination/i.test(i.message))).toBe(true);
    }
    const peer = backupConfigSchema.safeParse({
      ...pathBase,
      sourceKind: 'local',
      serverId: null,
      destinationKind: 'peer',
      destinationPeerId: 'peer1',
      destinationPath: 'data',
      preserveMetadata: true,
    });
    expect(peer.success).toBe(false);
  });

  test('rejects preserveMetadata on linked copies', () => {
    const parsed = backupConfigSchema.safeParse({
      name: 'Copy',
      copyOfConfigId: 'parent-1',
      destinationKind: 'local',
      destinationPath: '/backups/copy',
      enabled: true,
      enableEncryption: false,
      deleteExtraneous: false,
      enableVersioning: false,
      enableFileRetention: false,
      preserveMetadata: true,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((i) => /Linked copies inherit metadata preservation/i.test(i.message))).toBe(true);
    }
  });
});
