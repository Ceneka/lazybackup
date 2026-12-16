import { describe, expect, test } from 'bun:test';
import type { S3Client } from '@aws-sdk/client-s3';
import {
  S3_CLIENT_IDLE_TTL_MS,
  S3_CLIENT_MAX_AGE_MS,
  createS3ClientCache,
  s3ClientCacheKey,
  type S3CacheProfile,
} from './client-cache';

const baseProfile: S3CacheProfile = {
  endpoint: 'https://s3.example.com',
  region: 'us-east-1',
  bucket: 'backups',
  accessKeyId: 'key-1',
  secretAccessKey: 'secret-1',
  forcePathStyle: true,
};

type FakeClient = S3Client & { destroyed: number };

function fakeClient(): FakeClient {
  const client = {
    destroyed: 0,
    destroy() {
      client.destroyed += 1;
    },
  };
  return client as unknown as FakeClient;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('s3ClientCacheKey', () => {
  test('is stable across trimmed fields and defaults', () => {
    const a = s3ClientCacheKey(baseProfile);
    const b = s3ClientCacheKey({
      ...baseProfile,
      endpoint: ' https://s3.example.com/ ',
      region: ' us-east-1 ',
      bucket: 'other-bucket',
      accessKeyId: ' key-1 ',
      secretAccessKey: ' secret-1 ',
      forcePathStyle: null,
    });
    expect(a).toBe(b);
  });

  test('changes when connection fields change', () => {
    const base = s3ClientCacheKey(baseProfile);
    expect(s3ClientCacheKey({ ...baseProfile, endpoint: 'https://other.example.com' })).not.toBe(
      base
    );
    expect(s3ClientCacheKey({ ...baseProfile, secretAccessKey: 'secret-2' })).not.toBe(base);
    expect(s3ClientCacheKey({ ...baseProfile, forcePathStyle: false })).not.toBe(base);
    expect(s3ClientCacheKey({ ...baseProfile, allowPrivateEndpoint: true })).not.toBe(base);
  });
});

describe('createS3ClientCache', () => {
  test('reuses one client per normalized profile and creates another for a different profile', async () => {
    let created = 0;
    const clients: FakeClient[] = [];
    const cache = createS3ClientCache({
      createClient: async () => {
        created += 1;
        const client = fakeClient();
        clients.push(client);
        return client;
      },
      now: () => 0,
    });

    const first = await cache.withClient(baseProfile, (client) => client);
    const second = await cache.withClient(
      { ...baseProfile, endpoint: `${baseProfile.endpoint}/` },
      (client) => client
    );
    expect(first).toBe(second);
    expect(created).toBe(1);

    const other = await cache.withClient({ ...baseProfile, secretAccessKey: 'secret-2' }, (c) => c);
    expect(other).not.toBe(first);
    expect(created).toBe(2);
    expect(clients.every((client) => client.destroyed === 0)).toBe(true);

    await cache.clear();
    expect(clients.every((client) => client.destroyed === 1)).toBe(true);
  });

  test('deduplicates concurrent creation of the same profile', async () => {
    let created = 0;
    const pending = deferred<S3Client>();
    const cache = createS3ClientCache({
      createClient: () => {
        created += 1;
        return pending.promise;
      },
      now: () => 0,
    });

    const a = cache.withClient(baseProfile, (client) => client);
    const b = cache.withClient(baseProfile, (client) => client);
    pending.resolve(fakeClient());
    expect(await a).toBe(await b);
    expect(created).toBe(1);
  });

  test('does not cache a failed creation', async () => {
    let calls = 0;
    const cache = createS3ClientCache({
      createClient: async () => {
        calls += 1;
        if (calls === 1) throw new Error('dns failed');
        return fakeClient();
      },
      now: () => 0,
    });

    await expect(cache.withClient(baseProfile, () => 'nope')).rejects.toThrow(/dns failed/);
    const client = await cache.withClient(baseProfile, (value) => value);
    expect(client).toBeDefined();
    expect(calls).toBe(2);
  });

  test('drops idle clients after the inactivity TTL', async () => {
    let now = 0;
    let created = 0;
    const clients: FakeClient[] = [];
    const cache = createS3ClientCache({
      createClient: async () => {
        created += 1;
        const client = fakeClient();
        clients.push(client);
        return client;
      },
      now: () => now,
    });

    const first = await cache.withClient(baseProfile, (client) => client);
    expect(created).toBe(1);
    expect(clients[0]!.destroyed).toBe(0);

    now = S3_CLIENT_IDLE_TTL_MS - 1;
    expect(await cache.withClient(baseProfile, (client) => client)).toBe(first);
    expect(created).toBe(1);

    now += S3_CLIENT_IDLE_TTL_MS;
    const second = await cache.withClient(baseProfile, (client) => client);
    expect(second).not.toBe(first);
    expect(created).toBe(2);
    expect(clients[0]!.destroyed).toBe(1);
    expect(clients[1]!.destroyed).toBe(0);
  });

  test('retires an expired client but destroys it only after its last active use', async () => {
    let now = 0;
    let created = 0;
    const clients: FakeClient[] = [];
    const cache = createS3ClientCache({
      createClient: async () => {
        created += 1;
        const client = fakeClient();
        clients.push(client);
        return client;
      },
      now: () => now,
    });

    const lease = await cache.acquire(baseProfile);
    now = S3_CLIENT_MAX_AGE_MS;
    const fresh = await cache.withClient(baseProfile, (client) => client);
    expect(fresh).not.toBe(lease.client);
    expect(created).toBe(2);
    // The first client is still in use: not destroyed yet.
    expect(clients[0]!.destroyed).toBe(0);

    lease.release();
    expect(clients[0]!.destroyed).toBe(1);
    expect(clients[1]!.destroyed).toBe(0);
  });

  test('invalidate drops the matching cached client', async () => {
    let created = 0;
    const clients: FakeClient[] = [];
    const cache = createS3ClientCache({
      createClient: async () => {
        created += 1;
        const client = fakeClient();
        clients.push(client);
        return client;
      },
      now: () => 0,
    });

    await cache.withClient(baseProfile, (client) => client);
    await cache.invalidate({ ...baseProfile, bucket: 'ignored-for-key' });
    expect(clients[0]!.destroyed).toBe(1);
    await cache.withClient(baseProfile, (client) => client);
    expect(created).toBe(2);
  });
});
