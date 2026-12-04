import { createHash, randomBytes } from 'crypto';
import { PEER_TOKEN_PREFIX } from './types';

export function hashPeerToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generatePeerToken(): { token: string; hash: string; prefix: string } {
  const token = `${PEER_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
  return {
    token,
    hash: hashPeerToken(token),
    prefix: token.slice(0, 12) + '…',
  };
}

export function generateInviteCode(): string {
  // Short, non-tech-friendly code (no ambiguous chars)
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

export function generateInviteSecret(): string {
  return randomBytes(24).toString('base64url');
}

export function hashInviteSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Compact invite payload for copy/paste (non-tech bro). */
export type InvitePayload = {
  v: 1;
  /** Remote base URL of the inviter */
  u: string;
  /** Invite code */
  c: string;
  /** Invite secret */
  s: string;
  /** Quota bytes */
  q: number;
  /** Inviter label */
  n: string;
};

export function encodeInvitePayload(payload: InvitePayload): string {
  const json = JSON.stringify(payload);
  return `lb1.${Buffer.from(json, 'utf8').toString('base64url')}`;
}

export function decodeInvitePayload(raw: string): InvitePayload {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('lb1.')) {
    throw new Error('Invalid invite code. Paste the full code your bro shared.');
  }
  let parsed: unknown;
  try {
    const json = Buffer.from(trimmed.slice(4), 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    // Never leak a raw JSON.parse / base64 error to the person pasting the code.
    throw new Error('Invite code is incomplete or corrupted.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invite code is incomplete or corrupted.');
  }
  const payload = parsed as Partial<InvitePayload>;
  if (
    payload.v !== 1 ||
    typeof payload.u !== 'string' ||
    !payload.u.trim() ||
    typeof payload.c !== 'string' ||
    !payload.c.trim() ||
    typeof payload.s !== 'string' ||
    !payload.s.trim() ||
    typeof payload.q !== 'number' ||
    !Number.isSafeInteger(payload.q) ||
    payload.q <= 0 ||
    typeof payload.n !== 'string'
  ) {
    throw new Error('Invite code is incomplete or corrupted.');
  }
  return payload as InvitePayload;
}

const ROTATED_PEER_TOKEN = /^lbpeer_[0-9a-f]{64}$/;

/**
 * Read the `rotateToken` hint a host attaches to ping/work responses while an
 * inbound-token rotation is pending. Anything malformed is ignored.
 */
export function parseRotatedToken(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const value = (body as { rotateToken?: unknown }).rotateToken;
  if (typeof value !== 'string' || !ROTATED_PEER_TOKEN.test(value)) return null;
  return value;
}

/**
 * The LazyBro stable client id is a secret proof of "this is the same install":
 * rows store only its SHA-256 (hex). Never store or return the raw value.
 */
export function hashRemoteClientId(clientId: string): string {
  return createHash('sha256').update(clientId).digest('hex');
}
