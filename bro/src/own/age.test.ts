import { afterEach, describe, expect, test } from 'bun:test';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { openFileStream, sealFile } from './age';
import { generateSecretKey, recipientFor } from './identity';
import { tempDir } from './harness';

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

function openFds(): number | null {
  try {
    return fsSync.readdirSync('/proc/self/fd').length;
  } catch {
    return null;
  }
}
const fdTest = openFds() === null ? test.skip : test;

async function sealedFile(size: number): Promise<{ identity: string; cipher: string; plain: Uint8Array }> {
  const dir = await tempDir('lazybro-age-');
  dirs.push(dir);
  const identity = await generateSecretKey();
  const recipient = await recipientFor(identity);
  const plain = crypto.getRandomValues(new Uint8Array(size));
  const plainPath = path.join(dir, 'plain.bin');
  const cipher = path.join(dir, 'cipher.age');
  await fs.writeFile(plainPath, plain);
  await sealFile(recipient, plainPath, cipher, plain.byteLength);
  return { identity, cipher, plain };
}

describe('age streams', () => {
  test('a sealed file opens back to its plaintext', async () => {
    const { identity, cipher, plain } = await sealedFile(300_000);
    const reader = (await openFileStream([identity], cipher)).getReader();
    const parts: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    expect(Buffer.concat(parts).equals(Buffer.from(plain))).toBe(true);
  });

  fdTest('a file no identity can open is closed at once', async () => {
    const { cipher } = await sealedFile(50_000);
    const stranger = await generateSecretKey();
    const before = openFds();
    await expect(openFileStream([stranger], cipher)).rejects.toMatchObject({ code: 'wrong_key' });
    expect(openFds()!).toBeLessThanOrEqual(before!);
  });

  fdTest('cancelling a half-read plaintext stream closes its file', async () => {
    const { identity, cipher } = await sealedFile(2_000_000);
    const before = openFds();
    const reader = (await openFileStream([identity], cipher)).getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(openFds()!).toBeLessThanOrEqual(before!);
  });
});
