/**
 * Which lines of a run log say that a backup finished but needs attention.
 * Client-safe: no Node-only imports.
 */
import { LOG_SECTION } from './log-format'

const WARNING_LINE_RE = new RegExp(
  [
    // Our own notices, and the per-file ones of the streaming path backups.
    '(?:(?:Incremental source|Full source tar): )?warning: ',
    'Full source tar: and \\d+ more warnings',
    'Retention failed(?::| for )',
    'Low disk space: ',
    'Chunk GC warning: ',
    'Post-backup command failed ',
  ].join('|'),
  'iy'
)

/** Notices the database clients print on every run, whatever the backup did. */
const CLIENT_NOISE_RE = /^warning: option --ssl-verify-server-cert is disabled/i

const SECTION_RE = /^={10} .+ ={10}$/
/** What the user's own commands print is not ours to judge. */
const COMMAND_SECTIONS: readonly string[] = [LOG_SECTION.preBackup, LOG_SECTION.postBackup]
const COMMAND_FAILED_RE = /^Post-backup command failed /

function* warningLines(logOutput: string | null | undefined): Generator<string> {
  let inCommands = false
  for (const raw of (logOutput ?? '').split('\n')) {
    const line = raw.trimEnd()
    if (SECTION_RE.test(line)) {
      inCommands = COMMAND_SECTIONS.includes(line)
      continue
    }
    if (inCommands && !COMMAND_FAILED_RE.test(line)) continue
    WARNING_LINE_RE.lastIndex = 0
    if (WARNING_LINE_RE.test(line) && !CLIENT_NOISE_RE.test(line)) yield line
  }
}

export function hasRunWarnings(logOutput: string | null | undefined): boolean {
  return !warningLines(logOutput).next().done
}

/** The first `limit` warning lines and how many there are in total. */
export function listRunWarnings(
  logOutput: string | null | undefined,
  limit = 5
): { lines: string[]; total: number } {
  const lines: string[] = []
  let total = 0
  for (const line of warningLines(logOutput)) {
    total += 1
    if (lines.length < limit) lines.push(line)
  }
  return { lines, total }
}
