import { describe, expect, test } from 'bun:test';
import * as age from 'age-encryption';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  decryptFileWithPassphrase,
  decryptWithPassphrase,
  encryptFileWithPassphrase,
  encryptWithPassphrase,
} from './age';
import { encryptionPostSchema } from './schemas';

const NFC = 'contraseña del cofre'.normalize('NFC');
const NFD = NFC.normalize('NFD');

/** What older versions wrote: no normalization besides what the caller did. */
async function wrapExactly(passphrase: string): Promise<Uint8Array> {
  const encrypter = new age.Encrypter();
  encrypter.setScryptWorkFactor(10);
  encrypter.setPassphrase(passphrase);
  return encrypter.encrypt('payload');
}

describe('passphrase normalization', () => {
  test('the passphrase as typed opens what it wrapped', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-passphrase-'));
    try {
      const plain = path.join(dir, 'a');
      const wrapped = path.join(dir, 'a.age');
      await fs.writeFile(plain, 'payload');
      await encryptFileWithPassphrase(plain, wrapped, ` ${NFD}\n`);
      await decryptFileWithPassphrase(wrapped, plain, NFC);
      expect(await fs.readFile(plain, 'utf8')).toBe('payload');
      await expect(decryptFileWithPassphrase(wrapped, plain, 'something else')).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('armored keys use the same rule', async () => {
    const armored = await encryptWithPassphrase('secret', `${NFC} `);
    expect(await decryptWithPassphrase(armored, NFD)).toBe('secret');
  }, 60_000);

  test('archives of older versions stay readable', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-passphrase-old-'));
    const cases: Array<[wrapped: string, typed: string]> = [
      [NFD, `${NFD}\n`], // trimmed when wrapping, typed with the newline
      [NFD, NFC],
      ['plain words', '\u00a0plain words '],
      [' exact spaces ', ' exact spaces '], // vault keys were wrapped untrimmed
      [` ${NFD}`, ` ${NFC}`],
    ];
    try {
      for (const [wrapped, typed] of cases) {
        const file = path.join(dir, 'x.age');
        await fs.writeFile(file, await wrapExactly(wrapped));
        await decryptFileWithPassphrase(file, path.join(dir, 'x'), typed);
        expect(await fs.readFile(path.join(dir, 'x'), 'utf8')).toBe('payload');
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('spaces do not count towards the minimum length', () => {
    const body = { action: 'exportPassphrase', keyId: 'k', passphrase: `ab${' '.repeat(40)}` };
    expect(encryptionPostSchema.safeParse(body).success).toBe(false);
  });
});
