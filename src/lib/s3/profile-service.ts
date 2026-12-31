import { db } from '@/lib/db';
import { backupConfigs, s3Profiles } from '@/lib/db/schema';
import type { AuthPermissionView } from '@/lib/auth/permissions';
import { assertCanAllowPrivateS3Endpoint } from '@/lib/auth/permissions';
import { invalidateS3ClientProfile, testS3Connection } from '@/lib/s3';
import {
  validateS3ProfileForWrite,
  type S3ProfileWriteIssue,
} from '@/lib/s3/bucket';
import { normalizeS3ProfileFields } from '@/lib/s3/normalize';
import { s3ProfileSchema, s3ProfileUpdateSchema } from '@/lib/s3/schema';
import { eq, or } from 'drizzle-orm';
import { nanoid } from 'nanoid';

export class S3ProfileNotFoundError extends Error {
  readonly status = 404;

  constructor(id?: string) {
    super(id ? `S3 profile not found: ${id}` : 'S3 profile not found');
    this.name = 'S3ProfileNotFoundError';
  }
}

export class S3ProfileValidationError extends Error {
  readonly status = 400;
  readonly issues: S3ProfileWriteIssue[];

  constructor(issues: S3ProfileWriteIssue[]) {
    super(issues[0]?.message ?? 'Invalid S3 profile');
    this.name = 'S3ProfileValidationError';
    this.issues = issues;
  }
}

export type S3ProfileBackupReference = {
  id: string;
  name: string;
  roles: Array<'source' | 'destination'>;
};

export class S3ProfileInUseError extends Error {
  readonly status = 409;
  readonly backups: S3ProfileBackupReference[];

  constructor(backups: S3ProfileBackupReference[]) {
    super('S3 profile is used by backups');
    this.name = 'S3ProfileInUseError';
    this.backups = backups;
  }
}

export function backupRolesForS3Profile(
  backup: { sourceS3ProfileId: string | null; destinationS3ProfileId: string | null },
  profileId: string
): Array<'source' | 'destination'> {
  const roles: Array<'source' | 'destination'> = [];
  if (backup.sourceS3ProfileId === profileId) roles.push('source');
  if (backup.destinationS3ProfileId === profileId) roles.push('destination');
  return roles;
}

export async function listS3Profiles() {
  return db.select().from(s3Profiles);
}

export async function getS3ProfileDetail(id: string) {
  const profile = await db.query.s3Profiles.findFirst({
    where: eq(s3Profiles.id, id),
  });
  if (!profile) throw new S3ProfileNotFoundError(id);

  const referencingBackups = await db.query.backupConfigs.findMany({
    where: or(
      eq(backupConfigs.sourceS3ProfileId, id),
      eq(backupConfigs.destinationS3ProfileId, id)
    ),
    columns: {
      id: true,
      name: true,
      sourceS3ProfileId: true,
      destinationS3ProfileId: true,
    },
  });

  return {
    profile,
    usedByBackups: referencingBackups.map((backup) => ({
      id: backup.id,
      name: backup.name,
      roles: backupRolesForS3Profile(backup, id),
    })),
  };
}

