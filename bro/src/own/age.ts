import { createHash } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import * as age from 'age-encryption';
import { OwnError } from './errors';

const NO_MATCH = /no identity matched|no matching|identity matched/i;

/** Friend-facing copy for a key file that the passphrase does not open. */
export const BAD_PASSPHRASE = "That passphrase doesn't open this file";

/** Map age's "no key matched" to a friend-facing error. Other failures pass through. */
export function translateDecryptError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (NO_MATCH.test(message)) {
    return new OwnError(
      'wrong_key',
      'This backup was made with a different LazyBro key. Import the key you used for it, then try again.'
    );
  }
  return error instanceof Error ? error : new Error(message);
}

/**
 * Encrypt a plaintext file to one recipient, streaming. Returns the ciphertext
 * size and sha256, both needed before the upload headers can be sent.
 */
export async function sealFile(
  recipient: string,
  inPath: string,
  outPath: string,
  plainBytes: number
): Promise<{ bytes: number; sha256: string }> {
  const source = createReadStream(inPath);
  try {
    const encrypter = new age.Encrypter();
    encrypter.addRecipient(recipient);
    const input = Readable.toWeb(source) as unknown as ReadableStream<Uint8Array>;
    const encrypted = await encrypter.encrypt(input);
    const expected = encrypted.size(plainBytes);
    const hash = createHash('sha256');
    let bytes = 0;
    const tap = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        bytes += chunk.byteLength;
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(encrypted as never), tap, createWriteStream(outPath));
    if (bytes !== expected) {
      throw new Error(`Encryption produced ${bytes} bytes, expected ${expected}`);
    }
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    // Encryption can fail before it reads the source: never leave its file open.
    source.destroy();
  }
}

/** Encrypt a small in-memory payload (the manifest). */
export async function sealBytes(recipient: string, data: Uint8Array): Promise<Uint8Array> {
  const encrypter = new age.Encrypter();
  encrypter.addRecipient(recipient);
  return encrypter.encrypt(data);
}

/**
 * Decrypt a file with any of the identities. Resolves to a stream of plaintext.
 * The file is closed when the stream ends, fails or is cancelled, and at once
 * when no identity matches.
 */
export async function openFileStream(
  identities: string[],
  inPath: string
): Promise<ReadableStream<Uint8Array>> {
  const source = createReadStream(inPath);
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  let plain: ReadableStream<Uint8Array>;
  try {
    const input = Readable.toWeb(source) as unknown as ReadableStream<Uint8Array>;
    plain = (await decrypter.decrypt(input)) as unknown as ReadableStream<Uint8Array>;
  } catch (error) {
    source.destroy();
    throw translateDecryptError(error);
  }
  const reader = plain.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          source.destroy();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        source.destroy();
        controller.error(error);
      }
    },
    cancel(reason) {
      source.destroy();
      return reader.cancel(reason);
    },
  });
}

export async function openBytes(identities: string[], data: Uint8Array): Promise<Uint8Array> {
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  try {
    return await decrypter.decrypt(data);
  } catch (error) {
    throw translateDecryptError(error);
  }
}

/** Passphrase-wrapped bytes (the exported key file). Armored text in, armored text out. */
export async function sealWithPassphrase(passphrase: string, data: Uint8Array): Promise<string> {
  const encrypter = new age.Encrypter();
  encrypter.setPassphrase(passphrase);
  return age.armor.encode(await encrypter.encrypt(data));
}

export async function openWithPassphrase(passphrase: string, armored: string): Promise<Uint8Array> {
  let raw: Uint8Array;
  try {
    raw = age.armor.decode(armored);
  } catch {
    throw new OwnError('invalid', "That doesn't look like a LazyBro key file.");
  }
  const decrypter = new age.Decrypter();
  decrypter.addPassphrase(passphrase);
  try {
    return await decrypter.decrypt(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (NO_MATCH.test(message)) {
      throw new OwnError('bad_passphrase', BAD_PASSPHRASE);
    }
    throw new OwnError('invalid', "This key file couldn't be opened.");
  }
}

export async function removeFile(file: string): Promise<void> {
  await fs.rm(file, { force: true }).catch(() => {});
}
