import { describe, expect, test } from 'bun:test';
import {
  buildRecoverySheet,
  recoverySheetFileName,
  relevantEnvironmentLines,
} from './sheet';

describe('recovery sheet', () => {
  test('S3 sheet lists endpoint, bucket, prefix, needs and non-default env without secrets', () => {
    const text = buildRecoverySheet({
      backupName: 'Nightly instance',
      destinationKind: 's3',
      destinationPath: 'lazybackup',
      enableVersioning: true,
      passphraseWrapped: true,
      destinationS3Profile: {
        endpoint: 'https://minio.lan:9000',
        bucket: 'backups',
        region: 'us-east-1',
      },
      env: {
        AUTH_COOKIE_SECURE: 'true',
        ALLOW_PRIVATE_S3_ENDPOINTS: 'true',
        BACKUP_STORAGE_PATH: '/backups',
        AUTH_SECRET: 'do-not-print-this',
        DATABASE_URL: 'file:./data.db',
      },
      now: new Date('2026-12-31T00:00:00Z'),
    });
    expect(text).toContain('https://minio.lan:9000');
    expect(text).toContain('Bucket: backups');
    expect(text).toContain('Prefix: lazybackup');
    expect(text).toContain('lazybackup-instance-<timestamp>.tar.gz.age');
    expect(text).toContain('archive passphrase');
    expect(text).toContain('S3 access key');
    expect(text).toContain('old LazyBackup app password');
    expect(text).toContain('AUTH_COOKIE_SECURE=true');
    expect(text).toContain('ALLOW_PRIVATE_S3_ENDPOINTS=true');
    expect(text).toContain('BACKUP_STORAGE_PATH=/backups');
    expect(text).toContain('This storage is on my local network');
    expect(text).toContain('/recover');
    expect(text).not.toContain('do-not-print-this');
    expect(text).not.toContain('DATABASE_URL');
  });

  test('SSH sheet names the server and path; plain archives need no passphrase', () => {
    const text = buildRecoverySheet({
      backupName: 'Instance',
      destinationKind: 'server',
      destinationPath: '/srv/backups/instance',
      passphraseWrapped: false,
      destinationServer: { host: 'backup.lan', port: 2222, username: 'ops' },
      env: {},
    });
    expect(text).toContain('ops@backup.lan:2222');
    expect(text).toContain('Path: /srv/backups/instance');
    expect(text).toContain('lazybackup-instance-<timestamp>.tar.gz');
    expect(text).toContain('No archive passphrase is needed');
    expect(text).toContain('None found');
  });

  test('local and friend destinations explain where the copy lives', () => {
    const local = buildRecoverySheet({
      backupName: 'Local',
      destinationKind: 'local',
      destinationPath: '/backups/_lazybackup',
      env: {},
    });
    expect(local).toContain('Path: /backups/_lazybackup');
    expect(local).toContain('dies');

    const friend = buildRecoverySheet({
      backupName: 'Friend',
      destinationKind: 'peer',
      destinationPath: 'lazy',
      destinationPeer: { name: 'Alex' },
      env: {},
    });
    expect(friend).toContain('Bro Space friend: Alex');
    expect(friend).toContain('recovery kit');
  });

  test('environment list only includes non-default values', () => {
    expect(
      relevantEnvironmentLines({
        AUTH_COOKIE_SECURE: 'false',
        AUTH_TRUST_PROXY: 'true',
        ALLOW_PRIVATE_S3_ENDPOINTS: 'false',
        DISK_PREFLIGHT: 'warn',
        TMPDIR: '/data/tmp',
      })
    ).toEqual(['TMPDIR=/data/tmp', 'AUTH_TRUST_PROXY=true', 'DISK_PREFLIGHT=warn']);
  });

  test('file name is derived from the backup name', () => {
    expect(recoverySheetFileName('Nightly instance!')).toBe(
      'lazybackup-recovery-sheet-nightly-instance.txt'
    );
  });
});
