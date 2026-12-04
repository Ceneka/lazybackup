import { OwnError } from './errors';

export type Schedule = { kind: 'daily'; time: string } | { kind: 'every'; hours: number };

const DEFAULT_TIME = '03:00';
export const DEFAULT_SCHEDULE: Schedule = { kind: 'daily', time: DEFAULT_TIME };
export const DEFAULT_KEEP_VERSIONS = 3;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseSchedule(input: unknown): Schedule {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new OwnError('invalid', 'Choose a schedule.');
  }
  const row = input as Record<string, unknown>;
  if (row.kind === 'daily') {
    if (typeof row.time !== 'string' || !TIME_PATTERN.test(row.time)) {
      throw new OwnError('invalid', 'Pick a time like 03:00.');
    }
    return { kind: 'daily', time: row.time };
  }
  if (row.kind === 'every') {
    const hours = row.hours;
    if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 168) {
      throw new OwnError('invalid', 'Pick a number of hours from 1 to 168.');
    }
    return { kind: 'every', hours };
  }
  throw new OwnError('invalid', 'Schedule must be daily or every N hours.');
}

export function scheduleToRow(schedule: Schedule): { kind: string; value: string } {
  return schedule.kind === 'daily'
    ? { kind: 'daily', value: schedule.time }
    : { kind: 'every', value: String(schedule.hours) };
}

export function scheduleFromRow(kind: string, value: string): Schedule {
  if (kind === 'every') return { kind: 'every', hours: Number(value) || 1 };
  return { kind: 'daily', time: TIME_PATTERN.test(value) ? value : DEFAULT_TIME };
}

/**
 * Next run after `from`. Daily times are wall-clock local time: the next
 * strictly later occurrence of HH:MM. "Every N hours" counts from `from`.
 */
export function nextDueAt(schedule: Schedule, from: Date): Date {
  if (schedule.kind === 'every') return new Date(from.getTime() + schedule.hours * 3_600_000);
  const [hour, minute] = schedule.time.split(':').map(Number) as [number, number];
  const next = new Date(from.getTime());
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= from.getTime()) {
    next.setDate(next.getDate() + 1);
    next.setHours(hour, minute, 0, 0);
  }
  return next;
}

export function parseKeep(input: unknown): number {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input > 100) {
    throw new OwnError('invalid', 'Keep between 1 and 100 versions.');
  }
  return input;
}
