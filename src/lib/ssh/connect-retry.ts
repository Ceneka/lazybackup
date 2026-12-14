/**
 * Retry policy and helper for establishing an SSH connection (ControlMaster
 * start) after a transient network/handshake failure.
 *
 * Only the connection establishment is retried: remote commands and transfers
 * are never replayed here, because repeating a command could duplicate side
 * effects and a partial transfer is not safe to restart blindly.
 */

/** Total attempts allowed for one connection establishment (1 initial + 2 retries). */
export const DEFAULT_SSH_CONNECT_MAX_ATTEMPTS = 3;

/** Backoff before retry 1 and retry 2: 2 s and 5 s. */
export const DEFAULT_SSH_CONNECT_BACKOFF_MS = [2_000, 5_000] as const;

/** Failures that no amount of retrying can fix: auth, host key, key material, abort/cancel. */
const NON_RETRYABLE_PATTERNS: RegExp[] = [
  /permission denied/i,
  /host key verification failed/i,
  /remote host identification has changed/i,
  /host key mismatch/i,
  /too many authentication failures/i,
  /no supported authentication/i,
  /authentication failed/i,
  /invalid authentication configuration/i,
  /private key/i,
  /(?:incorrect|bad|wrong) passphrase/i,
  /load key .*: (?:invalid format|bad permissions)/i,
  /error in libcrypto/i,
  /executable ssh temp dir/i,
  /AbortError/i,
  /abort(?:ed)?\b/i,
  /\bcancell?ed\b/i,
];

/**
 * Network/handshake errors that are safe to retry while opening the control
 * master. Case-insensitive; includes the local errno codes reported by
 * `spawn`/`ssh` when the host is momentarily out of resources.
 */
const TRANSIENT_PATTERNS: RegExp[] = [
  /connection timed out/i,
  /operation timed out/i,
  /connection reset by peer/i,
  /connection closed by/i,
  /kex_exchange_identification/i,
  /ssh_exchange_identification/i,
  /banner exchange/i,
  /connection refused/i,
  /no route to host/i,
  /network is unreachable/i,
  /temporary failure in name resolution/i,
  /could not resolve hostname/i,
  /name or service not known/i,
  /broken pipe/i,
  /mux_client_request_session/i,
  /ControlSocket .* already exists/i,
  /\bEAGAIN\b/i,
  /\bEMFILE\b/i,
  /\bENFILE\b/i,
  /\bETIMEDOUT\b/i,
  /\bECONNRESET\b/i,
];

/** Short labels for the common transient causes, used in the retry log line. */
const TRANSIENT_REASON_LABELS: Array<[RegExp, string]> = [
  [/connection timed out/i, 'Connection timed out'],
  [/operation timed out/i, 'Operation timed out'],
  [/connection reset by peer/i, 'Connection reset by peer'],
  [/connection closed by/i, 'Connection closed by peer'],
  [/kex_exchange_identification/i, 'kex_exchange_identification'],
  [/ssh_exchange_identification/i, 'ssh_exchange_identification'],
  [/banner exchange/i, 'banner exchange'],
  [/connection refused/i, 'Connection refused'],
  [/no route to host/i, 'No route to host'],
  [/network is unreachable/i, 'Network is unreachable'],
  [/temporary failure in name resolution/i, 'Temporary failure in name resolution'],
  [/could not resolve hostname/i, 'Could not resolve hostname'],
  [/name or service not known/i, 'Name or service not known'],
  [/broken pipe/i, 'Broken pipe'],
  [/mux_client_request_session/i, 'mux_client_request_session'],
  [/ControlSocket .* already exists/i, 'ControlSocket already exists'],
  [/\bEAGAIN\b/i, 'EAGAIN'],
  [/\bEMFILE\b/i, 'EMFILE'],
  [/\bENFILE\b/i, 'ENFILE'],
  [/\bETIMEDOUT\b/i, 'ETIMEDOUT'],
  [/\bECONNRESET\b/i, 'ECONNRESET'],
];

function extractErrorText(input: unknown): string {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object') return String(input ?? '');
  const record = input as {
    message?: unknown;
    stderr?: unknown;
    stdout?: unknown;
    code?: unknown;
    name?: unknown;
  };
  const parts: string[] = [];
  if (typeof record.message === 'string') parts.push(record.message);
  if (typeof record.stderr === 'string') parts.push(record.stderr);
  if (typeof record.stdout === 'string') parts.push(record.stdout);
  if (typeof record.code === 'string') parts.push(record.code);
  if (typeof record.name === 'string') parts.push(record.name);
  return parts.length > 0 ? parts.join('\n') : String(input);
}

