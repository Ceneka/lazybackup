/**
 * Bounded reader for rsync output.
 *
 * `rsync -v` prints one line per transferred file, so the output of a large
 * first backup has no useful upper bound. Only three things in it matter
 * afterwards: the statistics at the end, the symlinks `--safe-links` skipped
 * (anywhere in the output) and the files that vanished (exit 24). This keeps a
 * tail plus those facts, however long the output is.
 */
import { StringDecoder } from 'string_decoder';
import { SYMLINK_TOTAL_RE, skippedSymlinkTotalLine } from '@/lib/backup/log-format';

/** Tail kept per stream. Run logs are capped at 512 KiB, so more is never shown. */
export const RSYNC_OUTPUT_TAIL_BYTES = 1024 * 1024;
/** Skipped-symlink lines kept verbatim; the rest is only counted. */
export const MAX_SKIPPED_SYMLINK_LINES = 1000;
const MAX_LINE_CHARS = 64 * 1024;
const MAX_VANISHED_NAMES = 20;

const UNSAFE_SYMLINK_RE = /^\s*ignoring unsafe symlink "(.*)"\s*(?:->|=>)\s*"(.*)"\s*$/;
const VANISHED_RE = /(file|directory) has vanished: "(.*)"/;

export type RsyncOutputSummary = {
  stdout: string;
  stderr: string;
  vanished: { count: number; names: string[] };
};

class LineTail {
  private readonly decoder = new StringDecoder('utf8');
  private carry = '';
  private lines: string[] = [];
  private head = 0;
  private bytes = 0;
  dropped = 0;

  constructor(private readonly onLine: (line: string) => boolean) {}

  push(chunk: Buffer | string): void {
    const text = this.carry + (typeof chunk === 'string' ? chunk : this.decoder.write(chunk));
    let start = 0;
    for (;;) {
      const end = text.indexOf('\n', start);
      if (end === -1) break;
      this.add(text.slice(start, end));
      start = end + 1;
    }
    this.carry = text.slice(start);
    if (this.carry.length > MAX_LINE_CHARS) {
      this.add(this.carry);
      this.carry = '';
    }
  }

  private add(line: string): void {
    if (!this.onLine(line)) return;
    this.lines.push(line);
    this.bytes += line.length + 1;
    while (this.bytes > RSYNC_OUTPUT_TAIL_BYTES && this.head < this.lines.length - 1) {
      this.bytes -= this.lines[this.head]!.length + 1;
      this.head += 1;
      this.dropped += 1;
    }
    if (this.head > 4096 && this.head * 2 > this.lines.length) {
      this.lines = this.lines.slice(this.head);
      this.head = 0;
    }
  }

  finish(): string {
    const rest = this.carry + this.decoder.end();
    this.carry = '';
    if (rest) this.add(rest);
    const text = this.lines.slice(this.head).join('\n');
    return this.dropped > 0
      ? `… (${this.dropped} earlier lines of rsync output omitted)\n${text}`
      : text;
  }
}

export class RsyncOutputCollector {
  private readonly symlinkLines: string[] = [];
  private symlinkCount = 0;
  private vanishedCount = 0;
  private readonly vanishedNames: string[] = [];
  private readonly out = new LineTail((line) => this.inspect(line));
  private readonly err = new LineTail((line) => this.inspect(line));

  readonly onStdout = (chunk: Buffer | string): void => {
    this.out.push(chunk);
  };

  readonly onStderr = (chunk: Buffer | string): void => {
    this.err.push(chunk);
  };

  /** Returns whether the line also belongs in the tail. */
  private inspect(line: string): boolean {
    if (UNSAFE_SYMLINK_RE.test(line)) {
      this.symlinkCount += 1;
      if (this.symlinkLines.length < MAX_SKIPPED_SYMLINK_LINES) this.symlinkLines.push(line);
      return false;
    }
    const vanished = VANISHED_RE.exec(line);
    if (vanished) {
      this.vanishedCount += 1;
      if (this.vanishedNames.length < MAX_VANISHED_NAMES) this.vanishedNames.push(vanished[2]!);
      return this.vanishedCount <= MAX_VANISHED_NAMES;
    }
    return true;
  }

