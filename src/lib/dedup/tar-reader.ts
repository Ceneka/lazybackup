/**
 * Minimal pull-based GNU tar stream reader (for `tar -cf -` fetched from a
 * source server). Supports regular files, directories, symlinks, ustar prefix
 * names and GNU 'L'/'K' long-name/link-target pseudo-members. Data is yielded
 * lazily so a member's bytes can be streamed directly into chunking without
 * buffering the whole archive.
 */
import { TAR_BLOCK_SIZE } from './tar-writer';

export type ParsedTarEntryType = 'file' | 'directory' | 'symlink' | 'other';

export type ParsedTarHeader = {
  name: string;
  type: ParsedTarEntryType;
  size: number;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  uname: string;
  gname: string;
  linkname: string;
};

export type ParsedTarMember = {
  header: ParsedTarHeader;
  /** Exactly `header.size` data bytes (empty for non-regular members). */
  data: AsyncIterable<Buffer>;
};

class ByteReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private current: Buffer = Buffer.alloc(0);
  private offset = 0;
  private ended = false;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async pull(): Promise<boolean> {
    while (true) {
      if (this.ended) return false;
      const next = await this.iterator.next();
      if (next.done) {
        this.ended = true;
        return false;
      }
      const value = next.value;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      if (buf.length === 0) continue;
      this.current = buf;
      this.offset = 0;
      return true;
    }
  }

  private async ensure(): Promise<boolean> {
    while (this.offset >= this.current.length) {
      if (!(await this.pull())) return false;
    }
    return true;
  }

  /** Read exactly n bytes; returns null only on a clean EOF before the first byte. */
  async readExactOrEof(n: number): Promise<Buffer | null> {
    if (!(await this.ensure())) return null;
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      if (!(await this.ensure())) {
        throw new Error(`Unexpected end of tar stream (wanted ${n} bytes, got ${filled})`);
      }
      const take = Math.min(n - filled, this.current.length - this.offset);
      this.current.copy(out, filled, this.offset, this.offset + take);
      filled += take;
      this.offset += take;
    }
    return out;
  }

  async readExact(n: number): Promise<Buffer> {
    const bytes = await this.readExactOrEof(n);
    if (!bytes) throw new Error(`Unexpected end of tar stream (wanted ${n} bytes)`);
    return bytes;
  }

  async readSlice(max: number): Promise<Buffer | null> {
    if (!(await this.ensure())) return null;
    const take = Math.min(max, this.current.length - this.offset);
    const slice = this.current.subarray(this.offset, this.offset + take);
    this.offset += take;
    return slice;
  }

  async skip(n: number): Promise<void> {
    let left = n;
    while (left > 0) {
      if (!(await this.ensure())) {
        throw new Error('Unexpected end of tar stream while skipping padding');
      }
      const take = Math.min(left, this.current.length - this.offset);
      this.offset += take;
      left -= take;
    }
  }

  async close(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    if (this.iterator.return) {
      try {
        await this.iterator.return();
      } catch {
        // Source cleanup errors are not parser errors.
      }
    }
  }
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function decodeStringField(block: Buffer, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length);
  let end = field.indexOf(0);
  if (end < 0) end = field.length;
  return field.subarray(0, end).toString('utf8');
}

function decodeNumericField(block: Buffer, offset: number, length: number): number {
  const field = block.subarray(offset, offset + length);
  if (field[0]! & 0x80) {
    if (field[0] === 0x80) {
      // GNU base-256 positive extension: 0x80 marker followed by magnitude.
      let value = 0n;
      for (let i = 1; i < field.length; i += 1) {
        value = (value << 8n) | BigInt(field[i]!);
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error('Invalid tar header: numeric field overflow');
        }
      }
      return Number(value);
    }
    // GNU signed base-256 negative extension: two's complement over the field.
    let unsigned = 0n;
    for (let i = 0; i < field.length; i += 1) {
      unsigned = (unsigned << 8n) | BigInt(field[i]!);
    }
    const signed = unsigned - (1n << BigInt(field.length * 8));
    if (signed < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new Error('Invalid tar header: numeric field overflow');
    }
    return Number(signed);
  }
  let text = '';
  for (let i = 0; i < field.length; i += 1) {
    const byte = field[i]!;
    if (byte === 0 || byte === 0x20) break;
    text += String.fromCharCode(byte);
  }
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`Invalid tar header: invalid octal field ${JSON.stringify(text)}`);
  }
  const value = parseInt(text, 8);
  if (!Number.isSafeInteger(value)) throw new Error('Invalid tar header: numeric field overflow');
  return value;
}

