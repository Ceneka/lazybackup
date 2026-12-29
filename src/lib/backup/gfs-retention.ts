import { DEFAULT_TIMEZONE } from '@/lib/cron/format';
import { dateKeyInTimeZone } from './local-date';
import { compareVersionDirNames, parseVersionDirName } from './version-names';

/** Hard cap the API enforces per GFS tier. */
export const MAX_GFS_KEEP = 1000;

/** Suggested daily/weekly/monthly slots for a new smart-retention backup. */
export const DEFAULT_GFS_RETENTION = {
  keepDaily: 7,
  keepWeekly: 4,
  keepMonthly: 12,
} as const;

export type VersionRetentionMode = 'count' | 'gfs';

export type CountVersionRetention = {
  mode: 'count';
  /** Newest timestamped folders to keep. */
  versionsToKeep: number;
};

/** Grandfather-father-son: newest copy per calendar day / ISO week / month. */
export type GfsVersionRetention = GfsRetentionPolicy & { mode: 'gfs' };

export type GfsRetentionPolicy = {
  keepDaily: number;
  keepWeekly: number;
  keepMonthly: number;
};

export type VersionRetentionPolicy = CountVersionRetention | GfsVersionRetention;

/**
 * Legacy callers passed a plain keep-N number. Retention helpers accept both
 * so count-mode call sites keep one code path with smart retention.
 */
export type VersionRetentionInput = number | VersionRetentionPolicy;

/** Config-shaped subset needed to resolve a retention policy. */
export type VersionRetentionConfig = {
  enableVersioning?: boolean | null;
  versionsToKeep?: number | null;
  versionRetentionMode?: string | null;
  gfsKeepDaily?: number | null;
  gfsKeepWeekly?: number | null;
  gfsKeepMonthly?: number | null;
};

export type VersionCandidate = {
  name: string;
  /**
   * Real instant the version folder was written (`history.start_time`), when
   * known. Orders the version and supplies its GFS calendar in `timeZone`.
   */
  knownTime?: Date | number | string | null;
  /** Only used when `name` is not a version folder (history/mtime fallback). */
  time?: Date | number | string | null;
};

export type VersionCalendar = {
  /** YYYY-MM-DD */
  day: string;
  /** ISO-8601 week, e.g. 2026-W32 */
  week: string;
  /** YYYY-MM */
  month: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function clampKeep(value: number | null | undefined): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(MAX_GFS_KEEP, Math.max(0, Math.trunc(numeric)));
}

export function normalizeVersionRetention(
  input: VersionRetentionInput
): VersionRetentionPolicy {
  if (typeof input === 'number') {
    return { mode: 'count', versionsToKeep: clampKeep(input) };
  }
  if (input.mode === 'gfs') {
    return {
      mode: 'gfs',
      keepDaily: clampKeep(input.keepDaily),
      keepWeekly: clampKeep(input.keepWeekly),
      keepMonthly: clampKeep(input.keepMonthly),
    };
  }
  return { mode: 'count', versionsToKeep: clampKeep(input.versionsToKeep) };
}

/**
 * Stored config → policy. Count mode with no stored count means "don't prune"
 * (the historical `config.versionsToKeep` truthiness check), never a silent 5.
 */
export function versionRetentionPolicyFromConfig(
  config: VersionRetentionConfig
): VersionRetentionPolicy {
  if (config.versionRetentionMode === 'gfs') {
    return {
      mode: 'gfs',
      keepDaily: clampKeep(config.gfsKeepDaily ?? DEFAULT_GFS_RETENTION.keepDaily),
      keepWeekly: clampKeep(config.gfsKeepWeekly ?? DEFAULT_GFS_RETENTION.keepWeekly),
      keepMonthly: clampKeep(config.gfsKeepMonthly ?? DEFAULT_GFS_RETENTION.keepMonthly),
    };
  }
  return {
    mode: 'count',
    versionsToKeep: clampKeep(config.versionsToKeep),
  };
}

/**
 * Whether a finished run should prune old versions at all. GFS always keeps
 * the newest copy (even with all tiers zero), count mode keeps the historical
 * "a positive versionsToKeep must be stored" behavior.
 */
export function shouldPruneVersions(config: VersionRetentionConfig): boolean {
  if (!config.enableVersioning) return false;
  const policy = versionRetentionPolicyFromConfig(config);
  return policy.mode === 'gfs' || policy.versionsToKeep > 0;
}

/** "7 daily, 4 weekly, 12 monthly" (zero tiers omitted). */
export function describeGfsRetention(policy: GfsRetentionPolicy): string {
  const parts: string[] = [];
  if (policy.keepDaily > 0) parts.push(`${policy.keepDaily} daily`);
  if (policy.keepWeekly > 0) parts.push(`${policy.keepWeekly} weekly`);
  if (policy.keepMonthly > 0) parts.push(`${policy.keepMonthly} monthly`);
  return parts.length > 0 ? parts.join(', ') : 'newest only';
}

