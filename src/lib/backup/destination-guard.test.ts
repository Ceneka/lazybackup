import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { useMigratedTestDb } from '@/lib/db/test-db';
import { backupConfigs, s3Profiles, servers } from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';

const testDb = await useMigratedTestDb(mock);
const { db } = testDb;

const { findExactDestinationConflict } = await import('./destination-guard');
const { updateBackupConfig } = await import('./update-config');
const { DestinationConflictError } = await import('./config-errors');

const sessionAuth = { authorized: true, via: 'session' } as const;

beforeEach(async () => {
  await db.delete(backupConfigs);
  await db.delete(s3Profiles);
  await db.delete(servers);
});

afterAll(async () => {
  await testDb.close();
});

async function insertS3Profiles() {
  await db.insert(s3Profiles).values([
    {
      id: 'p1',
      name: 'S3 A',
      endpoint: 'http://MinIO.LAN:9000/',
      bucket: 'bucket',
      accessKeyId: 'a',
      secretAccessKey: 'secret-a',
    },
    {
      id: 'p2',
      name: 'S3 B',
      endpoint: 'http://minio.lan:9000',
      bucket: 'bucket',
      accessKeyId: 'b',
      secretAccessKey: 'secret-b',
    },
    {
      id: 'p3',
      name: 'S3 C',
      endpoint: 'http://minio.lan:9000',
      bucket: 'bucket',
      accessKeyId: 'c',
      secretAccessKey: 'secret-c',
    },
  ]);
}

async function insertConfig(values: Partial<typeof backupConfigs.$inferInsert> & { id: string }) {
  await db.insert(backupConfigs).values({
    name: values.id,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/www',
    destinationKind: 's3',
    schedule: '0 2 * * *',
    enabled: false,
    ...values,
  });
}

describe('destination conflict guard uses physical endpoints', () => {
  test('S3 profiles with the same endpoint+bucket and prefix conflict', async () => {
    await insertS3Profiles();
    await insertConfig({ id: 'cfg-a', destinationS3ProfileId: 'p1', destinationPath: 'shared' });

    expect(
      await findExactDestinationConflict('shared/', undefined, {
        destinationKind: 's3',
        destinationS3ProfileId: 'p2',
      })
    ).toEqual({ id: 'cfg-a', name: 'cfg-a' });
    expect(
      await findExactDestinationConflict('shared', 'cfg-a', {
        destinationKind: 's3',
        destinationS3ProfileId: 'p2',
      })
    ).toBeNull();
  });

  test('server rows for the same host+port conflict on absolute paths regardless of user', async () => {
    await db.insert(servers).values([
      {
        id: 'srv-a',
        name: 'Server A',
        host: 'Host.LAN',
        port: 2222,
        username: 'alice',
        authType: 'key',
      },
      {
        id: 'srv-b',
        name: 'Server B',
        host: 'host.lan',
        port: 2222,
        username: 'bob',
        authType: 'key',
      },
    ]);
    await insertConfig({
      id: 'cfg-remote',
      destinationKind: 'server',
      destinationServerId: 'srv-a',
      destinationPath: '/srv/backups',
    });
    expect(
      await findExactDestinationConflict('/srv/backups', undefined, {
        destinationKind: 'server',
        destinationServerId: 'srv-b',
      })
    ).toEqual({ id: 'cfg-remote', name: 'cfg-remote' });

    await insertConfig({
      id: 'cfg-relative',
      destinationKind: 'server',
      destinationServerId: 'srv-a',
      destinationPath: '~/backups',
    });
    expect(
      await findExactDestinationConflict('~/backups', undefined, {
        destinationKind: 'server',
        destinationServerId: 'srv-b',
      })
    ).toBeNull();
  });

  test('editing unrelated fields of an already overlapping config still works', async () => {
    await insertS3Profiles();
    await insertConfig({ id: 'cfg-a', destinationS3ProfileId: 'p1', destinationPath: 'shared' });
    await insertConfig({ id: 'cfg-b', destinationS3ProfileId: 'p2', destinationPath: 'shared' });
    await insertConfig({ id: 'cfg-c', destinationS3ProfileId: 'p3', destinationPath: 'other' });

    const renamed = await updateBackupConfig('cfg-a', { name: 'Renamed A' }, sessionAuth);
    expect(renamed.name).toBe('Renamed A');

    // Changing the destination to another config's physical prefix is still blocked.
    const conflict = await updateBackupConfig(
      'cfg-a',
      { destinationPath: 'other' },
      sessionAuth
    ).catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(DestinationConflictError);
    expect((conflict as InstanceType<typeof DestinationConflictError>).conflictingBackup).toEqual({
      id: 'cfg-c',
      name: 'cfg-c',
    });
  });
});