/**
 * Whether an SSH connection-establishment failure is transient and worth
 * retrying. Auth/host-key/key-material errors and aborts are never retryable,
 * even if their text also contains a transient-looking substring.
 */
export function isTransientSshConnectError(input: unknown): boolean {
  const text = extractErrorText(input);
  if (!text.trim()) return false;
  if (NON_RETRYABLE_PATTERNS.some((pattern) => pattern.test(text))) return false;
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(text));
}

/** A concise cause for the retry log line. */
export function summarizeSshConnectError(input: unknown): string {
  const text = extractErrorText(input);
  for (const [pattern, label] of TRANSIENT_REASON_LABELS) {
    if (pattern.test(text)) return label;
  }
  const line = text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(Boolean);
  const collapsed = (line ?? 'unknown error').replace(/\s+/g, ' ');
  return collapsed.length > 160 ? `${collapsed.slice(0, 157)}...` : collapsed;
}

function formatBackoffDelay(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`;
}

export type ConnectRetrySleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export type ConnectRetryInfo = {
  /** Upcoming attempt number (2 on the first retry). */
  attempt: number;
  maxAttempts: number;
  /** Backoff before the upcoming attempt, in milliseconds. */
  delayMs: number;
  /** Short cause extracted from the failed attempt. */
  reason: string;
  error: unknown;
  /** Ready-to-log line. */
  message: string;
};

export type WithConnectRetryOptions = {
  /** Total attempts, including the first one. Default 3. */
  maxAttempts?: number;
  /** Backoff before each retry. Default [2000, 5000]. */
  backoffMs?: readonly number[];
  signal?: AbortSignal;
  /** Target label for the default log line (e.g. `user@host:port`). */
  target?: string;
  /** Called with the readable retry line before each backoff. */
  onRetry?: (message: string, info: ConnectRetryInfo) => void;
  /** Best-effort cleanup of what a failed attempt left behind, before the next one. */
  cleanup?: (error: unknown) => Promise<void> | void;
  /** Injectable sleep for tests (default waits with an abort listener). */
  sleep?: ConnectRetrySleep;
  /** Override the retryability decision (defaults to isTransientSshConnectError). */
  isRetryable?: (error: unknown) => boolean;
  /** Override the short reason used in the log line. */
  describeError?: (error: unknown) => string;
};

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error('This operation was aborted');
  error.name = 'AbortError';
  return error;
}

const defaultSleep: ConnectRetrySleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortReason(signal!));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Run `operation` (one connection-establishment attempt) with retries on
 * transient errors. Non-transient errors abort immediately with the original
 * error; an already-aborted signal rejects with the signal's reason.
 */
export async function withConnectRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: WithConnectRetryOptions = {}
): Promise<T> {
  const maxAttempts = Math.max(
    1,
    Math.trunc(options.maxAttempts ?? DEFAULT_SSH_CONNECT_MAX_ATTEMPTS)
  );
  const backoffs = options.backoffMs ?? DEFAULT_SSH_CONNECT_BACKOFF_MS;
  const isRetryable = options.isRetryable ?? isTransientSshConnectError;
  const describeError = options.describeError ?? summarizeSshConnectError;
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt += 1) {
    if (options.signal?.aborted) {
      throw abortReason(options.signal);
    }
    try {
      return await operation(attempt);
    } catch (error) {
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
      if (attempt >= maxAttempts || !isRetryable(error)) {
        throw error;
      }
      try {
        await options.cleanup?.(error);
      } catch {
        // Cleanup is best-effort; it must not mask the connection failure.
      }
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
      const delayMs = backoffs[Math.min(attempt - 1, backoffs.length - 1)] ?? 0;
      const nextAttempt = attempt + 1;
      const reason = describeError(error);
      const targetPrefix = options.target
        ? `SSH connection to ${options.target} failed`
        : 'SSH connection failed';
      const message =
        `${targetPrefix} (${reason}); retrying in ${formatBackoffDelay(delayMs)} ` +
        `(attempt ${nextAttempt}/${maxAttempts})`;
      const info: ConnectRetryInfo = {
        attempt: nextAttempt,
        maxAttempts,
        delayMs,
        reason,
        error,
        message,
      };
      options.onRetry?.(message, info);
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
      await sleep(delayMs, options.signal);
      if (options.signal?.aborted) {
        throw abortReason(options.signal);
      }
    }
  }
}
