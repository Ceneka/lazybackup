import { z } from 'zod'
import { NOTIFICATION_EVENT_TYPES } from './events'

const webhookConfigSchema = z.object({
  url: z.string(),
  method: z.enum(['GET', 'POST', 'PUT']).optional(),
  headersRaw: z.string().optional(),
  headers: z.string().optional(),
  bodyTemplate: z.string().optional(),
  body: z.string().optional(),
})

const emailConfigSchema = z.object({
  host: z.string(),
  port: z.union([z.number(), z.string()]),
  tls: z.enum(['none', 'starttls', 'implicit']),
  user: z.string().nullable().optional(),
  password: z.string().nullable().optional(),
  from: z.string(),
  to: z.union([z.array(z.string()), z.string()]),
})

export const notificationChannelCreateSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('webhook'),
    name: z.string().min(1).max(80),
    enabled: z.boolean().optional(),
    config: webhookConfigSchema,
    events: z.array(z.enum(NOTIFICATION_EVENT_TYPES)).optional(),
  }),
  z.object({
    type: z.literal('email'),
    name: z.string().min(1).max(80),
    enabled: z.boolean().optional(),
    config: emailConfigSchema,
    events: z.array(z.enum(NOTIFICATION_EVENT_TYPES)).optional(),
  }),
])

export const notificationChannelUpdateSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  events: z.array(z.enum(NOTIFICATION_EVENT_TYPES)).optional(),
})

export type NotificationChannelCreateInput = z.infer<typeof notificationChannelCreateSchema>
export type NotificationChannelUpdateInput = z.infer<typeof notificationChannelUpdateSchema>

export const notificationChannelTestSchema = z.object({
  id: z.string().optional(),
  type: z.enum(['webhook', 'email']),
  config: z.record(z.string(), z.unknown()),
})
