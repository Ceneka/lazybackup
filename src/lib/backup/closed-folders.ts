/**
 * Folders whose archived mode keeps their owner from writing into them.
 *
 * Root ignores such modes, any other user cannot extract into them: BusyBox
 * tar applies a folder's mode at once, and GNU tar as soon as a member outside
 * the folder follows. Restores therefore send these folders writable and set
 * their real mode afterwards, deepest first. BusyBox tar also leaves folders
 * that already exist alone, so a merge opens them first.
 */
import { Readable } from 'stream';
import { shellSingleQuote } from '@/lib/ssh/rsync';

const OWNER_RWX = 0o700;
const RECORD_BYTES = 8;

export function isClosedFolderMode(mode: number): boolean {
  return (mode & OWNER_RWX) !== OWNER_RWX;
}

/** Compact list (name bytes + 8 bytes each) readable in both directions. */
export class ClosedFolders {
  private names: Buffer = Buffer.alloc(4096);
  private used = 0;
  private records = new Uint32Array(512);
  count = 0;

  push(name: Buffer, mode: number): void {
    if (this.used + name.length > this.names.length) {
      const grown = Buffer.alloc(Math.max(this.names.length * 2, this.used + name.length));
      this.names.copy(grown, 0, 0, this.used);
      this.names = grown;
    }
    if ((this.count + 1) * 2 > this.records.length) {
      const grown = new Uint32Array(this.records.length * 2);
      grown.set(this.records);
      this.records = grown;
    }
    name.copy(this.names, this.used);
    this.used += name.length;
    this.records[this.count * 2] = this.used;
    this.records[this.count * 2 + 1] = mode;
    this.count += 1;
  }

  private at(index: number): { name: Buffer; mode: number } {
    const start = index === 0 ? 0 : this.records[(index - 1) * 2]!;
    return {
      name: this.names.subarray(start, this.records[index * 2]!),
      mode: this.records[index * 2 + 1]!,
    };
  }

  /**
   * Input for {@link buildFolderModesCommand}: open (parents first) or set the
   * archived modes (deepest first). `strip` bytes are cut from every name.
   */
  modeList(action: 'open' | 'close', options: { strip: number; mask?: number }): Readable {
    const self = this;
    function* records(): Generator<Buffer> {
      let batch: Buffer[] = [];
      let bytes = 0;
      for (let i = 0; i < self.count; i += 1) {
        const { name, mode } = self.at(action === 'open' ? i : self.count - 1 - i);
        const change = action === 'open' ? 'u+rwx' : (mode & ~(options.mask ?? 0)).toString(8);
        const record = Buffer.concat([
          Buffer.from(`${change}\0`),
          name.subarray(options.strip),
          Buffer.from([0]),
        ]);
        batch.push(record);
        bytes += record.length + RECORD_BYTES;
        if (bytes >= 64 * 1024) {
          yield Buffer.concat(batch);
          batch = [];
          bytes = 0;
        }
      }
      if (batch.length > 0) yield Buffer.concat(batch);
    }
    return Readable.from(records(), { objectMode: false });
  }
}

/**
 * Reads `mode\0relative path\0…` on stdin. A path that is missing, is not a
 * folder, or is reached through a symlink is skipped, so nothing outside
 * `dirWord` changes. Works with GNU, BusyBox and BSD tools.
 */
export function buildFolderModesCommand(dirWord: string): string {
  const script = [
    'b=$1; shift',
    'while [ $# -ge 2 ]; do',
    'm=$1; t=$b/$2; shift 2; p=${t%/*}',
    'if [ -d "$t" ] && [ ! -L "$t" ] && [ "$(cd -P -- "$p" 2>/dev/null && pwd -P)" = "$p" ]; then',
    'chmod "$m" "$t"; fi',
    'done; exit 0',
  ].join('\n');
  return `b=$(cd -P -- ${dirWord} && pwd -P) && xargs -0 -n 200 sh -c ${shellSingleQuote(script)} sh "$b"`;
}
