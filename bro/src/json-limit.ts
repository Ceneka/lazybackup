/**
 * Parse JSON from the host with a hard byte ceiling.
 *
 * The host is the other side of the trust boundary: work lists, pairing
 * responses and error bodies are attacker-controlled if the host is
 * malicious. `response.json()` buffers without limit.
 */

/** Ceiling for small local-API request bodies (settings, pairing, toggles). */
export const SMALL_JSON_BODY_BYTES = 64 * 1024;

export class JsonLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsonLimitError';
  }
}

export async function readCappedJson(
  response: Response,
  maxBytes: number
): Promise<unknown> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new JsonLimitError('Invalid JSON size limit');
  }

  const rawLength = response.headers.get('content-length')?.trim();
  if (rawLength && /^\d+$/.test(rawLength)) {
    const declared = Number(rawLength);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new JsonLimitError(`Response exceeds the ${maxBytes} byte JSON limit`);
    }
  }

  if (!response.body) {
    throw new JsonLimitError('Response body is missing');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new JsonLimitError(`Response exceeds the ${maxBytes} byte JSON limit`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }

  return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'));
}

/**
 * Parse a local-API request body with a byte ceiling. An empty body reads as
 * `{}` so bodyless POSTs still work. Invalid JSON throws SyntaxError.
 */
export async function readRequestJson(request: Request, maxBytes: number): Promise<unknown> {
  const declared = request.headers.get('content-length')?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await request.body?.cancel().catch(() => {});
    throw new JsonLimitError(`Request exceeds the ${maxBytes} byte limit`);
  }
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new JsonLimitError(`Request exceeds the ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  if (!text.trim()) return {};
  return JSON.parse(text);
}
