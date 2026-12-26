/**
 * Minimal pull-based tar stream reader (for `tar -cf -` fetched from a source
 * host). Understands what GNU, BusyBox and BSD (libarchive) tar emit: ustar
 * prefix names, GNU 'L'/'K' long-name/link-target pseudo-members and pax 'x'
 * (per member) / 'g' (global) extended headers (path, linkpath, size, mtime,
 * uid/gid, uname/gname). Names and link targets are also exposed as raw bytes
 * so non-UTF-8 names survive byte for byte. Data is yielded lazily so a
 * member's bytes can be streamed directly into chunking without buffering the
 * whole archive.
 */
import { TAR_BLOCK_SIZE } from './tar-writer';

export type ParsedTarEntryType =
  | 'file'
  | 'directory'
  | 'symlink'
  /** Typeflag '1': a hard link to an earlier member (data usually not repeated). */
  | 'hardlink'
  /** Character/block devices and fifos (typeflags '3', '4', '6'). */
  | 'special'
  | 'other';

export type ParsedTarHeader = {
  /** UTF-8 decode of `nameBytes` (lossy for non-UTF-8 names; use for display/matching). */
  name: string;
  /** Exact member name bytes (after ustar prefix / GNU long name / pax path). */
  nameBytes: Buffer;
  type: ParsedTarEntryType;
  /** Raw typeflag character ('0' for a NUL typeflag). */
  typeflag: string;
  size: number;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  uname: string;
  gname: string;
  linkname: string;
  /** Exact link target bytes (symlinks and hard links). */
  linknameBytes: Buffer;
  /** True when the member is a sparse file (GNU 'S' or pax GNU.sparse.*). */
  sparse: boolean;
  /**
   * The name, link target or size comes from pax records, or from a prefix
   * field without the POSIX magic: BusyBox tar reads such a member differently.
   */
  paxOverrides?: boolean;
  /** Raw pax `mtime` value (may carry sub-second digits) when a pax header set it. */
  paxMtime?: string;
  /** Raw pax `atime` value when a pax header set it. */
  paxAtime?: string;
};

export type ParsedTarMember = {
  header: ParsedTarHeader;
  /** Exactly `header.size` data bytes (empty for members without data). */
  data: AsyncIterable<Buffer>;
  /** Offset in the uncompressed tar stream of the member's first header block (GNU L/K or pax extension included). */
  tarStart: number;
  /** Offset in the uncompressed tar stream of the first data byte (after the real header block). */
  dataStart: number;
};

export type TarMembersOptions = {
  /**
   * Keep reading after an all-zero block (like `tar -i`): trailing record
   * padding is consumed to EOF and concatenated archives are read as one.
   */
  ignoreZeros?: boolean;
  /**
   * Called once when parsing stops normally: `marker` at an all-zero block
   * (end-of-archive marker), `eof` when the stream ended at a header boundary
   * without one. With `ignoreZeros`, zero blocks are skipped to EOF and the
   * reason is `marker` only if at least one all-zero block was seen.
   */
  onEnd?: (reason: 'marker' | 'eof') => void;
};

class ByteReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private current: Buffer = Buffer.alloc(0);
  private offset = 0;
  private ended = false;
  /** Total bytes consumed from the stream so far. */
  position = 0;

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
      this.position += take;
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
    this.position += take;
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
      this.position += take;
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

export function isZeroTarBlock(block: Buffer): boolean {
  return isZeroBlock(block);
}

export function parseTarHeaderBlock(block: Buffer): ParsedTarHeader {
  return parseHeader(block);
}

export function tarLongHeaderKind(block: Buffer): 'long-name' | 'long-link' | null {
  return longHeaderKind(block);
}

export function stripTarTrailingNuls(bytes: Buffer): Buffer {
  return stripTrailingNuls(bytes);
}

