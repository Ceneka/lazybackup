import { z } from 'zod';

/**
 * Pure codec for recovery kits (no DB import, safe for client bundles).
 * Recovery kit: enough to recreate a peer row (same id, same inbound token) on
 * a fresh instance so the friend's agent reconnects without re-pairing.
 * The token is a secret; the kit is shown once and never logged.
 */
export const RECOVERY_KIT_PREFIX = 'lbrk1.';

const PEER_TOKEN_PATTERN = /^lbpeer_[0-9a-f]{64}$/;

export const recoveryKitSchema = z.object({
  v: z.literal(1),
  peerId: z.string().min(1).max(200),
  name: z.string().max(200),
  token: z.string().regex(PEER_TOKEN_PATTERN),
  quotaBytes: z.number().int().nonnegative(),
  transport: z.enum(['mailbox', 'direct']),
  remotePeerId: z.string().max(200).nullable(),
  remoteBaseUrl: z.string().max(2048),
  createdAt: z.iso.datetime(),
});

export type RecoveryKit = z.infer<typeof recoveryKitSchema>;

export type RecoveryKitInput = Omit<RecoveryKit, 'v'>;

export function encodeRecoveryKit(kit: RecoveryKitInput): string {
  const payload: RecoveryKit = { v: 1, ...kit };
  // Validate on encode too so a malformed kit is never handed out.
  const checked = recoveryKitSchema.parse(payload);
  const json = JSON.stringify(checked);
  return `${RECOVERY_KIT_PREFIX}${Buffer.from(json, 'utf8').toString('base64url')}`;
}

/**
 * Accepts the kit alone or embedded in surrounding text (chat, email, notes).
 * The first `lbrk1.` token wins.
 */
export function decodeRecoveryKit(text: string): RecoveryKit {
  const match = text.match(/lbrk1\.([A-Za-z0-9_-]+)/);
  if (!match?.[1]) {
    throw new Error('Recovery kit not found. Paste the full kit text.');
  }
  let parsed: unknown;
  try {
    const json = Buffer.from(match[1], 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    throw new Error('Recovery kit is incomplete or corrupted.');
  }
  const result = recoveryKitSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error('Recovery kit is incomplete or corrupted.');
  }
  return result.data;
}
