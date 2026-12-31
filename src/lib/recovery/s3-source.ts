import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import fs from 'fs/promises';
import { createWriteStream } from 'fs';
import path from 'path';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import {
  createS3Client,
  listObjectsUnderPrefixWithClient,
  type S3ProfileConfig,
} from '@/lib/s3';
import { formatS3ConnectionError } from '@/lib/s3/normalize';
import { RecoveryError } from './errors';
import {
  filterRemoteRecoveryCandidates,
  isRemoteInstanceArchiveKey,
  type RecoveryCandidate,
} from './candidates';
import type { RecoveryS3Connection } from './schemas';
import { assertRecoveryDiskSpace } from './upload';

/** Turn the typed connection into the existing S3 profile shape (never saved). */
export function s3RecoveryProfile(connection: RecoveryS3Connection): S3ProfileConfig {
  const rawEndpoint = connection.endpoint.trim();
  const endpoint = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawEndpoint)
    ? rawEndpoint
    : `https://${rawEndpoint}`;
  return {
    endpoint,
    region: connection.region?.trim() || 'us-east-1',
    bucket: connection.bucket.trim(),
    accessKeyId: connection.accessKeyId.trim(),
    secretAccessKey: connection.secretAccessKey.trim(),
    forcePathStyle: true,
    allowPrivateEndpoint: connection.allowPrivateEndpoint === true,
  };
}

export function describeRecoveryS3Error(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/ALLOW_PRIVATE_S3_ENDPOINTS|private\/loopback|link-local|loopback\/private|metadata/i.test(raw)) {
    return `This S3 endpoint is on a local network. Tick “This storage is on my local network” if that is your own storage, then try again. (${raw})`;
  }
  return formatS3ConnectionError(error);
}

export async function listS3RecoveryArchives(
  connection: RecoveryS3Connection,
  options: { client?: S3Client; signal?: AbortSignal } = {}
): Promise<RecoveryCandidate[]> {
  const profile = s3RecoveryProfile(connection);
  let client = options.client;
  let created = false;
  if (!client) {
    try {
      client = await createS3Client(profile);
      created = true;
    } catch (error) {
      throw new RecoveryError(`Could not reach S3 storage: ${describeRecoveryS3Error(error)}`, 400);
    }
  }
  try {
    const objects = await listObjectsUnderPrefixWithClient(
      client,
      profile.bucket,
      connection.prefix ?? '',
      { signal: options.signal }
    );
    return filterRemoteRecoveryCandidates(
      objects.map((object) => ({
        key: object.key,
        size: object.size,
        mtime: object.lastModifiedMs,
      }))
    );
  } catch (error) {
    throw new RecoveryError(`Could not list S3 storage: ${describeRecoveryS3Error(error)}`, 400);
  } finally {
    if (created) client.destroy();
  }
}

export function assertRemoteArchiveKey(key: string): void {
  if (
    !isRemoteInstanceArchiveKey(key) ||
    key.startsWith('/') ||
    key.split('/').some((segment) => segment === '..' || segment === '.')
  ) {
    throw new RecoveryError(
      'Choose a LazyBackup instance archive (lazybackup-instance-*.tar.gz or .tar.gz.age).',
      400
    );
  }
}

export async function downloadS3RecoveryArchive(
  connection: RecoveryS3Connection,
  objectKey: string,
  destPath: string,
  options: {
    signal?: AbortSignal;
    onProgress?: (bytes: number) => void;
    expectedBytes?: number | null;
    client?: S3Client;
  } = {}
): Promise<{ size: number }> {
  assertRemoteArchiveKey(objectKey);
  const profile = s3RecoveryProfile(connection);
  if (options.expectedBytes && options.expectedBytes > 0) {
    await assertRecoveryDiskSpace(
      path.dirname(destPath),
      options.expectedBytes + 1024 * 1024
    );
  }
  let client = options.client;
  let created = false;
  if (!client) {
    try {
      client = await createS3Client(profile);
      created = true;
    } catch (error) {
      throw new RecoveryError(`Could not reach S3 storage: ${describeRecoveryS3Error(error)}`, 400);
    }
  }
  try {
    let result;
    try {
      result = await client.send(
        new GetObjectCommand({ Bucket: profile.bucket, Key: objectKey }),
        options.signal ? { abortSignal: options.signal } : undefined
      );
    } catch (error) {
      throw new RecoveryError(
        `Could not download the archive from S3: ${describeRecoveryS3Error(error)}`,
        400
      );
    }
    if (!result.Body) {
      throw new RecoveryError('S3 returned no data for this archive. Try again.', 400);
    }
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    let bytes = 0;
    const counter = new Transform({
      transform(chunk: Buffer | string, _encoding, callback) {
        bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
        options.onProgress?.(bytes);
        callback(null, chunk);
      },
    });
    const output = createWriteStream(destPath, { mode: 0o600 });
    try {
      if (options.signal) {
        await pipeline(result.Body as NodeJS.ReadableStream, counter, output, {
          signal: options.signal,
        });
      } else {
        await pipeline(result.Body as NodeJS.ReadableStream, counter, output);
      }
    } catch (error) {
      await fs.rm(destPath, { force: true }).catch(() => undefined);
      if (options.signal?.aborted) throw new RecoveryError('Download cancelled.', 400);
      throw new RecoveryError(
        `The download from S3 was interrupted: ${describeRecoveryS3Error(error)}`,
        400
      );
    }
    await fs.chmod(destPath, 0o600).catch(() => undefined);
    return { size: bytes };
  } finally {
    if (created) client.destroy();
  }
}
