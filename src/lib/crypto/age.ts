import * as age from 'age-encryption';
import { createHash } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { normalizePassphrase, passphraseCandidates } from './passphrase';

export type AgeKeyPair = {
  identity: string;
  recipient: string;
};

/**
 * Parse and validate an age recipient via the age-encryption library
 * (Bech32 HRP + checksum, X25519 / hybrid / tag types).
 */
export function assertAgeRecipient(recipient: string): string {
  const trimmed = recipient.trim();
  if (!trimmed) {
    throw new Error('Recipient is required');
  }
  try {
    const encrypter = new age.Encrypter();
    encrypter.addRecipient(trimmed);
  } catch {
    throw new Error('Invalid age recipient (expected a Bech32 age1… public key)');
  }
  return trimmed;
}

export async function generateAgeKeyPair(): Promise<AgeKeyPair> {
  const identity = await age.generateIdentity();
  const recipient = await age.identityToRecipient(identity);
  return { identity, recipient };
}

export function ageEncryptedFileName(plainName: string): string {
  return plainName.endsWith('.age') ? plainName : `${plainName}.age`;
}

export function isAgeEncryptedPath(filePath: string): boolean {
  return filePath.endsWith('.age');
}

/** Strip a trailing `.age` for restore naming. */
export function stripAgeExtension(filePath: string): string {
  return filePath.endsWith('.age') ? filePath.slice(0, -4) : filePath;
}

function normalizeRecipients(recipients: string | string[]): string[] {
  const list = Array.isArray(recipients) ? recipients : [recipients];
  const unique = [...new Set(list.map((r) => r.trim()).filter(Boolean))];
  if (unique.length === 0) {
    throw new Error('At least one age recipient is required');
  }
  return unique;
}

function normalizeIdentities(identities: string | string[]): string[] {
  const list = Array.isArray(identities) ? identities : [identities];
  const unique = [...new Set(list.map((i) => i.trim()).filter(Boolean))];
  if (unique.length === 0) {
    throw new Error('At least one age identity is required');
  }
  return unique;
}

function makeEncrypter(recipients: string[]): age.Encrypter {
  const encrypter = new age.Encrypter();
  for (const recipient of recipients) {
    encrypter.addRecipient(recipient);
  }
  return encrypter;
}

function makeDecrypter(identities: string[]): age.Decrypter {
  const decrypter = new age.Decrypter();
  for (const identity of identities) {
    decrypter.addIdentity(identity);
  }
  return decrypter;
}

/**
 * Encrypt a local file to `outPath` (binary age format) using one or more recipients.
 */
export async function encryptFileToPath(
  inputPath: string,
  outPath: string,
  recipients: string | string[]
): Promise<{ bytesIn: number; bytesOut: number; sha256: string }> {
  const input = await fs.readFile(inputPath);
  const encrypter = makeEncrypter(normalizeRecipients(recipients));
  const ciphertext = await encrypter.encrypt(input);
  await fs.writeFile(outPath, ciphertext);
  return {
    bytesIn: input.byteLength,
    bytesOut: ciphertext.byteLength,
    sha256: createHash('sha256').update(ciphertext).digest('hex'),
  };
}

/** Plaintext stream of a local `.age` file. Rejects when no identity fits it. */
export async function openDecryptedFile(
  inputPath: string,
  identities: string | string[]
): Promise<Readable> {
  const decrypter = makeDecrypter(normalizeIdentities(identities));
  const inputWeb = Readable.toWeb(createReadStream(inputPath)) as ReadableStream<Uint8Array>;
  return Readable.fromWeb((await decrypter.decrypt(inputWeb)) as never);
}

/**
 * Decrypt a local `.age` file to `outPath` using one or more identities.
 * Streams both ways: restore artifacts can be much larger than memory.
 * Plaintext is written owner-only (0600) — it is often a full database dump.
 */
