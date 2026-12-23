import { z } from 'zod'

/** Body of `POST /api/servers/:id/exec`. */
export const serverExecSchema = z.object({
  command: z.string().min(1, 'Command is required').max(8000),
  confirm: z.boolean(),
  timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
})

/** Body of `POST`/`DELETE /api/servers/:id/authorize-key`. */
export const authorizeKeySchema = z.object({
  publicKey: z.string().min(1, 'publicKey is required').max(8_192),
})