function verifyChecksum(block: Buffer): void {
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  }
  const stored = decodeNumericField(block, 148, 8);
  if (sum !== stored) {
    throw new Error(`Invalid tar header checksum (expected ${stored}, got ${sum})`);
  }
}

function parseHeader(block: Buffer): ParsedTarHeader {
  verifyChecksum(block);
  let name = decodeStringField(block, 0, 100);
  const mode = decodeNumericField(block, 100, 8) & 0o7777;
  const uid = decodeNumericField(block, 108, 8);
  const gid = decodeNumericField(block, 116, 8);
  const size = decodeNumericField(block, 124, 12);
  const mtime = decodeNumericField(block, 136, 12);
  if (size < 0 || uid < 0 || gid < 0) {
    throw new Error('Invalid tar header: negative numeric field');
  }
  const typeflag = block[156] === 0 ? '0' : String.fromCharCode(block[156]!);
  const linkname = decodeStringField(block, 157, 100);
  // POSIX ustar prefix field (GNU magic uses that area for atime/ctime).
  const magic = block.subarray(257, 263).toString('latin1');
  if (magic === 'ustar\0') {
    const prefix = decodeStringField(block, 345, 155);
    if (prefix) name = `${prefix}/${name}`;
  }
  const uname = decodeStringField(block, 265, 32);
  const gname = decodeStringField(block, 297, 32);
  const type: ParsedTarEntryType =
    typeflag === '0' || typeflag === '7'
      ? 'file'
      : typeflag === '5'
        ? 'directory'
        : typeflag === '2'
          ? 'symlink'
          : 'other';
  return { name, type, size, mode, uid, gid, mtime, uname, gname, linkname };
}

function decodeLongPayload(bytes: Buffer): string {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

function shouldSkipHeaderType(block: Buffer): 'long-name' | 'long-link' | null {
  const flag = block[156];
  if (flag === 0x4c) return 'long-name'; // 'L'
  if (flag === 0x4b) return 'long-link'; // 'K'
  return null;
}

/** Parse members from a tar byte stream. The stream is closed on early exit. */
export async function* tarMembers(
  source: AsyncIterable<Uint8Array>
): AsyncGenerator<ParsedTarMember, void, void> {
  const reader = new ByteReader(source);
  try {
    let pendingLongName: string | null = null;
    let pendingLongLink: string | null = null;
    for (;;) {
      const block = await reader.readExactOrEof(TAR_BLOCK_SIZE);
      if (!block) return;
      if (isZeroBlock(block)) return;
      verifyChecksum(block);
      const longKind = shouldSkipHeaderType(block);
      if (longKind) {
        const size = decodeNumericField(block, 124, 12);
        if (size < 0 || size > 4 * 1024 * 1024) {
          throw new Error('Invalid tar long-name header');
        }
        const payload = decodeLongPayload(await reader.readExact(size));
        const pad = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
        if (pad > 0) await reader.skip(pad);
        if (longKind === 'long-name') pendingLongName = payload;
        else pendingLongLink = payload;
        continue;
      }
      const header = parseHeader(block);
      if (pendingLongName !== null) header.name = pendingLongName;
      if (pendingLongLink !== null) header.linkname = pendingLongLink;
      pendingLongName = null;
      pendingLongLink = null;

      // Skip PAX/extension headers (not produced with --format=gnu, tolerated anyway).
      const flag = block[156];
      if (flag === 0x78 || flag === 0x67) {
        await reader.skip(header.size + ((TAR_BLOCK_SIZE - (header.size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE));
        continue;
      }

      const size = header.size;
      let remaining = size;
      const data: AsyncIterable<Buffer> =
        header.type === 'file'
          ? (async function* () {
              while (remaining > 0) {
                const chunk = await reader.readSlice(Math.min(remaining, 256 * 1024));
                if (!chunk) {
                  throw new Error(`Unexpected end of tar stream in member ${header.name}`);
                }
                remaining -= chunk.length;
                yield chunk;
              }
            })()
          : (async function* () {
              // Non-file members carry no data in our archives; skip any payload.
            })();
      yield { header, data };
      // If the consumer stopped reading this member's data, drain the rest so
      // the next header is found at the right offset.
      if (remaining > 0) {
        await reader.skip(remaining);
        remaining = 0;
      }
      const pad = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
      if (pad > 0) await reader.skip(pad);
    }
  } finally {
    await reader.close();
  }
}
