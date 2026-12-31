import { z } from 'zod'

/** In-memory S3 connection typed on /recover; never saved to the database. */
export const recoveryS3ConnectionSchema = z.object({
  endpoint: z.string().trim().min(1).max(2048),
  region: z.string().trim().max(64).optional(),
  bucket: z.string().trim().min(1).max(255),
  accessKeyId: z.string().trim().min(1).max(512),
  secretAccessKey: z.string().trim().min(1).max(1024),
  prefix: z.string().max(2048).optional(),
  allowPrivateEndpoint: z.boolean().optional(),
})

/** In-memory SSH connection typed on /recover; never saved to the database. */
export const recoverySshConnectionSchema = z.object({
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  username: z.string().trim().min(1).max(128),
  authType: z.enum(['password', 'key']),
  password: z.string().max(1024).optional(),
  privateKey: z.string().max(16_384).optional(),
  path: z.string().trim().min(1).max(2048),
})

export type RecoveryS3Connection = z.infer<typeof recoveryS3ConnectionSchema>
export type RecoverySshConnection = z.infer<typeof recoverySshConnectionSchema>

/** Query of `POST /api/recovery/upload?name=…`. */
export const recoveryUploadQuerySchema = z.object({
  name: z.string().min(1).max(255),
})

/** Body of `POST /api/recovery`. */
export const recoveryPostSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('importKit'), kit: z.string().min(1).max(20_000) }),
  z.object({ action: z.literal('requestInventory') }),
  z.object({ action: z.literal('fetch'), objectKey: z.string().min(1).max(2048) }),
  z.object({ action: z.literal('listS3'), connection: recoveryS3ConnectionSchema }),
  z.object({ action: z.literal('listSsh'), connection: recoverySshConnectionSchema }),
  z.object({
    action: z.literal('downloadS3'),
    connection: recoveryS3ConnectionSchema,
    objectKey: z.string().min(1).max(2048),
    sizeBytes: z.number().int().nonnegative().optional(),
  }),
  z.object({
    action: z.literal('downloadSsh'),
    connection: recoverySshConnectionSchema,
    objectKey: z.string().min(1).max(2048),
    sizeBytes: z.number().int().nonnegative().optional(),
  }),
  z.object({ action: z.literal('cancel') }),
  z.object({ action: z.literal('discard') }),
  z.object({ action: z.literal('stage'), passphrase: z.string().max(1024).optional() }),
])
