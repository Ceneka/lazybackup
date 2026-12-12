/**
 * Per-backup bandwidth limit helpers.
 *
 * The database column stores KiB/s (the unit rsync `--bwlimit` expects);
 * the form asks for MB/s because that is what people recognize. Restores are
 * never throttled — only backup runs.
 */

/** Smallest accepted limit: 1 KiB/s (one short line of text per second). */
export const MIN_BANDWIDTH_LIMIT_KBPS = 1;

/** Sanity ceiling: 10 GiB/s in KiB/s. */
export const MAX_BANDWIDTH_LIMIT_KBPS = 10_000_000;

/** True for an integer within the accepted KiB/s range. */
export function isValidBandwidthLimitKbps(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_BANDWIDTH_LIMIT_KBPS &&
    value <= MAX_BANDWIDTH_LIMIT_KBPS
  );
}

/** Throw unless `value` is an accepted KiB/s limit. Returns the number. */
export function assertBandwidthLimitKbps(value: number): number {
  if (!isValidBandwidthLimitKbps(value)) {
    throw new Error(
      `Invalid bandwidth limit: expected an integer between ${MIN_BANDWIDTH_LIMIT_KBPS} and ${MAX_BANDWIDTH_LIMIT_KBPS} KiB/s`
    );
  }
  return value;
}

/** KiB/s → bytes/s (KiB = 1024 bytes). */
export function bandwidthLimitBytesPerSecond(kbps: number): number {
  return assertBandwidthLimitKbps(kbps) * 1024;
}

function formatMbps(mbps: number): string {
  const rounded = mbps >= 100 ? mbps.toFixed(0) : mbps >= 10 ? mbps.toFixed(1) : mbps.toFixed(2);
  return rounded.includes('.') ? rounded.replace(/\.?0+$/, '') : rounded;
}

/** Human label used in logs and the detail page, e.g. `2.5 MB/s` or `Unlimited`. */
export function formatBandwidthLimit(kbps: number | null | undefined): string {
  if (kbps == null) return 'Unlimited';
  return `${formatMbps(kbps / 1024)} MB/s`;
}

/** Edit-form value (MB/s) for a stored limit, e.g. 2560 → `2.5`. */
export function formatBandwidthLimitInput(kbps: number | null | undefined): string {
  if (kbps == null) return '';
  return formatMbps(kbps / 1024);
}

/**
 * Parse the form's MB/s input into the stored KiB/s value.
 * Empty / zero / invalid input means unlimited (`null`); the result is rounded
 * to a whole KiB/s and clamped to the accepted range.
 */
export function parseBandwidthLimitMbps(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const mbps = Number(text);
  if (!Number.isFinite(mbps) || mbps <= 0) return null;
  const kbps = Math.round(mbps * 1024);
  return Math.min(MAX_BANDWIDTH_LIMIT_KBPS, Math.max(MIN_BANDWIDTH_LIMIT_KBPS, kbps));
}
