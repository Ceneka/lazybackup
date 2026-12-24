import { z } from 'zod'

/** Single key/value write or delete input for `POST`/`DELETE /api/settings`. */
export const settingSchema = z.object({
  key: z.string().min(1, 'Key is required'),
  value: z.string().optional(),
})

/** Batch write: `{ settings: { key: value, … } }`. */
export const batchSettingsSchema = z.object({
  settings: z.record(z.string().min(1), z.string()),
})

/** Body of `POST /api/settings` (one setting or a batch). */
export const settingsBodySchema = z.union([batchSettingsSchema, settingSchema])

/** Body of `POST /api/settings/webhook-test` and `POST /api/settings/success-ping-test`. */
export const notificationTestBodySchema = z.object({
  url: z.string().optional(),
  method: z.enum(['GET', 'POST', 'PUT']).optional(),
  headers: z.string().optional(),
  body: z.string().optional(),
})
