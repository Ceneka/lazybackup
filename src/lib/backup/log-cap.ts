/**
 * Log cap shared by backup history and restore records.
 *
 * Kept in its own module so `restore-runs.ts` (and the restore route) do not
 * pull the whole history/notify graph just to truncate a log.
 */

/** Stored log cap: keeps SQLite rows small; the tail has the failure text. */
export const LOG_OUTPUT_MAX_CHARS = 512 * 1024;

/**
 * Cap a log before storing it.
 *
 * Keeps the LAST 512K characters (errors are at the end) and prefixes a
 * marker with how many characters were dropped. Smaller logs are untouched.
 */
export function capLogOutput(logOutput?: string | null): string | null | undefined {
  if (logOutput == null || logOutput.length <= LOG_OUTPUT_MAX_CHARS) {
    return logOutput;
  }
  const truncated = logOutput.length - LOG_OUTPUT_MAX_CHARS;
  let tail = logOutput.slice(-LOG_OUTPUT_MAX_CHARS);
  // Do not start the stored tail in the middle of a surrogate pair.
  const first = tail.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) {
    tail = tail.slice(1);
  }
  return `…[truncated ${truncated} characters]\n${tail}`;
}
