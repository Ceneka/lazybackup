import { z } from 'zod'

/** Body of `POST /api/recovery`. */
export const recoveryPostSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('importKit'), kit: z.string().min(1).max(20_000) }),
  z.object({ action: z.literal('requestInventory') }),
  z.object({ action: z.literal('fetch'), objectKey: z.string().min(1).max(2048) }),
  z.object({ action: z.literal('stage'), passphrase: z.string().min(1).max(1024) }),
])
