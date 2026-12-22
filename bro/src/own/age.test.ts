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

/** Descriptors of this process open on `file`, or null where /proc is missing. */
function openFdsOn(file: string): number | null {
  let fds: string[];
  try {
    fds = fsSync.readdirSync('/proc/self/fd');
  } catch {
    return null;
  }
  return fds.filter((fd) => {
    try {
      return fsSync.readlinkSync(`/proc/self/fd/${fd}`) === file;
    } catch {
      return false; // closed while listing
    }
  }).length;
}
const fdTest = openFdsOn('/') === null ? test.skip : test;

/** destroy() closes in the background, so allow a moment; a real leak never reaches zero. */
async function expectClosed(file: string) {
  const deadline = Date.now() + 2_000;
  while (openFdsOn(file) !== 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(openFdsOn(file)).toBe(0);
}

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

  fdTest('a file no identity can open is closed', async () => {
    const { cipher } = await sealedFile(50_000);
    const stranger = await generateSecretKey();
    await expect(openFileStream([stranger], cipher)).rejects.toMatchObject({ code: 'wrong_key' });
    await expectClosed(cipher);
  });

  fdTest('cancelling a half-read plaintext stream closes its file', async () => {
    const { identity, cipher } = await sealedFile(2_000_000);
    const reader = (await openFileStream([identity], cipher)).getReader();
    await reader.read();
    expect(openFdsOn(cipher)).toBe(1);
    await reader.cancel();
    await expectClosed(cipher);
  });
});
