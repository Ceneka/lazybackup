/**
 * Deterministic tar writer for incremental deduplicated path backups.
 *
 * Every member is built from metadata only (plus file data for regular files)
 * with GNU/ustar headers: mode, uid, gid, size, integer-second mtime, typeflag
 * 0/5/2, linkname and uname/gname. Long names/link targets use GNU 'L'/'K'
 * pseudo-members, which GNU tar and BusyBox tar both extract. Directory names
 * end with '/'. The final 1024-byte end-of-archive marker is written by the
 * caller as its own last chunk.
 */
export const TAR_BLOCK_SIZE = 512;
export const TAR_END_OF_ARCHIVE_BYTES = 1024;

export type TarMemberType = 'f' | 'd' | 'l';

export type TarEntry = {
  /** POSIX path relative to the root folder; '' is the root itself. */
  relPath: string;
  type: TarMemberType;
  size: number;
  /** Decimal seconds, optionally fractional (e.g. `%T@` output or `1760000000.12`). */
  mtime: string | number;
  mode: number;
  uid: number;
  gid: number;
  uname: string;
  gname: string;
  linkTarget?: string;
};

function failTar(message: string): never {
  throw new Error(`Invalid tar member: ${message}`);
}

function writeBytes(target: Buffer, offset: number, bytes: Buffer): void {
  bytes.copy(target, offset, 0, Math.min(bytes.length, target.length - offset));
}

function writeFieldValue(
  target: Buffer,
  offset: number,
  length: number,
  value: string | Buffer | undefined
): void {
  if (value === undefined) return;
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  writeBytes(target, offset, bytes.subarray(0, length));
}

function writeNumericField(
  target: Buffer,
  offset: number,
  length: number,
  value: number,
  options: { allowNegative?: boolean } = {}
): void {
  if (!Number.isFinite(value)) failTar(`numeric field is not finite (${value})`);
  if (!Number.isInteger(value)) {
    failTar(`numeric field must be an integer (${value})`);
  }
  if (value < 0) {
    if (!options.allowNegative) {
      failTar(`numeric field must be a non-negative integer (${value})`);
    }
    // GNU signed base-256: 12-byte two's complement with a 0xff leading byte.
    const bits = BigInt(length * 8);
    const min = -(1n << BigInt(length * 8 - 8));
    const big = BigInt(value);
    if (big < min) failTar(`numeric field overflow (${value})`);
    const unsigned = (1n << bits) + big;
    for (let i = length - 1; i >= 0; i -= 1) {
      target[offset + i] = Number(unsigned >> BigInt((length - 1 - i) * 8) & 0xffn);
    }
    return;
  }
  const digits = length - 1;
  const maxOctal = 8 ** digits - 1;
  if (value <= maxOctal) {
    target.write(`${value.toString(8).padStart(digits, '0')}\0`, offset, length, 'ascii');
    return;
  }
  // GNU base-256 extension for values that do not fit in the octal field.
  const big = BigInt(value);
  let remaining = big;
  for (let i = length - 1; i >= 1; i -= 1) {
    target[offset + i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  if (remaining > 0n) failTar(`numeric field overflow (${value})`);
  target[offset] = 0x80;
}



export function parseTarMtimeSeconds(value: string | number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) failTar(`invalid mtime ${value}`);
    return Math.floor(value);
  }
  const trimmed = value.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) {
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) failTar(`invalid mtime ${JSON.stringify(value)}`);
    return Math.floor(parsed);
  }
  const whole = Number(match[2]);
  if (!Number.isSafeInteger(whole)) failTar(`mtime out of range ${JSON.stringify(value)}`);
  const negative = match[1] === '-';
  const fractionalNonZero = Boolean(match[3] && /[1-9]/.test(match[3]));
  if (!negative) return whole;
  return -whole - (fractionalNonZero ? 1 : 0);
}

export function normalizeTarRelPath(relPath: string): string {
  if (typeof relPath !== 'string' || relPath.includes('\0')) {
    failTar('path contains a NUL byte');
  }
  let normalized = relPath.replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (normalized === '.') normalized = '';
  if (!normalized) return '';
  if (normalized.startsWith('/')) failTar(`absolute path ${JSON.stringify(relPath)}`);
  const segments = normalized.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    failTar(`unsafe path ${JSON.stringify(relPath)}`);
  }
  return normalized;
}

export function assertTarRootName(rootName: string): string {
  if (
    typeof rootName !== 'string' ||
    !rootName ||
    rootName === '.' ||
    rootName === '..' ||
    rootName.includes('/') ||
    rootName.includes('\0')
  ) {
    throw new Error(`Invalid tar root folder name: ${JSON.stringify(rootName)}`);
  }
  return rootName;
}

/** Archive member name (with the stable root folder and directory trailing slash). */
export function tarEntryArchiveName(
  rootName: string,
  entry: { relPath: string; type: TarMemberType }
): string {
  assertTarRootName(rootName);
  const rel = normalizeTarRelPath(entry.relPath);
  const name = rel ? `${rootName}/${rel}` : rootName;
  if (entry.type === 'd') return name.endsWith('/') ? name : `${name}/`;
  return name.replace(/\/+$/, '');
}