/** Human summary used by the backup detail page. */
export function describeVersionRetention(policy: VersionRetentionPolicy): string {
  return policy.mode === 'gfs'
    ? `smart: ${describeGfsRetention(policy)}`
    : `keep ${policy.versionsToKeep}`;
}

/** Rough upper bound: tiers overlap, so the real number is usually smaller. */
export function estimateGfsKeep(policy: GfsRetentionPolicy): number {
  return clampKeep(policy.keepDaily) + clampKeep(policy.keepWeekly) + clampKeep(policy.keepMonthly);
}

function pad(value: number, length: number): string {
  return String(value).padStart(length, '0');
}

/** ISO-8601 week key (Monday start, week 1 contains Jan 4). */
function isoWeekKey(date: Date): string {
  const thursday = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
  const dayOfWeek = thursday.getUTCDay() || 7; // Mon = 1 … Sun = 7
  thursday.setUTCDate(thursday.getUTCDate() + 4 - dayOfWeek);
  const isoYear = thursday.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const week = Math.ceil(((thursday.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${isoYear}-W${pad(week, 2)}`;
}

function calendarFromParts(
  year: number,
  month: number,
  day: number
): VersionCalendar | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return {
    day: `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`,
    week: isoWeekKey(utc),
    month: `${pad(year, 4)}-${pad(month, 2)}`,
  };
}

function toValidDate(value: VersionCandidate['time']): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Offset of `timeZone` from UTC at `instantMs` (positive east of Greenwich). */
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
 * Instant of a wall-clock version folder name (`YYYY-MM-DD_HH-mm-ss`) read in
 * `timeZone`. Used for folders without a history row so they share one
 * numeric scale with folders whose real `start_time` is known.
 */
function versionNameInstantMs(base: string, timeZone: string): number | null {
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
    const offset = timeZoneOffsetMs(utcGuess, timeZone);
    const instant = utcGuess - offset;
    const secondOffset = timeZoneOffsetMs(instant, timeZone);
    const resolved = secondOffset === offset ? instant : utcGuess - secondOffset;
    return Number.isFinite(resolved) ? resolved : null;
  } catch {
    // Invalid IANA zone: match formatVersionTimestamp's process-local fallback.
    const local = new Date(
      Number(base.slice(0, 4)),
      Number(base.slice(5, 7)) - 1,
      Number(base.slice(8, 10)),
      Number(base.slice(11, 13)),
      Number(base.slice(14, 16)),
      Number(base.slice(17, 19))
    );
    const ms = local.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
}

/**
 * Calendar bucket for a version.
 *
 * When the folder's real instant is known (`knownTime`), its day/week/month
 * are that instant converted to the current app timezone. Without a row the
 * folder name is a wall-clock stamp from where it was written: a run at 00:10
 * on Jan 2 belongs to Jan 2 even though it is still Jan 1 in UTC. The app
 * timezone is also needed for the fallback path (a candidate with a real
 * `time` but no parseable folder name).
 */
export function versionCalendar(
  version: VersionCandidate,
  timeZone: string = DEFAULT_TIMEZONE
): VersionCalendar | null {
  const parsed = parseVersionDirName(version.name);
  if (parsed) {
    const known = toValidDate(version.knownTime);
    if (known) {
      return calendarFromDayKey(dateKeyInTimeZone(known, timeZone));
    }
    const base = parsed.base; // YYYY-MM-DD_HH-mm-ss
    const calendar = calendarFromParts(
      Number(base.slice(0, 4)),
      Number(base.slice(5, 7)),
      Number(base.slice(8, 10))
    );
    if (calendar) return calendar;
  }

  const time = toValidDate(version.time);
  if (!time) return null;
  return calendarFromDayKey(dateKeyInTimeZone(time, timeZone));
}

function calendarFromDayKey(dayKey: string): VersionCalendar | null {
  const [year, month, day] = dayKey.split('-').map(Number);
  return calendarFromParts(year ?? NaN, month ?? NaN, day ?? NaN);
}

function timeMs(version: VersionCandidate): number {
  return toValidDate(version.time)?.getTime() ?? 0;
}

/**
 * Numeric order key of a version candidate: the known `start_time` when the
 * row exists, otherwise the folder name interpreted in the current app
 * timezone. Unknown names fall back to their candidate `time`.
 */
function versionOrderMs(version: VersionCandidate, timeZone: string): number {
  const parsed = parseVersionDirName(version.name);
  if (parsed) {
    const known = toValidDate(version.knownTime);
    if (known) return known.getTime();
    return versionNameInstantMs(parsed.base, timeZone) ?? 0;
  }
  return timeMs(version);
}

/** Newest first by real instant (known or name in `timeZone`), then by name. */
export function sortVersionCandidatesNewestFirst(
  versions: ReadonlyArray<VersionCandidate>,
  timeZone: string = DEFAULT_TIMEZONE
): VersionCandidate[] {
  return [...versions].sort((a, b) => compareNewestFirst(a, b, timeZone));
}

function compareNewestFirst(
  a: VersionCandidate,
  b: VersionCandidate,
  timeZone: string
): number {
  const parsedA = parseVersionDirName(a.name);
  const parsedB = parseVersionDirName(b.name);
  if (parsedA && parsedB) {
    const byInstant = versionOrderMs(b, timeZone) - versionOrderMs(a, timeZone);
    if (byInstant !== 0) return byInstant;
    const byName = compareVersionDirNames(b.name, a.name);
    return byName !== 0 ? byName : timeMs(b) - timeMs(a);
  }
  // Real version folders beat unknown names: never let a stray name outrank
  // (and thereby protect) the newest timestamped copy.
  if (parsedA) return -1;
  if (parsedB) return 1;
  const byTime = timeMs(b) - timeMs(a);
  return byTime !== 0 ? byTime : b.name.localeCompare(a.name);
}

/**
 * Restic-like GFS selection: the newest version always survives, then keep the
 * newest version of each of the last `keepDaily` distinct days that have
 * versions, the last `keepWeekly` ISO weeks (Mon start) and the last
 * `keepMonthly` months. Returns the kept names, newest first.
 *
 * "Last N" means the N most recent buckets that actually contain a version —
 * months without a run do not consume a slot.
 */
export function selectVersionsToKeep(
  versions: ReadonlyArray<VersionCandidate>,
  policy: GfsRetentionPolicy,
  timeZone: string = DEFAULT_TIMEZONE
): string[] {
  const { unique, reasons } = computeGfsKeep(versions, policy, timeZone);
  return unique.filter((version) => reasons.has(version.name)).map((version) => version.name);
}

/**
 * Same selection as `selectVersionsToKeep`, plus the rule that kept each
 * version (`newest`, `daily 2026-12-10`, `weekly 2026-W49`, `monthly 2026-12`).
 * Insertion order is newest first, like the name list.
 */
export function selectVersionsToKeepWithReasons(
  versions: ReadonlyArray<VersionCandidate>,
  policy: GfsRetentionPolicy,
  timeZone: string = DEFAULT_TIMEZONE
): Map<string, string[]> {
  const { unique, reasons } = computeGfsKeep(versions, policy, timeZone);
  const kept = new Map<string, string[]>();
  for (const version of unique) {
    const versionReasons = reasons.get(version.name);
    if (versionReasons) kept.set(version.name, [...versionReasons]);
  }
  return kept;
}

function computeGfsKeep(
  versions: ReadonlyArray<VersionCandidate>,
  policy: GfsRetentionPolicy,
  timeZone: string
): { unique: VersionCandidate[]; reasons: Map<string, string[]> } {
  const sorted = sortVersionCandidatesNewestFirst(versions, timeZone);
  const reasons = new Map<string, string[]>();
  if (sorted.length === 0) return { unique: [], reasons };

  const seen = new Set<string>();
  const unique = sorted.filter((version) => {
    if (seen.has(version.name)) return false;
    seen.add(version.name);
    return true;
  });

  const calendars = new Map<string, VersionCalendar>();
  for (const version of unique) {
    const calendar = versionCalendar(version, timeZone);
    if (calendar) calendars.set(version.name, calendar);
  }

  const reasonsFor = (name: string): string[] => {
    const existing = reasons.get(name);
    if (existing) return existing;
    const created: string[] = [];
    reasons.set(name, created);
    return created;
  };

  reasonsFor(unique[0]!.name).push('newest');
  const tiers: Array<{
    label: string;
    limit: number;
    bucket: (calendar: VersionCalendar) => string;
  }> = [
    { label: 'daily', limit: policy.keepDaily, bucket: (calendar) => calendar.day },
    { label: 'weekly', limit: policy.keepWeekly, bucket: (calendar) => calendar.week },
    { label: 'monthly', limit: policy.keepMonthly, bucket: (calendar) => calendar.month },
  ];

  for (const tier of tiers) {
    const limit = clampKeep(tier.limit);
    if (limit === 0) continue;
    const buckets = new Set<string>();
    for (const version of unique) {
      const calendar = calendars.get(version.name);
      if (!calendar) continue;
      const key = tier.bucket(calendar);
      if (buckets.has(key)) continue;
      buckets.add(key);
      reasonsFor(version.name).push(`${tier.label} ${key}`);
      if (buckets.size >= limit) break;
    }
  }

  return { unique, reasons };
}