export async function createS3Profile(input: unknown, auth: AuthPermissionView) {
  const validatedData = s3ProfileSchema.parse(input);
  assertCanAllowPrivateS3Endpoint(auth, validatedData.allowPrivateEndpoint, false);
  const writeIssues = validateS3ProfileForWrite(validatedData);
  if (writeIssues.length > 0) throw new S3ProfileValidationError(writeIssues);

  const newProfile = {
    id: nanoid(),
    ...validatedData,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await db.insert(s3Profiles).values(newProfile);
  return newProfile;
}

export async function updateS3Profile(id: string, input: unknown, auth: AuthPermissionView) {
  const parsed = s3ProfileUpdateSchema.parse(input);

  const existing = await db.query.s3Profiles.findFirst({
    where: eq(s3Profiles.id, id),
  });
  if (!existing) throw new S3ProfileNotFoundError(id);

  assertCanAllowPrivateS3Endpoint(
    auth,
    parsed.allowPrivateEndpoint,
    existing.allowPrivateEndpoint
  );
  const allowPrivateEndpoint =
    parsed.allowPrivateEndpoint ?? existing.allowPrivateEndpoint ?? false;

  // Validate the incoming values only: an old invalid bucket/endpoint must not
  // block unrelated edits (or fixing it one field at a time).
  const writeIssues = validateS3ProfileForWrite({
    ...(parsed.bucket !== undefined ? { bucket: parsed.bucket } : {}),
    ...(parsed.endpoint !== undefined ? { endpoint: parsed.endpoint } : {}),
    allowPrivateEndpoint,
  });
  if (writeIssues.length > 0) throw new S3ProfileValidationError(writeIssues);

  const secretAccessKey =
    parsed.secretAccessKey && parsed.secretAccessKey.trim()
      ? parsed.secretAccessKey
      : existing.secretAccessKey;

  const normalized = normalizeS3ProfileFields({
    ...existing,
    ...(parsed.name !== undefined ? { name: parsed.name } : {}),
    ...(parsed.endpoint !== undefined ? { endpoint: parsed.endpoint } : {}),
    ...(parsed.region !== undefined ? { region: parsed.region } : {}),
    ...(parsed.bucket !== undefined ? { bucket: parsed.bucket } : {}),
    ...(parsed.accessKeyId !== undefined ? { accessKeyId: parsed.accessKeyId } : {}),
    ...(parsed.forcePathStyle !== undefined
      ? { forcePathStyle: parsed.forcePathStyle }
      : {}),
    allowPrivateEndpoint,
    secretAccessKey,
  });

  await db
    .update(s3Profiles)
    .set({
      name: normalized.name,
      endpoint: normalized.endpoint,
      region: normalized.region ?? 'us-east-1',
      bucket: normalized.bucket,
      accessKeyId: normalized.accessKeyId,
      secretAccessKey: normalized.secretAccessKey ?? existing.secretAccessKey,
      forcePathStyle: normalized.forcePathStyle ?? existing.forcePathStyle ?? true,
      allowPrivateEndpoint,
      updatedAt: new Date(),
    })
    .where(eq(s3Profiles.id, id));
  await invalidateS3ClientProfile(existing);

  const updated = await db.query.s3Profiles.findFirst({
    where: eq(s3Profiles.id, id),
  });
  return updated;
}

export async function deleteS3Profile(id: string) {
  const existing = await db.query.s3Profiles.findFirst({
    where: eq(s3Profiles.id, id),
  });
  if (!existing) throw new S3ProfileNotFoundError(id);

  const referencingBackups = await db.query.backupConfigs.findMany({
    where: or(
      eq(backupConfigs.sourceS3ProfileId, id),
      eq(backupConfigs.destinationS3ProfileId, id)
    ),
    columns: {
      id: true,
      name: true,
      sourceS3ProfileId: true,
      destinationS3ProfileId: true,
    },
  });
  if (referencingBackups.length > 0) {
    throw new S3ProfileInUseError(
      referencingBackups.map((backup) => ({
        id: backup.id,
        name: backup.name,
        roles: backupRolesForS3Profile(backup, id),
      }))
    );
  }

  await db.delete(s3Profiles).where(eq(s3Profiles.id, id));
  await invalidateS3ClientProfile(existing);
  return existing;
}

export async function testStoredS3Profile(id: string) {
  const profile = await db.query.s3Profiles.findFirst({
    where: eq(s3Profiles.id, id),
  });
  if (!profile) throw new S3ProfileNotFoundError(id);
  await testS3Connection(profile);
  return { success: true, message: 'S3 connection OK' };
}

export async function testAdHocS3Profile(input: unknown, auth: AuthPermissionView) {
  const validatedData = s3ProfileSchema.parse(input);
  assertCanAllowPrivateS3Endpoint(auth, validatedData.allowPrivateEndpoint, false);
  await testS3Connection(validatedData);
  return { success: true, message: 'S3 connection OK' };
}
