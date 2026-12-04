import fs from 'node:fs'
import path from 'node:path'
import util from 'node:util'

/** Log file kept next to config.json; a hidden Windows console makes stdout useless. */
export const LOG_FILE_NAME = 'lazybro.log'
/** Rotate to `<name>.1` at startup once the file grows past this. */
export const LOG_MAX_BYTES = 1024 * 1024

export function logFilePath(dataDir: string): string {
  return path.join(dataDir, LOG_FILE_NAME)
}

/** One line per call: ISO timestamp, then the console-style rendering of the arguments. */
export function formatLogLine(args: unknown[], now: Date = new Date()): string {
  return `${now.toISOString()} ${util.format(...args)}\n`
}

/** Appends one line. Logging must never crash the app, so write errors are swallowed. */
export function appendLogLine(file: string, args: unknown[], now?: Date): void {
  try {
    // Owner-only like config.json; the mode applies when the file is created.
    fs.appendFileSync(file, formatLogLine(args, now), { mode: 0o600 })
  } catch {
    /* unwritable data dir: stdout still has the line */
  }
}

/** Moves an oversized log aside to `<file>.1`, replacing any older copy. */
export function rotateLogIfNeeded(file: string, maxBytes: number = LOG_MAX_BYTES): boolean {
  try {
    if (fs.statSync(file).size <= maxBytes) return false
  } catch {
    return false
  }
  try {
    fs.rmSync(`${file}.1`, { force: true })
    fs.renameSync(file, `${file}.1`)
    return true
  } catch {
    return false
  }
}

/**
 * Makes a value safe for one log line or one stdout protocol line: control
 * characters (newlines above all) are written as \xNN so a path with a line
 * break cannot start a new line of its own.
 */
export function singleLine(text: string, max = 300): string {
  return text
    .replace(/[\u0000-\u001f\u007f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`)
    .slice(0, max)
}

export type LogOptions = {
  /**
   * Desktop mode: the shell reads protocol lines from stdout, so every console
   * line goes to stderr instead. The file mirror is unchanged.
   */
  desktop?: boolean
  /** Rotate an oversized log before mirroring. Off when the caller rotates later. */
  rotate?: boolean
}

/**
 * Mirrors console.log/info/warn/error into the data dir's log file and records
 * fatal errors before exiting with code 1. Call once, as early as possible in main.
 * Returns the log path so the UI can show it.
 */
export function startFileLog(dataDir: string, options: LogOptions = {}): string {
  const file = logFilePath(dataDir)
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  } catch {
    /* appendLogLine reports nothing; stdout keeps working */
  }
  if (options.rotate !== false) rotateLogIfNeeded(file)

  const toStderr = options.desktop === true
  const methods = ['log', 'info', 'warn', 'error'] as const
  for (const method of methods) {
    const original = console[method].bind(console)
    const sink = toStderr && method !== 'error' ? (text: string) => process.stderr.write(text) : null
    console[method] = (...args: unknown[]) => {
      try {
        if (sink) sink(`${util.format(...args)}\n`)
        else original(...args)
      } catch {
        /* no stdout (hidden Windows console): the file is the record */
      }
      appendLogLine(file, args)
    }
  }

  const fatal = (kind: string, error: unknown) => {
    appendLogLine(file, [`[lazybro] ${kind}:`, error])
    process.exit(1)
  }
  process.on('uncaughtException', (error) => fatal('uncaught exception', error))
  process.on('unhandledRejection', (reason) => fatal('unhandled rejection', reason))
  return file
}
