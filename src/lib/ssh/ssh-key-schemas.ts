import { z } from 'zod'

/** Body of `POST /api/ssh-keys`. */
export const sshKeyCreateSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  privateKeyPath: z.string().optional(),
  publicKeyPath: z.string().optional(),
  privateKeyContent: z.string().optional(),
})

/** Body of `PUT /api/ssh-keys/:id`; omitted or blank material keeps the stored one. */
export const sshKeyUpdateSchema = z.object({
  name: z.string().min(1, 'Name is required').optional(),
  privateKeyPath: z.string().optional(),
  publicKeyPath: z.string().optional(),
  privateKeyContent: z.string().optional(),
})

/** Body of `POST /api/ssh-keys/generate`. */
export const sshKeyGenerateSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  /** Created from a server/Git form: removed if nothing uses it within 24 h. */
  provisional: z.boolean().optional(),
})