export function applyTarPaxRecords(
  header: ParsedTarHeader,
  records: PaxRecords,
  options: { global: boolean }
): void {
  applyPaxRecords(header, records, options);
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function rawStringField(block: Buffer, offset: number, length: number): Buffer {
  const field = block.subarray(offset, offset + length);
  let end = field.indexOf(0);
  if (end < 0) end = field.length;
  return Buffer.from(field.subarray(0, end));
}

function decodeStringField(block: Buffer, offset: number, length: number): string {
  return rawStringField(block, offset, length).toString('utf8');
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

function entryTypeForFlag(typeflag: string): ParsedTarEntryType {
  switch (typeflag) {
    case '0':
    case '7':
      return 'file';
    case '5':
      return 'directory';
    case '2':
      return 'symlink';
    case '1':
      return 'hardlink';
    case '3':
    case '4':
    case '6':
      return 'special';
    default:
      return 'other';
  }
}

function parseHeader(block: Buffer): ParsedTarHeader {
  verifyChecksum(block);
  let nameBytes = rawStringField(block, 0, 100);
  const mode = decodeNumericField(block, 100, 8) & 0o7777;
  const uid = decodeNumericField(block, 108, 8);
  const gid = decodeNumericField(block, 116, 8);
  const size = decodeNumericField(block, 124, 12);
  const mtime = decodeNumericField(block, 136, 12);
  if (size < 0 || uid < 0 || gid < 0) {
    throw new Error('Invalid tar header: negative numeric field');
  }
  const typeflag = block[156] === 0 ? '0' : String.fromCharCode(block[156]!);
  const linknameBytes = rawStringField(block, 157, 100);
  // POSIX ustar prefix field (GNU magic uses that area for atime/ctime).
  const magic = block.subarray(257, 263).toString('latin1');
  if (magic === 'ustar\0') {
    const prefix = rawStringField(block, 345, 155);
    if (prefix.length > 0) nameBytes = Buffer.concat([prefix, Buffer.from('/'), nameBytes]);
  }
  const oddPrefix = magic !== 'ustar\0' && block[345] !== 0;
  const uname = decodeStringField(block, 265, 32);
  const gname = decodeStringField(block, 297, 32);
  return {
    name: nameBytes.toString('utf8'),
    nameBytes,
    type: entryTypeForFlag(typeflag),
    typeflag,
    size,
    mode,
    uid,
    gid,
    mtime,
    uname,
    gname,
    linkname: linknameBytes.toString('utf8'),
    linknameBytes,
    sparse: typeflag === 'S',
    ...(oddPrefix ? { paxOverrides: true } : {}),
  };
}

function stripTrailingNuls(bytes: Buffer): Buffer {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  return bytes.subarray(0, end);
}

function longHeaderKind(block: Buffer): 'long-name' | 'long-link' | null {
  const flag = block[156];
  if (flag === 0x4c) return 'long-name'; // 'L'
  if (flag === 0x4b) return 'long-link'; // 'K'
  return null;
}

const MAX_EXTENSION_PAYLOAD = 4 * 1024 * 1024;

export type PaxRecords = Map<string, Buffer>;

/** Parse pax extended header records (`"<len> <key>=<value>\n"`, values kept as bytes). */
export function parsePaxRecords(payload: Buffer): PaxRecords {
  const records: PaxRecords = new Map();
  let pos = 0;
  while (pos < payload.length) {
    if (payload[pos] === 0) break; // trailing NUL padding
    const space = payload.indexOf(0x20, pos);
    if (space < 0) throw new Error('Invalid pax header: missing record length');
    const lengthText = payload.subarray(pos, space).toString('latin1');
    if (!/^\d+$/.test(lengthText)) {
      throw new Error(`Invalid pax header: bad record length ${JSON.stringify(lengthText)}`);
    }
    const length = Number(lengthText);
    const end = pos + length;
    if (length <= space - pos + 1 || end > payload.length || payload[end - 1] !== 0x0a) {
      throw new Error('Invalid pax header: truncated record');
    }
    const record = payload.subarray(space + 1, end - 1);
    const eq = record.indexOf(0x3d);
    if (eq <= 0) throw new Error('Invalid pax header: record without key');
    const key = record.subarray(0, eq).toString('utf8');
    records.set(key, Buffer.from(record.subarray(eq + 1)));
    pos = end;
  }
  return records;
}

function paxInteger(value: Buffer, key: string): number {
  const text = value.toString('latin1').trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid pax header: ${key}=${JSON.stringify(text)}`);
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid pax header: ${key} overflow`);
  return parsed;
}

function paxSeconds(value: Buffer): number {
  const text = value.toString('latin1').trim();
  const match = /^(-?)(\d+)(?:\.(\d*))?$/.exec(text);
  if (!match) throw new Error(`Invalid pax header: mtime=${JSON.stringify(text)}`);
  const whole = Number(match[2]);
  if (!Number.isSafeInteger(whole)) throw new Error('Invalid pax header: mtime overflow');
  if (match[1] !== '-') return whole;
  // floor() for negative fractional times, like parseTarMtimeSeconds.
  return -whole - (match[3] && /[1-9]/.test(match[3]) ? 1 : 0);
}

function applyPaxRecords(
  header: ParsedTarHeader,
  records: PaxRecords,
  options: { global: boolean }
): void {
  for (const [key, value] of records) {
    if (key.startsWith('GNU.sparse.')) {
      header.sparse = true;
      continue;
    }
    switch (key) {
      case 'path':
        if (options.global) break;
        header.paxOverrides = true;
        header.nameBytes = stripTrailingNuls(value);
        header.name = header.nameBytes.toString('utf8');
        break;
      case 'linkpath':
        if (options.global) break;
        header.paxOverrides = true;
        header.linknameBytes = stripTrailingNuls(value);
        header.linkname = header.linknameBytes.toString('utf8');
        break;
      case 'size':
        header.size = paxInteger(value, key);
        header.paxOverrides = true;
        break;
      case 'mtime':
        header.mtime = paxSeconds(value);
        header.paxMtime = value.toString('latin1').trim();
        break;
      case 'atime': {
        // Informational only (restores pass it on); never fail a parse on it.
        const text = value.toString('latin1').trim();
        if (/^-?\d+(?:\.\d*)?$/.test(text)) header.paxAtime = text;
        break;
      }
      case 'uid':
        header.uid = paxInteger(value, key);
        break;
      case 'gid':
        header.gid = paxInteger(value, key);
        break;
      case 'uname':
        header.uname = value.toString('utf8');
        break;
      case 'gname':
        header.gname = value.toString('utf8');
        break;
      default:
        break;
    }
  }
}

function padding(size: number): number {
  return (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
}

/** Parse members from a tar byte stream. The stream is closed on early exit. */
export async function* tarMembers(
  source: AsyncIterable<Uint8Array>,
  options: TarMembersOptions = {}
): AsyncGenerator<ParsedTarMember, void, void> {
  const reader = new ByteReader(source);
  const readExtension = async (block: Buffer, label: string): Promise<Buffer> => {
    const size = decodeNumericField(block, 124, 12);
    if (size < 0 || size > MAX_EXTENSION_PAYLOAD) {
      throw new Error(`Invalid tar ${label} header`);
    }
    const payload = await reader.readExact(size);
    const pad = padding(size);
    if (pad > 0) await reader.skip(pad);
    return payload;
  };
  try {
    let pendingLongName: Buffer | null = null;
    let pendingLongLink: Buffer | null = null;
    let pendingPax: PaxRecords | null = null;
    let globalPax: PaxRecords | null = null;
    let pendingMemberStart: number | null = null;
    let sawZeroBlock = false;
    for (;;) {
      const block = await reader.readExactOrEof(TAR_BLOCK_SIZE);
      if (!block) {
        options.onEnd?.(sawZeroBlock ? 'marker' : 'eof');
        return;
      }
      const blockStart = reader.position - TAR_BLOCK_SIZE;
      if (isZeroBlock(block)) {
        sawZeroBlock = true;
        if (options.ignoreZeros) continue;
        options.onEnd?.('marker');
        return;
      }
      verifyChecksum(block);
      const longKind = longHeaderKind(block);
      if (longKind) {
        if (pendingMemberStart === null) pendingMemberStart = blockStart;
        const payload = stripTrailingNuls(await readExtension(block, 'long-name'));
        if (longKind === 'long-name') pendingLongName = Buffer.from(payload);
        else pendingLongLink = Buffer.from(payload);
        continue;
      }
      const flag = block[156];
      if (flag === 0x78 /* 'x' */ || flag === 0x58 /* 'X' (old Solaris) */) {
        if (pendingMemberStart === null) pendingMemberStart = blockStart;
        pendingPax = parsePaxRecords(await readExtension(block, 'pax'));
        continue;
      }
      if (flag === 0x67 /* 'g' */) {
        if (pendingMemberStart === null) pendingMemberStart = blockStart;
        const records = parsePaxRecords(await readExtension(block, 'pax global'));
        globalPax = new Map([...(globalPax ?? new Map()), ...records]);
        continue;
      }

      const header = parseHeader(block);
      if (pendingLongName !== null) {
        header.nameBytes = pendingLongName;
        header.name = pendingLongName.toString('utf8');
      }
      if (pendingLongLink !== null) {
        header.linknameBytes = pendingLongLink;
        header.linkname = pendingLongLink.toString('utf8');
      }
      if (globalPax) applyPaxRecords(header, globalPax, { global: true });
      if (pendingPax) applyPaxRecords(header, pendingPax, { global: false });
      pendingLongName = null;
      pendingLongLink = null;
      pendingPax = null;
      const tarStart = pendingMemberStart ?? blockStart;
      pendingMemberStart = null;
      const dataStart = reader.position;

      const size = header.size;
      // Regular files carry data; so does a hard link written with its data
      // (pax allows it) and any other member whose header declares a size.
      // Directories/symlinks never carry data in practice; skip any payload.
      const yieldsData =
        header.type === 'file' ||
        header.type === 'hardlink' ||
        header.type === 'other';
      let remaining = size;
      const data: AsyncIterable<Buffer> = yieldsData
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
            // No data for this member type.
          })();
      yield { header, data, tarStart, dataStart };
      // If the consumer stopped reading this member's data, drain the rest so
      // the next header is found at the right offset.
      if (remaining > 0) {
        await reader.skip(remaining);
        remaining = 0;
      }
      const pad = padding(size);
      if (pad > 0) await reader.skip(pad);
    }
  } finally {
    await reader.close();
  }
}
