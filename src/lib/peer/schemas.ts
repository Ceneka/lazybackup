import { z } from 'zod'
import { REMOTE_LAST_ERROR_MAX } from '@/lib/peer/reports'

const MAX_BYTES = 1_000_000_000_000_000 // 1 PB, far above any real quota
const MAX_PENDING = 1_000_000
const PEER_INVENTORY_MAX_OBJECTS = 20_000
const STORE_CHECK_MAX_KEYS = 100
const DELETED_KEYS_MAX = 500
const DELETED_KEY_MAX_CHARS = 512
const CHECK_RESULTS_MAX = 500

/** Body of `POST /api/peers`. */
export const peerAdminPostSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('setBaseUrl'),
    baseUrl: z.string().min(1),
  }),
  z.object({
    action: z.literal('createInvite'),
    label: z.string().min(1).max(80).default('LazyBackup'),
    quotaGb: z.coerce.number().min(1).max(100000),
  }),
  z.object({
    action: z.literal('acceptInvite'),
    inviteCode: z.string().min(10),
    label: z.string().min(1).max(80).default('LazyBackup'),
  }),
  z.object({
    action: z.literal('cancelInvite'),
    inviteId: z.string().min(1),
  }),
  z.object({
    action: z.literal('revokePeer'),
    peerId: z.string().min(1),
  }),
  z.object({
    action: z.literal('renamePeer'),
    peerId: z.string().min(1),
    name: z.string().min(1).max(80),
  }),
  z.object({
    action: z.literal('removePeer'),
    peerId: z.string().min(1),
    deleteNow: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('purgePeer'),
    peerId: z.string().min(1),
  }),
  z.object({
    action: z.literal('recoveryKit'),
    peerId: z.string().min(1),
    /** Fresh step-up proof: current password, or a stepUpToken from the passkey flow. */
    currentPassword: z.string().optional(),
    stepUpToken: z.string().min(20).optional(),
  }),
  z.object({
    action: z.literal('syncNow'),
    peerId: z.string().min(1),
  }),
  z.object({
    action: z.literal('requestInventory'),
    peerId: z.string().min(1),
  }),
  z.object({
    action: z.literal('setStoreLimit'),
    peerId: z.string().min(1),
    /** Owner cap in GB; null restores the agreed quota. */
    storeLimitGb: z.number().positive().max(100000).nullable(),
  }),
  z.object({
    action: z.literal('setAcceptBackups'),
    peerId: z.string().min(1),
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal('purgeStoredBackups'),
    peerId: z.string().min(1),
  }),
])

/** Body of `POST /api/peers/pair` (public, authenticated by invite code + secret). */
export const peerPairSchema = z.object({
  code: z.string().min(1),
  secret: z.string().min(1),
  acceptor: z.object({
    peerId: z.string().min(1),
    /** Required for mode=host; omit for LazyBro client */
    baseUrl: z.union([z.string().url(), z.literal('')]).optional(),
    mode: z.enum(['client', 'host']).optional().default('host'),
    label: z.string().min(1).max(80),
    inboundToken: z.string().min(20),
    quotaBytes: z.number().int().positive(),
    /** Stable LazyBro client id (base64url, 43 chars); lets a re-pair reuse this row. */
    clientId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/, 'must be 43 base64url characters')
      .optional(),
  }),
})

/** Body of `POST /api/peers/recall`. */
export const peerRecallSchema = z.object({
  peerId: z.string().min(1),
  objectKey: z.string().min(1),
  historyId: z.string().optional(),
  /** Max ms to wait for Bro (default 15min). Soft 202 if still pending. */
  waitMs: z.number().int().positive().max(60 * 60 * 1000).optional(),
  /** Forget a previously failed recall and ask the friend again. */
  retry: z.boolean().optional(),
})

/** Body of `POST /api/peers/tailscale`. */
export const peerTailscalePostSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('useSuggestedUrl'),
  }),
  z.object({
    action: z.literal('join'),
    authKey: z.string().min(10),
    /** Also save suggested URL as instance base URL when connected */
    setInstanceUrl: z.boolean().optional().default(true),
  }),
])

/** Body of `POST /api/peers/store/delete`. */
export const peerStoreDeleteSchema = z.object({
  keys: z
    .array(z.string().min(1).max(DELETED_KEY_MAX_CHARS))
    .min(1)
    .max(DELETED_KEYS_MAX),
})

/** Body of `POST /api/peers/store/check`. */
export const peerStoreCheckSchema = z.object({
  keys: z.array(z.string().min(1).max(1024)).min(1).max(STORE_CHECK_MAX_KEYS),
  hash: z.boolean().optional(),
})

/** Body of `POST /api/peers/agent/ack`. */
export const peerAgentAckSchema = z.object({
  key: z.string().min(1),
  size: z.number().int().nonnegative().optional(),
  sha256: z.string().min(1).optional(),
  exists: z.boolean().optional(),
})

const peerCheckResultSchema = z.object({
  id: z.string().min(1).max(128),
  key: z.string().min(1).max(1024),
  exists: z.boolean(),
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
  error: z.string().max(1000).optional(),
})

/** Body of `POST /api/peers/agent/check`. */
export const peerAgentCheckSchema = z.object({
  results: z.array(peerCheckResultSchema).min(1).max(CHECK_RESULTS_MAX),
})

const peerInventoryObjectKeySchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((k) => !k.startsWith('/'), 'Key must not start with /')
  .refine((k) => !k.includes('\\'), 'Key must not contain backslashes')
  .refine((k) => !k.includes('\0'), 'Key must not contain NUL')
  .refine((k) => !k.split('/').includes('..'), 'Key must not contain .. segments')

/** Body of `POST /api/peers/agent/inventory`. */
export const peerAgentInventorySchema = z.object({
  objects: z
    .array(
      z.object({
        key: peerInventoryObjectKeySchema,
        size: z.number().int().nonnegative(),
        mtime: z.number().int().nonnegative(),
      })
    )
    .max(PEER_INVENTORY_MAX_OBJECTS),
})

/** Body of `POST /api/peers/agent/ping`. */
export const peerAgentPingSchema = z.object({
  usedBytes: z.number().int().nonnegative().max(MAX_BYTES).optional(),
  quotaBytes: z.number().int().nonnegative().max(MAX_BYTES).optional(),
  pendingPulls: z.number().int().nonnegative().max(MAX_PENDING).optional(),
  pendingRecalls: z.number().int().nonnegative().max(MAX_PENDING).optional(),
  lastSyncAt: z
    .string()
    .max(64)
    .refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid ISO timestamp')
    .optional()
    .nullable(),
  // Truncate rather than reject: a long log line must not break reporting.
  lastError: z
    .string()
    .max(4000)
    .optional()
    .nullable()
    .transform((value) => value?.slice(0, REMOTE_LAST_ERROR_MAX) ?? null),
  appVersion: z
    .string()
    .max(64)
    .optional()
    .nullable()
    .transform((value) => value?.slice(0, 64) ?? null),
  // Optional capabilities (e.g. ['object-check']); absent clears the stored list.
  features: z
    .array(z.string().trim().min(1).max(64))
    .max(16)
    .optional(),
})
