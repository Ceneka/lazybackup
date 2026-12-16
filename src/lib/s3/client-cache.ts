import type { S3Client } from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import { normalizeS3ProfileFields } from '@/lib/s3/normalize';

export type S3CacheProfile = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean | null;
  allowPrivateEndpoint?: boolean | null;
};

/** Idle clients are dropped after 5 min without a use. */
export const S3_CLIENT_IDLE_TTL_MS = 5 * 60 * 1000;
/**
 * Hard ceiling on a cached client's lifetime: its transport pins the DNS
 * answers resolved by `assertS3EndpointAllowed`, so re-resolve periodically.
 */
export const S3_CLIENT_MAX_AGE_MS = 15 * 60 * 1000;

export type S3ClientCacheOptions = {
  createClient: (profile: S3CacheProfile) => Promise<S3Client>;
  now?: () => number;
  idleTtlMs?: number;
  maxAgeMs?: number;
};

export type S3ClientLease = {
  client: S3Client;
  release: () => void;
};

type CacheEntry = {
  key: string;
  promise: Promise<S3Client>;
  client: S3Client | null;
  createdAt: number;
  lastUsedAt: number;
  activeUses: number;
  retired: boolean;
  destroyed: boolean;
};

export type S3ClientCache = {
  acquire(profile: S3CacheProfile): Promise<S3ClientLease>;
  withClient<T>(
    profile: S3CacheProfile,
    fn: (client: S3Client) => Promise<T> | T
  ): Promise<T>;
  invalidate(profile: S3CacheProfile): Promise<void>;
  clear(): Promise<void>;
};

/** Hash of the normalized fields that determine an S3 client and its pinned transport. */
export function s3ClientCacheKey(profile: S3CacheProfile): string {
  const normalized = normalizeS3ProfileFields(profile);
  const material = {
    endpoint: normalized.endpoint,
    region: normalized.region || 'us-east-1',
    accessKeyId: normalized.accessKeyId,
    secretAccessKey: normalized.secretAccessKey ?? '',
    forcePathStyle: profile.forcePathStyle !== false,
    allowPrivateEndpoint: profile.allowPrivateEndpoint === true,
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

/**
 * Reference-counted cache of S3 clients keyed by their effective profile.
 * Concurrent acquisitions of the same key share one in-flight creation (a
 * failed creation is never cached). Expired entries are retired and destroyed
 * once their last active use releases them.
 */
export function createS3ClientCache(options: S3ClientCacheOptions): S3ClientCache {
  const createClient = options.createClient;
  const now = options.now ?? Date.now;
  const idleTtlMs = options.idleTtlMs ?? S3_CLIENT_IDLE_TTL_MS;
  const maxAgeMs = options.maxAgeMs ?? S3_CLIENT_MAX_AGE_MS;
  const entries = new Map<string, CacheEntry>();

  const destroyEntry = (entry: CacheEntry): void => {
    if (entry.destroyed) return;
    entry.destroyed = true;
    try {
      entry.client?.destroy();
    } catch {
      // A failed destroy must not break release/cleanup.
    }
  };

  const expireEntry = (entry: CacheEntry): void => {
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    entry.retired = true;
    if (entry.activeUses === 0) destroyEntry(entry);
  };

  const isExpired = (entry: CacheEntry, at: number): boolean =>
    at - entry.createdAt >= maxAgeMs ||
    (entry.activeUses === 0 && at - entry.lastUsedAt >= idleTtlMs);

  const sweepExpired = (at: number): void => {
    for (const entry of [...entries.values()]) {
      if (isExpired(entry, at)) expireEntry(entry);
    }
  };

  const acquire = async (profile: S3CacheProfile): Promise<S3ClientLease> => {
    const normalized = normalizeS3ProfileFields(profile);
    const key = s3ClientCacheKey(normalized);
    const at = now();
    sweepExpired(at);

    let entry = entries.get(key);
    if (!entry) {
      const created: CacheEntry = {
        key,
        promise: Promise.resolve() as unknown as Promise<S3Client>,
        client: null,
        createdAt: at,
        lastUsedAt: at,
        activeUses: 0,
        retired: false,
        destroyed: false,
      };
      created.promise = Promise.resolve()
        .then(() => createClient(normalized))
        .then(
          (client) => {
            created.client = client;
            return client;
          },
          (error) => {
            if (entries.get(key) === created) entries.delete(key);
            throw error;
          }
        );
      entries.set(key, created);
      entry = created;
    }

    entry.activeUses += 1;
    entry.lastUsedAt = at;
    let client: S3Client;
    try {
      client = await entry.promise;
    } catch (error) {
      entry.activeUses -= 1;
      if (entry.activeUses === 0 && (entry.retired || entry.destroyed)) {
        if (entries.get(entry.key) === entry) entries.delete(entry.key);
        destroyEntry(entry);
      }
      throw error;
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const releaseAt = now();
      entry.activeUses = Math.max(0, entry.activeUses - 1);
      entry.lastUsedAt = releaseAt;
      if (entry.activeUses === 0) {
        if (entry.retired || isExpired(entry, releaseAt)) {
          if (entries.get(entry.key) === entry) entries.delete(entry.key);
          destroyEntry(entry);
        }
      }
    };
    return { client, release };
  };

  return {
    acquire,
    async withClient(profile, fn) {
      const lease = await acquire(profile);
      try {
        return await fn(lease.client);
      } finally {
        lease.release();
      }
    },
    async invalidate(profile) {
      const key = s3ClientCacheKey(normalizeS3ProfileFields(profile));
      const entry = entries.get(key);
      if (entry) expireEntry(entry);
    },
    async clear() {
      for (const entry of [...entries.values()]) expireEntry(entry);
      entries.clear();
    },
  };
}
