/**
 * Errors the own-backup code raises. `code` is stable and shown to the UI;
 * `message` is friend-facing copy and never raw parser or stack text.
 */
export type OwnErrorCode =
  | 'invalid'
  | 'not_found'
  | 'not_connected'
  | 'key_backup_required'
  | 'key_missing'
  | 'key_exists'
  | 'wrong_key'
  | 'bad_passphrase'
  | 'different_key'
  | 'target_not_empty'
  | 'remote_copies_remain'
  | 'busy'
  | 'conflict'
  | 'paused'
  | 'rejected'
  | 'host_error'
  | 'damaged'
  | 'source_empty'
  | 'source_unreadable'
  | 'failed';

const DEFAULT_STATUS: Record<OwnErrorCode, number> = {
  invalid: 400,
  not_found: 404,
  not_connected: 409,
  key_backup_required: 409,
  key_missing: 409,
  key_exists: 409,
  wrong_key: 409,
  bad_passphrase: 400,
  different_key: 400,
  target_not_empty: 409,
  remote_copies_remain: 409,
  busy: 409,
  conflict: 409,
  paused: 403,
  rejected: 400,
  host_error: 502,
  damaged: 500,
  source_empty: 409,
  source_unreadable: 409,
  failed: 500,
};

export class OwnError extends Error {
  readonly code: OwnErrorCode;
  readonly status: number;
  /** Network or 5xx from the host: worth retrying with backoff. */
  readonly retryable: boolean;

  constructor(
    code: OwnErrorCode,
    message: string,
    options: { status?: number; retryable?: boolean } = {}
  ) {
    super(message);
    this.name = 'OwnError';
    this.code = code;
    this.status = options.status ?? DEFAULT_STATUS[code];
    this.retryable = options.retryable ?? false;
  }
}

export function isOwnError(error: unknown): error is OwnError {
  return error instanceof OwnError;
}

export function errorMessage(error: unknown, fallback = 'Something went wrong'): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return fallback;
}