function buildHeaderBlock(header: {
  name: string | Buffer;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  mtime: number;
  typeflag: string;
  linkname?: string | Buffer;
  uname?: string;
  gname?: string;
}): Buffer {
  const block = Buffer.alloc(TAR_BLOCK_SIZE);
  writeFieldValue(block, 0, 100, header.name);
  writeNumericField(block, 100, 8, header.mode & 0o7777);
  writeNumericField(block, 108, 8, header.uid);
  writeNumericField(block, 116, 8, header.gid);
  writeNumericField(block, 124, 12, header.size);
  writeNumericField(block, 136, 12, header.mtime, { allowNegative: true });
  block[156] = header.typeflag.charCodeAt(0);
  writeFieldValue(block, 157, 100, header.linkname);
  // GNU tar magic/version ("ustar  \0"); accepted by GNU tar, BusyBox and tar-stream.
  writeBytes(block, 257, Buffer.from('ustar  \0', 'binary'));
  writeFieldValue(block, 265, 32, header.uname);
  writeFieldValue(block, 297, 32, header.gname);
  writeNumericField(block, 329, 8, 0);
  writeNumericField(block, 337, 8, 0);

  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    checksum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  }
  block.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

function buildGnuLongHeader(typeflag: 'L' | 'K', value: string): Buffer[] {
  const payload = Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
  const header = buildHeaderBlock({
    name: '././@LongLink',
    mode: 0o644,
    uid: 0,
    gid: 0,
    size: payload.length,
    mtime: 0,
    typeflag,
    uname: 'root',
    gname: 'root',
  });
  const paddedLength = Math.ceil(payload.length / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
  const padded = Buffer.alloc(paddedLength);
  payload.copy(padded);
  return [header, padded];
}

/**
 * Header blocks for one member (long-link 'K' and long-name 'L' pseudo-members
 * first, then the real header). Every block is exactly 512 bytes.
 */
export function buildTarHeaderBlocks(entry: TarEntry, rootName: string): Buffer[] {
  const name = tarEntryArchiveName(rootName, entry);
  const nameBytes = Buffer.from(name, 'utf8');
  let linkBytes: Buffer | null = null;
  if (entry.type === 'l') {
    if (entry.linkTarget === undefined) failTar('symlink target is missing');
    linkBytes = Buffer.from(entry.linkTarget, 'utf8');
  }

  const blocks: Buffer[] = [];
  // GNU tar writes 'K' (long link target) before 'L' (long path) for a member.
  if (linkBytes && linkBytes.length > 100) {
    blocks.push(...buildGnuLongHeader('K', entry.linkTarget!));
  }
  if (nameBytes.length > 100) {
    blocks.push(...buildGnuLongHeader('L', name));
  }
  const mainName = nameBytes.length > 100 ? nameBytes.subarray(0, 100) : nameBytes;
  const mainLink =
    linkBytes && linkBytes.length > 100 ? linkBytes.subarray(0, 100) : linkBytes ?? undefined;
  blocks.push(
    buildHeaderBlock({
      name: mainName,
      mode: entry.mode,
      uid: entry.uid,
      gid: entry.gid,
      size: entry.type === 'f' ? entry.size : 0,
      mtime: parseTarMtimeSeconds(entry.mtime),
      typeflag: entry.type === 'f' ? '0' : entry.type === 'd' ? '5' : '2',
      linkname: mainLink,
      uname: entry.uname,
      gname: entry.gname,
    })
  );
  return blocks;
}

function isZeroBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

/**
 * Stream one complete tar member: header blocks, then (for regular files)
 * exactly `entry.size` data bytes (short streams are zero-padded and extra
 * bytes are dropped, calling `onStreamMismatch`), then padding to 512 bytes.
 */
export async function* tarMemberBytes(
  entry: TarEntry,
  rootName: string,
  data?: AsyncIterable<Uint8Array>,
  options?: { onStreamMismatch?: () => void }
): AsyncGenerator<Buffer, void, void> {
  const mismatch = () => options?.onStreamMismatch?.();
  for (const block of buildTarHeaderBlocks(entry, rootName)) yield block;
  if (entry.type !== 'f') return;

  const size = entry.size;
  if (!Number.isInteger(size) || size < 0) failTar(`invalid file size ${size}`);
  let remaining = size;
  let sawExtra = false;
  if (data) {
    for await (const piece of data) {
      if (remaining <= 0) {
        sawExtra = true;
        break;
      }
      const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
      if (chunk.length === 0) continue;
      if (chunk.length > remaining) {
        yield chunk.subarray(0, remaining);
        remaining = 0;
        sawExtra = true;
        break;
      }
      yield chunk;
      remaining -= chunk.length;
    }
  }
  if (sawExtra) mismatch();
  if (remaining > 0) {
    mismatch();
    let left = remaining;
    const zeros = Buffer.alloc(Math.min(64 * 1024, left));
    while (left > 0) {
      const take = Math.min(left, zeros.length);
      yield take === zeros.length ? zeros : zeros.subarray(0, take);
      left -= take;
    }
  }
  const pad = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
  if (pad > 0) yield Buffer.alloc(pad);
}

/** True for a 512-byte (or longer) all-zero end-of-archive block. */
export function isTarEndMarker(bytes: Uint8Array): boolean {
  return bytes.length >= TAR_BLOCK_SIZE && isZeroBytes(bytes.subarray(0, TAR_BLOCK_SIZE));
}
