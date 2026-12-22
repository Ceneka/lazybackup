import { createHash } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import * as age from 'age-encryption';
import {
  decryptFileToPath,
  encryptFileToPath,
  stripAgeExtension,
} from './age';

export { ageEncryptedFileName, isAgeEncryptedPath, stripAgeExtension } from './age';

const STREAM_THRESHOLD = 16 * 1024 * 1024; // 16 MiB

/**
 * Encrypt `inputPath` → sibling or explicit out path with `.age` suffix.
 * Accepts one recipient or many (active + recovery).
 */
export async function encryptLocalFile(
  inputPath: string,
  recipients: string | string[],
  outPath?: string,
  options?: { signal?: AbortSignal }
): Promise<{ outPath: string; bytesIn: number; bytesOut: number; sha256: string }> {
  const dest = outPath ?? `${inputPath}.age`;
  const list = Array.isArray(recipients) ? recipients : [recipients];
  const stat = await fs.stat(inputPath);
  options?.signal?.throwIfAborted();

  if (stat.size <= STREAM_THRESHOLD) {
    const result = await encryptFileToPath(inputPath, dest, list);
    options?.signal?.throwIfAborted();
    return { outPath: dest, ...result };
  }

  const encrypter = new age.Encrypter();
  for (const recipient of list) {
    encrypter.addRecipient(recipient);
  }
  const inputStream = createReadStream(inputPath);
  const hash = createHash('sha256');
  let bytesOut = 0;
  const tee = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytesOut += chunk.length;
      callback(null, chunk);
    },
  });
  try {
    const webIn = Readable.toWeb(inputStream) as ReadableStream<Uint8Array>;
    const encryptedStream = await encrypter.encrypt(webIn);
    if (options?.signal) {
      await pipeline(Readable.fromWeb(encryptedStream as never), tee, createWriteStream(dest), {
        signal: options.signal,
      });
    } else {
      await pipeline(Readable.fromWeb(encryptedStream as never), tee, createWriteStream(dest));
    }
  } catch (error) {
    inputStream.destroy();
    await fs.unlink(dest).catch(() => {});
    throw error;
  }
  return { outPath: dest, bytesIn: stat.size, bytesOut, sha256: hash.digest('hex') };
}

/**
 * Decrypt an `.age` file into `outDir` (or beside the input), returning the plaintext path.
 * Accepts one identity or many (vault keys).
 */
export async function decryptLocalFile(
  inputPath: string,
  identities: string | string[],
  outPath?: string,
  options?: { signal?: AbortSignal }
): Promise<{ outPath: string; bytesOut: number }> {
  options?.signal?.throwIfAborted();
  const dest =
    outPath ??
    path.join(
      path.dirname(inputPath),
      stripAgeExtension(path.basename(inputPath))
    );
  if (dest === inputPath) {
    throw new Error('Decrypt output path must differ from input');
  }
  const result = await decryptFileToPath(inputPath, dest, identities, options);
  return { outPath: dest, ...result };
}

/**
 * Age-encrypt a byte stream to `recipients` on the fly (no file on either
 * side). Backpressure flows through the web-stream bridge; an error on
 * `input` errors the returned stream, and destroying the returned stream
 * cancels `input`.
 */
export async function encryptReadableStream(
  input: Readable,
  recipients: string | string[]
): Promise<Readable> {
  const list = Array.isArray(recipients) ? recipients : [recipients];
  if (list.length === 0) throw new Error('At least one age recipient is required');
  const encrypter = new age.Encrypter();
  for (const recipient of list) {
    encrypter.addRecipient(recipient);
  }
  try {
    const webIn = Readable.toWeb(input) as ReadableStream<Uint8Array>;
    const encrypted = await encrypter.encrypt(webIn);
    const output = Readable.fromWeb(encrypted as never);
    // Readable.fromWeb cancels the web stream on destroy, which reaches the
    // source through toWeb; destroy it directly as well so its resources
    // (range prefetches, SSH reads) are released promptly.
    output.once('close', () => {
      if (!input.destroyed) input.destroy();
    });
    return output;
  } catch (error) {
    input.destroy();
    throw error;
  }
}
