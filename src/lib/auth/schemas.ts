import { z } from 'zod'

/** Body of `POST /api/auth/login`. */
export const loginSchema = z.object({
  password: z.string().min(1, 'Password is required'),
})

/** Body of `POST /api/auth/password` (set / change / remove). */
export const passwordSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('set'),
    password: z.string().min(1),
  }),
  z.object({
    action: z.literal('change'),
    currentPassword: z.string().min(1),
    password: z.string().min(1),
    /** Optional: revoke every active API token after the change (default off). */
    revokeApiTokens: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('remove'),
    currentPassword: z.string().min(1),
  }),
])

/** Body of `POST /api/auth/setup`. */
export const setupSchema = z.union([
  z.object({
    skip: z.literal(true),
  }),
  z.object({
    password: z.string().min(1),
    skip: z.literal(true).optional(),
  }),
])

/** Body of `POST /api/auth/webauthn/login`. */
export const webauthnLoginVerifySchema = z.object({
  response: z.unknown(),
})

/** Body of `POST /api/auth/webauthn/register`. */
export const webauthnRegisterVerifySchema = z.object({
  response: z.unknown(),
  name: z.string().optional(),
  currentPassword: z.string().optional(),
  stepUpToken: z.string().min(20).optional(),
})

/** Body of `POST /api/auth/webauthn/step-up`. */
export const webauthnStepUpVerifySchema = z.object({ response: z.unknown() })

/** Body of `POST /api/api-tokens`. */
export const createApiTokenSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100),
  permissions: z.array(z.string()).optional(),
  currentPassword: z.string().optional(),
  stepUpToken: z.string().min(20).optional(),
})

/** Query parameters of `GET /api/audit`. */
export const auditQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  action: z.string().min(1).max(200).optional(),
  tokenId: z.string().min(1).max(200).optional(),
})