  finish(): RsyncOutputSummary {
    const stdout = this.out.finish();
    const stderr = this.err.finish();
    const head = [...this.symlinkLines];
    if (this.symlinkCount > this.symlinkLines.length) {
      head.push(skippedSymlinkTotalLine(this.symlinkCount));
    }
    return {
      stdout: [...head, stdout].filter(Boolean).join('\n'),
      stderr,
      vanished: { count: this.vanishedCount, names: [...this.vanishedNames] },
    };
  }
}

/** "Number of files" from rsync's own statistics, or null without them. */
export function rsyncFileTotal(stdout: string): number | null {
  const match = /^Number of files: ([\d,.]+)/m.exec(stdout);
  if (!match) return null;
  const parsed = Number(match[1]!.replace(/[,.]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Whether files that vanished while they were read may be accepted. A busy
 * folder loses a few; a source that was unmounted or emptied mid-run loses
 * most of them, and that run must not count as a good backup.
 * Returns the reason to fail, or null.
 */
export function vanishedFilesProblem(count: number, total: number | null): string | null {
  if (count === 0) return null;
  if (total === null) return 'the transfer statistics are missing, so the result cannot be trusted';
  if (count * 2 >= total || count > Math.max(100, Math.floor(total / 10))) {
    return `${count} of ${total} entries vanished while they were being read; the source may have been unmounted or emptied during the run`;
  }
  return null;
}

/** Capped warning block for files that vanished during a backup. */
export function vanishedFilesWarning(vanished: { count: number; names: string[] }): string {
  const lines = [
    `WARNING: ${vanished.count} file(s) vanished from the source while the backup was reading it (not in this backup, or kept there as last copied):`,
    ...vanished.names.map((name) => `- ${name}`),
  ];
  if (vanished.count > vanished.names.length) {
    lines.push(`- … and ${vanished.count - vanished.names.length} more`);
  }
  return lines.join('\n');
}

/** Sum of the {@link vanishedFilesWarning} counts in a run log. */
export function parseVanishedFileCount(logOutput: string | null | undefined): number {
  let count = 0;
  for (const match of (logOutput ?? '').matchAll(
    /^WARNING: (\d+) file\(s\) vanished from the source while the backup was reading it/gm
  )) {
    count += Number(match[1]);
  }
  return count;
}

/** rsync's "Partial transfer due to vanished source files". */
export const RSYNC_EXIT_VANISHED = 24;

export type RsyncResult = { stdout: string; stderr: string };

/**
 * Shared exit policy: 0 is success; 24 (and only 24) is success with a warning
 * when the caller allows it and only a small part vanished. Everything else,
 * 23 included, throws.
 */
export function resolveRsyncExit(options: {
  code: number | null;
  signal?: NodeJS.Signals | null;
  output: RsyncOutputSummary;
  allowVanished: boolean;
  /** First line of the error message. */
  failure: string;
}): RsyncResult {
  const { code, output } = options;
  if (code === 0) return { stdout: output.stdout, stderr: output.stderr };
  let detail = output.stderr.trim() || output.stdout.trim().split('\n').slice(-5).join('\n');
  if (code === RSYNC_EXIT_VANISHED && options.allowVanished) {
    const count = Math.max(1, output.vanished.count);
    const problem = vanishedFilesProblem(count, rsyncFileTotal(output.stdout));
    if (!problem) {
      return {
        stdout: `${output.stdout}\n${vanishedFilesWarning({ count, names: output.vanished.names })}`,
        stderr: output.stderr,
      };
    }
    detail = `${problem}\n${detail}`;
  }
  const status = options.signal
    ? `terminated by signal ${options.signal}`
    : `exit ${code ?? 'unknown'}`;
  const error = new Error(`${options.failure} (${status})${detail ? `: ${detail}` : ''}`);
  throw Object.assign(error, {
    code,
    signal: options.signal ?? null,
    stdout: output.stdout,
    stderr: output.stderr,
  });
}

/**
 * Symlink and `WARNING:` lines of a first leg (server → this host) whose other
 * output is not shown; the second leg cannot know about them.
 */
export function transferWarnings(stdout: string): string {
  const kept: string[] = [];
  let inWarning = false;
  for (const line of stdout.split('\n')) {
    inWarning = line.startsWith('WARNING:') || (inWarning && line.startsWith('- '));
    if (inWarning || UNSAFE_SYMLINK_RE.test(line) || SYMLINK_TOTAL_RE.test(line)) kept.push(line);
  }
  return kept.join('\n');
}
