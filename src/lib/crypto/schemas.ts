import { z } from 'zod'
import { MIN_WRAP_PASSPHRASE_LENGTH } from '@/lib/crypto/constants'
import { normalizePassphrase } from '@/lib/crypto/passphrase'

export const vaultStepUpFields = {
  currentPassword: z.string().optional(),
  stepUpToken: z.string().min(20).optional(),
}

/** Body of `POST /api/encryption`. */
export const encryptionPostSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('generate'),
    label: z.string().optional(),
    ...vaultStepUpFields,
  }),
  z.object({
    action: z.literal('import'),
    identity: z.string().min(20, 'Identity is required'),
    label: z.string().optional(),
    ...vaultStepUpFields,
  }),
  z.object({
    action: z.literal('reveal'),
    keyId: z.string().min(1),
    ...vaultStepUpFields,
  }),
  z.object({
    action: z.literal('exportPassphrase'),
    keyId: z.string().min(1),
    passphrase: z
      .string()
      .refine(
        (value) => normalizePassphrase(value).length >= MIN_WRAP_PASSPHRASE_LENGTH,
        `Passphrase must be at least ${MIN_WRAP_PASSPHRASE_LENGTH} characters`
      ),
    ...vaultStepUpFields,
  }),
  z.object({
    action: z.literal('acknowledgeExport'),
    keyId: z.string().min(1),
  }),
  z.object({
    action: z.literal('setActive'),
    keyId: z.string().min(1),
    ...vaultStepUpFields,
  }),
  z.object({
    action: z.literal('setStatus'),
    keyId: z.string().min(1),
    status: z.enum(['retired', 'compromised']),
    ...vaultStepUpFields,
  }),
  z.object({
    action: z.literal('updateLabel'),
    keyId: z.string().min(1),
    label: z.string().min(1),
  }),
  z.object({
    action: z.literal('deleteKey'),
    keyId: z.string().min(1),
    /** Delete it even though stored encrypted runs may need it. */
    force: z.boolean().optional(),
    ...vaultStepUpFields,
  }),
  z.object({
    action: z.literal('addRecovery'),
    label: z.string().optional(),
    recipient: z.string().min(10),
    ...vaultStepUpFields,
  }),
  z.object({
    action: z.literal('deleteRecovery'),
    id: z.string().min(1),
    ...vaultStepUpFields,
  }),
  z.object({ action: z.literal('clear'), ...vaultStepUpFields }),
])
