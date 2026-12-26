/**
 * Archive-wide member rules checked while an archive streams by, in memory
 * that stays small for any number of members: names are kept as 64-bit seeded
 * hashes in typed arrays (about 35-50 bytes per name, whatever its length)
 * instead of strings.
 *
 * Rules (they do not depend on how the extracting tar treats symlinks):
 * - no member's path may pass through a name the archive holds as a symlink,
 *   in either order, nor may a symlink also be a folder;
 * - a hard link must point to an earlier member, not through a symlink;
 * - a hard link to a symlink is itself a symlink for the first rule.
 *
 * A hash collision can only refuse a safe archive for the symlink rules (a
 * symlink's own name always matches), with odds around 1 in 10^6 for ten
 * million names; seeds are random, so names cannot be crafted to collide.
 */
import { randomBytes } from 'crypto';

export type ArchiveNameKind = 'file' | 'dir' | 'symlink' | 'hardlink' | 'other';

const USED = 1;
const DIR = 2;
const SYMLINK = 4;
const FILE = 8;
/** Seen as a parent folder of another member (it may have no member itself). */
const PARENT = 16;
const OTHER = 32;

const SLASH = 0x2f;
const INITIAL_CAPACITY = 1024;

export class ArchiveNameGuard {
  private readonly seedA: number;
  private readonly seedB: number;
  private a = new Uint32Array(INITIAL_CAPACITY);
  private b = new Uint32Array(INITIAL_CAPACITY);
  private flags = new Uint8Array(INITIAL_CAPACITY);
  private sizes = new Float64Array(INITIAL_CAPACITY);
  private used = 0;
  // Last hash computed (kept in fields so hashing allocates nothing).
  private ha = 0;
  private hb = 0;

  constructor() {
    const seed = randomBytes(8);
    this.seedA = seed.readUInt32LE(0);
    this.seedB = seed.readUInt32LE(4);
  }

  /** Names known (members and their parent folders). */
  get count(): number {
    return this.used;
  }

  /**
   * Check and record one member. `name` holds normalized bytes: no `.` or
   * empty segments, no trailing slash, not empty. `display` is for messages.
   */
  add(member: {
    kind: ArchiveNameKind;
    name: Buffer;
    display: string;
    size?: number;
    /** Hard links: normalized target bytes. */
    link?: Buffer;
    linkDisplay?: string;
  }): { linkedSize: number; linksToSymlink: boolean } {
    const { name } = member;
    let flag =
      member.kind === 'dir' ? DIR
      : member.kind === 'symlink' ? SYMLINK
      : member.kind === 'other' ? OTHER
      : FILE;
    let size = member.size ?? 0;
    if (member.kind === 'hardlink') {
      const link = member.link!;
      if (this.throughSymlink(link, false)) {
        throw new Error(
          `Unsafe tar hardlink "${member.display}": target "${member.linkDisplay}" goes through a symlink`
        );
      }
      const slot = this.lookup(link);
      if (slot < 0 || !(this.flags[slot]! & (FILE | SYMLINK | OTHER | DIR))) {
        throw new Error(
          `Unsafe tar hardlink "${member.display}": target "${member.linkDisplay}" is not in archive`
        );
      }
      size = this.sizes[slot]!;
      if (this.flags[slot]! & SYMLINK) flag = SYMLINK;
    }

    if (this.throughSymlink(name, true)) {
      throw new Error(`Unsafe tar member "${member.display}": path goes through a symlink`);
    }
    // throughSymlink hashed the whole name.
    const slot = this.insert(flag);
    const flags = this.flags[slot]!;
    if (flags & SYMLINK && flags & (PARENT | DIR)) {
      throw new Error(
        `Unsafe tar member "${member.display}": path goes through a symlink (it is both a folder and a symlink)`
      );
    }
    this.sizes[slot] = size;
    return {
      linkedSize: member.kind === 'hardlink' && flag !== SYMLINK ? size : 0,
      linksToSymlink: member.kind === 'hardlink' && flag === SYMLINK,
    };
  }

  /** What the archive will leave at `name`: a folder, something else, or nothing. */
  kindOf(name: Buffer): 'dir' | 'non-dir' | null {
    const slot = this.lookup(name);
    if (slot < 0) return null;
    return this.flags[slot]! & (DIR | PARENT) ? 'dir' : 'non-dir';
  }

  /** Is a parent folder of `name` a symlink member? Optionally records the parents. */
  private throughSymlink(name: Buffer, record: boolean): boolean {
    this.start();
    for (let i = 0; i < name.length; i += 1) {
      const byte = name[i]!;
      if (byte === SLASH) {
        const [ha, hb] = [this.ha, this.hb];
        const slot = record ? this.insert(PARENT) : this.find();
        if (slot >= 0 && this.flags[slot]! & SYMLINK) return true;
        this.ha = ha;
        this.hb = hb;
      }
      this.step(byte);
    }
    return false;
  }

  private start(): void {
    this.ha = this.seedA;
    this.hb = this.seedB;
  }

  private step(byte: number): void {
    // Two different murmur-style mixes, one byte at a time, so the hash of
    // every parent folder falls out of hashing the full name once.
    let h = this.ha ^ Math.imul(byte + 1, 0xcc9e2d51);
    h = (h << 13) | (h >>> 19);
    this.ha = (Math.imul(h, 5) + 0xe6546b64) | 0;
    h = this.hb ^ Math.imul(byte + 1, 0x1b873593);
    h = (h << 17) | (h >>> 15);
    this.hb = (Math.imul(h, 0x9e3779b1) + 0x38495ab5) | 0;
  }

  private lookup(name: Buffer): number {
    this.start();
    for (let i = 0; i < name.length; i += 1) this.step(name[i]!);
    return this.find();
  }

  private slotFor(ha: number, hb: number): number {
    const mask = this.a.length - 1;
    let h = ha ^ (hb >>> 7);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    let slot = (h ^ (h >>> 13)) & mask;
    while (this.flags[slot] !== 0 && (this.a[slot] !== ha || this.b[slot] !== hb)) {
      slot = (slot + 1) & mask;
    }
    return slot;
  }

  private find(): number {
    const slot = this.slotFor(this.ha >>> 0, this.hb >>> 0);
    return this.flags[slot] === 0 ? -1 : slot;
  }

  private insert(flag: number): number {
    const ha = this.ha >>> 0;
    const hb = this.hb >>> 0;
    let slot = this.slotFor(ha, hb);
    if (this.flags[slot] === 0) {
      if ((this.used + 1) * 4 > this.a.length * 3) {
        this.grow();
        slot = this.slotFor(ha, hb);
      }
      this.a[slot] = ha;
      this.b[slot] = hb;
      this.used += 1;
    }
    this.flags[slot]! |= USED | flag;
    return slot;
  }

  private grow(): void {
    const { a, b, flags, sizes } = this;
    const capacity = a.length * 2;
    this.a = new Uint32Array(capacity);
    this.b = new Uint32Array(capacity);
    this.flags = new Uint8Array(capacity);
    this.sizes = new Float64Array(capacity);
    for (let i = 0; i < flags.length; i += 1) {
      if (flags[i] === 0) continue;
      const slot = this.slotFor(a[i]!, b[i]!);
      this.a[slot] = a[i]!;
      this.b[slot] = b[i]!;
      this.flags[slot] = flags[i]!;
      this.sizes[slot] = sizes[i]!;
    }
  }
}
