// Every call to the local agent goes through here: the token header the page
// was served with, plus the CSRF header and JSON body that mutations require.

declare const localApiToken: string;

export class ApiError extends Error {
  name = 'ApiError';
  /** Machine-readable reason from the agent, e.g. `key_backup_required`. */
  code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

const UNREACHABLE = 'LazyBro couldn’t reach its own local service. Try again in a moment.';
const FALLBACK = 'Something went wrong. Try again.';

function token(): string {
  try {
    return typeof localApiToken === 'string' ? localApiToken : '';
  } catch {
    return '';
  }
}

export async function api<T = unknown>(
  path: string,
  options: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown } = {}
): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-LazyBro-Token': token(),
  };
  if (method !== 'GET') headers['X-LazyBro-CSRF'] = '1';

  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    throw new ApiError(UNREACHABLE);
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string } & T;
  if (!res.ok) throw new ApiError(data.error || FALLBACK, typeof data.code === 'string' ? data.code : undefined);
  return data as T;
}

/** The message to show for any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return FALLBACK;
}
