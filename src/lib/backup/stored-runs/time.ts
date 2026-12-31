import { DEFAULT_TIMEZONE } from '@/lib/cron/format';
import { parseVersionDirName } from '../version-names';

function timeZoneOffsetMs(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instantMs));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  const hour = get('hour') % 24;
  const asUTC = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    hour,
    get('minute'),
    get('second')
  );
  return asUTC - Math.floor(instantMs / 1000) * 1000;
}

/**
 * Instant of a wall-clock version folder name read in the app timezone (the
 * same meaning retention gives folder names without a history row).
 */
export function versionNameDate(name: string, timeZone: string): Date | null {
  const parsed = parseVersionDirName(name);
  if (!parsed) return null;
  const base = parsed.base;
  const utcGuess = Date.UTC(
    Number(base.slice(0, 4)),
    Number(base.slice(5, 7)) - 1,
    Number(base.slice(8, 10)),
    Number(base.slice(11, 13)),
    Number(base.slice(14, 16)),
    Number(base.slice(17, 19))
  );
  if (!Number.isFinite(utcGuess)) return null;
  try {
    const zone = timeZone || DEFAULT_TIMEZONE;
    const offset = timeZoneOffsetMs(utcGuess, zone);
    const instant = utcGuess - offset;
    const secondOffset = timeZoneOffsetMs(instant, zone);
    const resolved = secondOffset === offset ? instant : utcGuess - secondOffset;
    return new Date(resolved);
  } catch {
    const local = new Date(
      Number(base.slice(0, 4)),
      Number(base.slice(5, 7)) - 1,
      Number(base.slice(8, 10)),
      Number(base.slice(11, 13)),
      Number(base.slice(14, 16)),
      Number(base.slice(17, 19))
    );
    return Number.isNaN(local.getTime()) ? null : local;
  }
}
