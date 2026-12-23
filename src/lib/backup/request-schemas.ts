import { z } from 'zod'
import { restoreHistorySchema } from './history-schema'

/** Body of `POST /api/backups/:id/verify`. */
export const verifyBodySchema = z.object({
  readData: z.boolean().optional(),
  wait: z.boolean().optional(),
})

/** Body of `POST /api/backups/:id/repair`. */
export const repairBodySchema = z.object({
  confirm: z.literal(true),
})

/** Body of `POST /api/backups/:id/restore-test`. */
export const restoreTestBodySchema = z.object({
  historyId: z.string().min(1).nullable().optional(),
  wait: z.boolean().optional(),
})

/**
 * Docs-only body of `POST /api/backups/start`. The route parses the JSON by
 * hand: malformed JSON is 400 but a missing/non-string `configId` is 404, so it
 * does not use this schema.
 */
export const startBackupSchema = z.object({
  configId: z.string().min(1),
})

/**
 * Docs-only body of `POST /api/history/:id/restore`. The route parses
 * `restoreHistorySchema` and reads `wait` (or `?wait=1`) and `retry` from the
 * raw body separately.
 */
export const restoreRequestSchema = restoreHistorySchema.extend({
  wait: z.boolean().optional(),
  retry: z.boolean().optional(),
})
