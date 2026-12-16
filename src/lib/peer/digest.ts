import { createHash, timingSafeEqual } from 'crypto';
import { createReadStream } from 'fs';

export function sha256Buffer(data: Buffer | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export async function sha256File(
  filePath: string,
  options?: { signal?: AbortSignal }
): Promise<string> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  const onAbort = () => {
    stream.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      hash.update(chunk);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  signal?.throwIfAborted();
  return hash.digest('hex');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(left) || !/^[0-9a-f]{64}$/.test(right)) {
    return false;
  }
  const ba = Buffer.from(left, 'hex');
  const bb = Buffer.from(right, 'hex');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Verify a local ciphertext matches the digest recorded at land time.
 * Skips when no expected digest is stored (legacy history rows).
 */
export async function assertFileSha256(
  filePath: string,
  expectedHex: string | null | undefined,
  label = 'artifact',
  options?: { signal?: AbortSignal }
): Promise<void> {
  options?.signal?.throwIfAborted();
  if (!expectedHex?.trim()) return;
  const actual = await sha256File(filePath, { signal: options?.signal });
  options?.signal?.throwIfAborted();
  if (!timingSafeEqualHex(actual, expectedHex)) {
    throw new Error(
      `${label} SHA-256 mismatch: expected ${expectedHex.trim().toLowerCase()}, got ${actual}`
    );
  }
}