export async function decryptFileToPath(
  inputPath: string,
  outPath: string,
  identities: string | string[],
  options?: { signal?: AbortSignal }
): Promise<{ bytesOut: number }> {
  options?.signal?.throwIfAborted();
  const plain = await openDecryptedFile(inputPath, identities);
  try {
    const out = createWriteStream(outPath, { mode: 0o600 });
    if (options?.signal) {
      await pipeline(plain, out, { signal: options.signal });
    } else {
      await pipeline(plain, out);
    }
    await fs.chmod(outPath, 0o600);
  } catch (error) {
    await fs.unlink(outPath).catch(() => {});
    throw error;
  }
  const stat = await fs.stat(outPath);
  return { bytesOut: stat.size };
}

/** Encrypt UTF-8 text with an age passphrase; returns armored ciphertext. */
export async function encryptWithPassphrase(
  plaintext: string,
  passphrase: string
): Promise<string> {
  const encrypter = new age.Encrypter();
  encrypter.setPassphrase(normalizePassphrase(passphrase));
  const ciphertext = await encrypter.encrypt(plaintext);
  return age.armor.encode(ciphertext);
}

/** Decrypt passphrase-wrapped armored age ciphertext to UTF-8 text. */
export async function decryptWithPassphrase(
  armored: string,
  passphrase: string
): Promise<string> {
  const decoded = age.armor.decode(armored);
  const decrypter = new age.Decrypter();
  for (const candidate of passphraseCandidates(passphrase)) {
    decrypter.addPassphrase(candidate);
  }
  const plain = await decrypter.decrypt(decoded, 'text');
  return typeof plain === 'string' ? plain : new TextDecoder().decode(plain as Uint8Array);
}

/**
 * Encrypt a file with an age passphrase (binary `.age` output).
 * Streams both ways: an instance tar (SQLite + vault + keys) can be GBs, so
 * it must never be read into a single Buffer.
 */
export async function encryptFileWithPassphrase(
  inputPath: string,
  outPath: string,
  passphrase: string
): Promise<{ bytesIn: number; bytesOut: number; sha256: string }> {
  const bytesIn = (await fs.stat(inputPath)).size;
  const encrypter = new age.Encrypter();
  encrypter.setPassphrase(normalizePassphrase(passphrase));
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
    const inputWeb = Readable.toWeb(inputStream) as ReadableStream<Uint8Array>;
    const cipherWeb = await encrypter.encrypt(inputWeb);
    await pipeline(
      Readable.fromWeb(cipherWeb as never),
      tee,
      createWriteStream(outPath, { mode: 0o600 })
    );
    await fs.chmod(outPath, 0o600);
  } catch (error) {
    // Release the read fd even when the header/stream setup fails.
    inputStream.destroy();
    await fs.unlink(outPath).catch(() => {});
    throw error;
  }
  return { bytesIn, bytesOut, sha256: hash.digest('hex') };
}

/**
 * Decrypt a passphrase-wrapped `.age` file to `outPath` (streamed, owner-only).
 * Mirror of encryptFileWithPassphrase; wrong passphrases reject before any
 * plaintext is written past the header.
 */
export async function decryptFileWithPassphrase(
  inputPath: string,
  outPath: string,
  passphrase: string
): Promise<{ bytesOut: number }> {
  const decrypter = new age.Decrypter();
  for (const candidate of passphraseCandidates(passphrase)) {
    decrypter.addPassphrase(candidate);
  }
  const inputWeb = Readable.toWeb(createReadStream(inputPath)) as ReadableStream<Uint8Array>;
  try {
    const plainWeb = await decrypter.decrypt(inputWeb);
    await pipeline(
      Readable.fromWeb(plainWeb as never),
      createWriteStream(outPath, { mode: 0o600 })
    );
    await fs.chmod(outPath, 0o600);
  } catch (error) {
    await fs.unlink(outPath).catch(() => {});
    throw error;
  }
  const stat = await fs.stat(outPath);
  return { bytesOut: stat.size };
}
