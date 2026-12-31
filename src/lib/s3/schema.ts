import { z } from 'zod';
import { normalizeS3ProfileFields } from './normalize';

const s3ProfileBaseSchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  endpoint: z.string().trim().url('Endpoint must be a valid URL'),
  region: z.string().trim().min(1).default('us-east-1'),
  bucket: z.string().trim().min(1, 'Bucket is required'),
  accessKeyId: z.string().trim().min(1, 'Access key is required'),
  secretAccessKey: z.string().trim().min(1, 'Secret key is required'),
  forcePathStyle: z.boolean().default(true),
  allowPrivateEndpoint: z.boolean().default(false),
});

export const s3ProfileSchema = s3ProfileBaseSchema.transform((data) =>
  normalizeS3ProfileFields(data)
);

/**
 * Update: every field optional (omitted keeps the stored value); blank or
 * omitted secretAccessKey keeps the existing secret. Runs through the same
 * field validation as create for the keys present.
 */
export const s3ProfileUpdateSchema = z
  .object({
    name: s3ProfileBaseSchema.shape.name.optional(),
    endpoint: s3ProfileBaseSchema.shape.endpoint.optional(),
    region: z.string().trim().min(1).optional(),
    bucket: s3ProfileBaseSchema.shape.bucket.optional(),
    accessKeyId: s3ProfileBaseSchema.shape.accessKeyId.optional(),
    secretAccessKey: z.string().optional(),
    forcePathStyle: z.boolean().optional(),
    allowPrivateEndpoint: z.boolean().optional(),
  });
