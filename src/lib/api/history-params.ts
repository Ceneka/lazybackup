/** Bounds for `GET /api/history` (the list endpoint is used by agents too). */

export const HISTORY_DEFAULT_LIMIT = 1000;
export const HISTORY_MAX_LIMIT = 500;
export const HISTORY_MIN_LIMIT = 1;

function parseIntOrNull(raw: string | null): number | null {
  if (raw == null || !raw.trim()) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Default stays the historical 1000 when the caller sends nothing usable, then
 * the value is clamped to 1–500: a single request can never materialize an
 * unbounded history page (or a huge `limit` from a stray query string).
 */
export function parseHistoryListLimit(raw: string | null): number {
  const parsed = parseIntOrNull(raw) ?? HISTORY_DEFAULT_LIMIT;
  return Math.min(HISTORY_MAX_LIMIT, Math.max(HISTORY_MIN_LIMIT, parsed));
}

/** Non-numeric or negative offsets fall back to 0 (no upper bound). */
export function parseHistoryListOffset(raw: string | null): number {
  const parsed = parseIntOrNull(raw) ?? 0;
  return Math.max(0, parsed);
}
