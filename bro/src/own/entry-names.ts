/**
 * Where an archive entry goes on this computer.
 *
 * A name is only refused when it tries to leave the restore folder. A name that
 * is merely unusual is kept when the computer can store it, and otherwise saved
 * under a close, safe name, so one odd file never blocks the rest.
 */
import { createHash } from 'crypto';

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/i;
/** Characters no Windows file name may contain (the separator `\` included). */
const WINDOWS_FORBIDDEN = /[\u0000-\u001f<>:"|?*\\]/g;
const NAME_LIMIT = 255;

/** Path segments of an archive entry, without `./`, empty parts and the trailing slash. */
function segmentsOf(entryPath: string): string[] {
  return entryPath.split('/').filter((segment) => segment !== '' && segment !== '.');
}

/** Why an entry path would leave the restore folder, or null when it stays inside. */
export function escapingPath(value: string): string | null {
  if (value.startsWith('/')) return 'absolute path';
  if (value.includes('\u0000')) return 'invalid name';
  if (value.split('/').includes('..')) return 'parent-folder path';
  return null;
}

/** A name shown to a person: control characters are spelled out. */
export function printableName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f-\u009f]/g, (char) => {
    if (char === '\r') return '\\r';
    if (char === '\n') return '\\n';
    if (char === '\t') return '\\t';
    return `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
}

/** Length the way the platform's file systems count it: bytes on Linux, UTF-16 units elsewhere. */
function nameLength(name: string, platform: NodeJS.Platform): number {
  return platform === 'win32' || platform === 'darwin' ? name.length : Buffer.byteLength(name);
}

/** Shorten a name to the limit, keeping its extension and telling it apart by a hash. */
function limitLength(name: string, platform: NodeJS.Platform, reserve = 0): string {
  const limit = NAME_LIMIT - reserve;
  if (nameLength(name, platform) <= limit) return name;
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
  const tail = `~${createHash('sha256').update(name).digest('hex').slice(0, 8)}${extension}`;
  let head = '';
  for (const char of name.slice(0, name.length - extension.length)) {
    if (nameLength(head + char + tail, platform) > limit) break;
    head += char;
  }
  return head + tail;
}

/** One path segment as this platform can store it. Unchanged for ordinary names. */
export function storableSegment(segment: string, platform: NodeJS.Platform): string {
  let name = segment;
  if (platform === 'win32') {
    name = name.replace(WINDOWS_FORBIDDEN, '_');
    // Windows drops trailing dots and spaces, so `.. ` and `...` would name the
    // parent folder and `a.` would land on `a`.
    if (/[. ]$/.test(name)) name += '_';
    if (WINDOWS_RESERVED_NAME.test(name.split('.')[0]!.trim())) name = `_${name}`;
  } else if (name.split('\\').includes('..')) {
    // Legal here, but the tar reader treats `\` as a separator and would refuse it.
    name = name.replace(/\\/g, '_');
  }
  return limitLength(name, platform);
}

/** A symlink target as this platform can follow it; `.` and `..` keep their meaning. */
export function storableLinkTarget(target: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return target;
  return target
    .split(/[\\/]/)
    .map((segment) =>
      segment === '' || segment === '.' || segment === '..' ? segment : storableSegment(segment, platform)
    )
    .join('/');
}

export type PlacedEntry = {
  /** Path under the restore folder, `/`-separated; `''` is the folder itself. */
  rel: string;
  /** Why the entry got another name, or null when it kept its own. */
  renamed: 'name' | 'collision' | null;
};

/**
 * Hands out the path of every entry in one restore. Two entries never share a
 * file: the later one gets a ` (2)` suffix. Folders that end up with the same
 * name merge, which is also what a case-insensitive disk does.
 */
export function createEntryNamer(platform: NodeJS.Platform) {
  /** Folded path on disk → the archive path that took it. */
  const taken = new Map<string, string>();
  /** Archive path → path on disk, for entries that did not keep their own name. */
  const moved = new Map<string, string>();
  const fold = (rel: string): string => {
    if (platform === 'win32') return rel.toLowerCase();
    if (platform === 'darwin') return rel.normalize('NFC').toLowerCase();
    return rel;
  };

  return {
    place(entryPath: string, isDirectory: boolean): PlacedEntry {
      const segments = segmentsOf(entryPath);
      const source = segments.join('/');
      if (!source) return { rel: '', renamed: null };
      const stored = segments.map((segment) => storableSegment(segment, platform));
      const wanted = stored.join('/');
      const prior = taken.get(fold(wanted));
      if (prior === undefined || prior === source || isDirectory) {
        if (prior === undefined) taken.set(fold(wanted), source);
        if (wanted === source) return { rel: wanted, renamed: null };
        moved.set(source, wanted);
        return { rel: wanted, renamed: 'name' };
      }
      const parent = stored.slice(0, -1).join('/');
      const last = stored[stored.length - 1]!;
      for (let n = 2; ; n += 1) {
        const suffix = ` (${n})`;
        const name = `${limitLength(last, platform, suffix.length)}${suffix}`;
        const candidate = parent ? `${parent}/${name}` : name;
        if (taken.has(fold(candidate))) continue;
        taken.set(fold(candidate), source);
        moved.set(source, candidate);
        return { rel: candidate, renamed: 'collision' };
      }
    },
    /** Where an earlier entry went: the target of a hard link. */
    locate(entryPath: string): string {
      const segments = segmentsOf(entryPath);
      return (
        moved.get(segments.join('/')) ??
        segments.map((segment) => storableSegment(segment, platform)).join('/')
      );
    },
  };
}
