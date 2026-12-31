import { shellSingleQuote } from '@/lib/ssh/rsync';
import { errorSnippet } from './error-snippet';
import { formatPreBackupCommandLog } from './log-format';

/**
 * Post-backup and on-failure commands ("lifecycle hooks").
 *
 * They run on the same host as pre-backup commands (this host, or the source
 * server over SSH), with the same output capture, and are skipped for source
 * types that have no shell host (S3, Git) or must never execute commands
 * against the packed data (LazyBackup instance). Unlike pre-backup, neither can
 * decide the run's outcome: post-backup only runs once the artifact is safe,
 * and on-failure only adds context to a run that already failed.
 */

export type LifecycleCommandStatus = 'success' | 'failed' | 'cancelled';

export type LifecycleCommandLabel = 'post-backup' | 'on-failure';

export type LifecycleCommandResult = {
  stdout: string;
  stderr: string;
  code?: number | null;
};

export type LifecycleCommandFailure = {
  command: string;
  code: number | null;
  stderr: string;
};

export type LifecycleCommandExecution = {
  log: string;
  failures: LifecycleCommandFailure[];
};

export type LifecycleCommandExecutor = (
  command: string,
  options: { timeoutMs: number }
) => Promise<LifecycleCommandResult>;

export type LifecycleHookContext = {
  backupId?: string | null;
  backupName?: string | null;
  historyId?: string | null;
  status: LifecycleCommandStatus;
  /** The run's artifact path (empty when nothing landed). */
  artifactPath?: string | null;
  /** Failure message; ignored (empty) on success. */
  errorMessage?: string | null;
};

/** `LB_ERROR` is collapsed to one line and capped so a shell env stays sane. */
export const LB_ERROR_MAX_CHARS = 500;

/**
 * Hard ceilings for one hook. Post-backup may legitimately restart a service
 * but must never keep a successful run open forever; on-failure gets a short
 * budget so it cannot delay the failure row/webhook.
 */
export const POST_BACKUP_COMMAND_TIMEOUT_MS = 5 * 60_000;
export const ON_FAILURE_COMMAND_TIMEOUT_MS = 60_000;

const FAILURE_DETAIL_MAX = 300;

export function formatLifecycleCommandBudget(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

/** Collapse a failure message to one line and truncate it for `LB_ERROR`. */
export function oneLineHookError(message: string | null | undefined): string {
  if (!message) return '';
  const collapsed = message.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= LB_ERROR_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, LB_ERROR_MAX_CHARS - 1)}…`;
}

const HOOK_ENV_KEYS = [
  'LB_BACKUP_ID',
  'LB_BACKUP_NAME',
  'LB_HISTORY_ID',
  'LB_STATUS',
  'LB_ARTIFACT',
  'LB_ERROR',
] as const;

/**
 * Shell assignments prepended to every command, exported in the shell that
 * runs it (`export A='x' B='y'; command`). A bare `A=x command` would not let
 * the command's own `$A` expand, and the quoting helper makes a backup name
 * with quotes, `$` or newlines safe. Works for a local `/bin/sh -c` line and
 * for a command sent through SSH.
 */
export function buildLifecycleEnvPrefix(context: LifecycleHookContext): string {
  const values: Record<(typeof HOOK_ENV_KEYS)[number], string> = {
    LB_BACKUP_ID: context.backupId ?? '',
    LB_BACKUP_NAME: context.backupName ?? '',
    LB_HISTORY_ID: context.historyId ?? '',
    LB_STATUS: context.status,
    LB_ARTIFACT: context.artifactPath ?? '',
    LB_ERROR: context.status === 'failed' ? oneLineHookError(context.errorMessage) : '',
  };
  const assignments = HOOK_ENV_KEYS.map(
    (key) => `${key}=${shellSingleQuote(values[key])}`
  ).join(' ');
  return `export ${assignments};`;
}

function splitCommandLines(commandsText: string): string[] {
  return commandsText
    .split('\n')
    .map((line) => line.replace(/\r$/, '').trim())
    .filter(Boolean);
}

function isAbortError(error: {
  name?: string;
  killed?: boolean;
  signal?: string;
}): boolean {
  return error.killed === true || error.name === 'AbortError' || error.signal === 'SIGTERM';
}

type ThrownCommandError = {
  code?: unknown;
  stdout?: string;
  stderr?: string;
  message?: string;
  name?: string;
  killed?: boolean;
  signal?: string;
};

/**
 * Run the newline-separated hook commands in order, prefixing every one with
 * the `LB_*` environment. Tags (runner label) are formatted by the caller.
 *
 * `budgetMs` bounds the whole block: each command gets the remaining budget as
 * its own timeout, and commands left after the deadline are skipped with a
 * line in the log. Nothing here throws; failures are returned.
 */
export async function runLifecycleCommands(options: {
  commandsText: string;
  execute: LifecycleCommandExecutor;
  envPrefix: string;
  label: LifecycleCommandLabel;
  budgetMs: number;
  /** Test seam: clock in milliseconds. */
  now?: () => number;
}): Promise<LifecycleCommandExecution> {
  const now = options.now ?? Date.now;
  const commands = splitCommandLines(options.commandsText);
  const deadline = now() + options.budgetMs;
  const commandLogs: string[] = [];
  const failures: LifecycleCommandFailure[] = [];

  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index];
    const remaining = deadline - now();
    if (remaining <= 0) {
      const skipped = commands.length - index;
      commandLogs.push(
        `${options.label} commands stopped after ${formatLifecycleCommandBudget(
          options.budgetMs
        )}: time limit reached, ${skipped} command(s) not run`
      );
      break;
    }

    const prefixedCommand = options.envPrefix
      ? `${options.envPrefix} ${command}`
      : command;
    console.log(`Executing ${options.label} command: ${command}`);

    try {
      const result = await options.execute(prefixedCommand, { timeoutMs: remaining });
      commandLogs.push(formatPreBackupCommandLog(command, result));
      if (result.stderr) {
        console.warn(`${options.label} command produced output on stderr: ${result.stderr}`);
      }
      if (typeof result.code === 'number' && result.code !== 0) {
        failures.push({ command, code: result.code, stderr: result.stderr || '' });
      }
    } catch (err: unknown) {
      const e = err as ThrownCommandError;
      const code = typeof e.code === 'number' ? e.code : null;
      let stderr = e.stderr || e.message || '';
      if (isAbortError(e)) {
        const seconds = Math.ceil(remaining / 1000);
        stderr = stderr
          ? `timed out after ${seconds}s: ${stderr}`
          : `timed out after ${seconds}s`;
      }
      commandLogs.push(
        formatPreBackupCommandLog(command, {
          code,
          stdout: e.stdout || '',
          stderr,
        })
      );
      failures.push({ command, code, stderr });
    }
  }

  return { log: commandLogs.join('\n\n'), failures };
}

/** One compact line per failed hook command (post-backup / on-failure). */
export function formatLifecycleFailureLines(
  label: LifecycleCommandLabel,
  failures: LifecycleCommandFailure[]
): string {
  const prefix = label === 'post-backup' ? 'Post-backup command failed' : 'On-failure command failed';
  return failures
    .map((failure) => {
      const code = failure.code === null ? 'unknown' : String(failure.code);
      const command = failure.command.trim() || '(empty command)';
      const detail = errorSnippet(failure.stderr, FAILURE_DETAIL_MAX);
      return detail
        ? `${prefix} (exit ${code}): ${command} — ${detail}`
        : `${prefix} (exit ${code}): ${command}`;
    })
    .join('\n');
}
