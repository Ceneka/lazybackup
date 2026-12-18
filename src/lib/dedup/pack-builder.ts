/**
 * Shared pack serialization for the chunk store.
 *
 * Landing and GC repack both concatenate stored chunk blobs (each an
 * independent gzip member or binary age file) into `<sha256>.pack` files and
 * write one strict JSON index per pack. Keeping one builder here guarantees
 * both paths use the same naming, ordering, index schema and age encryption.
 */
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import path from 'path';
import { assertAgeRecipient } from '@/lib/crypto/age';
import { MAX_STORED_CHUNK_BYTES } from './manifest';
import {
  MAX_INDEX_ENTRIES,
  PACK_INDEX_FORMAT,
  PACK_INDEX_VERSION,
  indexFileName,
  serializeChunkIndex,
  type ChunkIndex,
  type ChunkIndexEntry,
} from './pack-index';

/**
 * Seal the current pack once it reaches the byte target OR the index entry cap.
 * Tar-member chunking produces many tiny chunks (one per small file), so a pack
 * must also close at MAX_INDEX_ENTRIES or its index would exceed the format cap.
 */
export function shouldSealPack(
  builder: { readonly size: number; readonly entryCount: number },
  packTargetBytes: number
): boolean {
  return builder.size >= packTargetBytes || builder.entryCount >= MAX_INDEX_ENTRIES;
}

export type SealedPack = {
  packId: string;
  filePath: string;
  packSize: number;
  entries: ChunkIndexEntry[];
};

export class PackBuilder {
  private readonly hash = createHash('sha256');
  private readonly entries: ChunkIndexEntry[] = [];
  private offset = 0;
  private closed = false;

  constructor(
    private readonly handle: FileHandle,
    readonly filePath: string
  ) {}

  get size(): number {
    return this.offset;
  }

  get entryCount(): number {
    return this.entries.length;
  }

  async append(id: string, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_STORED_CHUNK_BYTES) {
      throw new Error(
        `Stored chunk ${id} is too large or empty (${bytes.byteLength} bytes; limit ${MAX_STORED_CHUNK_BYTES})`
      );
    }
    const entryOffset = this.offset;
    let written = 0;
    while (written < bytes.byteLength) {
      const { bytesWritten } = await this.handle.write(
        bytes,
        written,
        bytes.byteLength - written,
        entryOffset + written
      );
      if (!bytesWritten || bytesWritten <= 0) {
        throw new Error('Failed to write dedup pack temp file');
      }
      written += bytesWritten;
    }
    this.hash.update(bytes);
    this.entries.push([id, entryOffset, bytes.byteLength]);
    this.offset += bytes.byteLength;
  }

  async seal(): Promise<SealedPack> {
    if (this.closed) throw new Error('Dedup pack was already sealed');
    this.closed = true;
    await this.handle.close();
    const packId = this.hash.digest('hex');
    return {
      packId,
      filePath: this.filePath,
      packSize: this.offset,
      entries: this.entries.slice(),
    };
  }

  async abort(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close().catch(() => {});
  }
}

export async function createPackBuilder(
  stagingDir: string,
  fileName: string
): Promise<PackBuilder> {
  const filePath = path.join(stagingDir, fileName);
  const handle = await fs.open(filePath, 'wx', 0o600);
  await handle.chmod(0o600).catch(() => {});
  return new PackBuilder(handle, filePath);
}

export async function buildPackIndex(
  sealed: Pick<SealedPack, 'packId' | 'packSize' | 'entries'>,
  encrypted: boolean,
  recipients: readonly string[] = []
): Promise<{ name: string; bytes: Uint8Array }> {
  const indexObject: ChunkIndex = {
    format: PACK_INDEX_FORMAT,
    version: PACK_INDEX_VERSION,
    pack: sealed.packId,
    packSize: sealed.packSize,
    encryption: encrypted ? 'age' : 'none',
    chunks: sealed.entries,
  };
  let bytes: Uint8Array = serializeChunkIndex(indexObject);
  if (encrypted) {
    if (recipients.length === 0) {
      throw new Error('Encrypted chunk index requires at least one age recipient');
    }
    for (const recipient of recipients) assertAgeRecipient(recipient);
    const encrypter = new age.Encrypter();
    for (const recipient of recipients) encrypter.addRecipient(recipient);
    bytes = await encrypter.encrypt(bytes);
  }
  return { name: indexFileName(sealed.packId, encrypted), bytes };
}
