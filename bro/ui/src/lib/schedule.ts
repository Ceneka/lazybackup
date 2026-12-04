// Schedule of an own-backup folder: "every day at HH:MM" or "every N hours".
// The form edits a draft (strings, so half-typed values are allowed); only a
// valid draft becomes the Schedule sent to the agent.

import type { Schedule } from './own';
import { plural } from './format';

export const DEFAULT_DAILY_TIME = '03:00';
export const DEFAULT_EVERY_HOURS = 6;
export const MIN_EVERY_HOURS = 1;
export const MAX_EVERY_HOURS = 168;

export type ScheduleKind = Schedule['kind'];

export type ScheduleDraft = {
  kind: ScheduleKind;
  time: string;
  hours: string;
};

export function defaultDraft(schedule?: Schedule): ScheduleDraft {
  if (schedule?.kind === 'every') {
    return { kind: 'every', time: DEFAULT_DAILY_TIME, hours: String(schedule.hours) };
  }
  if (schedule?.kind === 'daily') {
    return { kind: 'daily', time: schedule.time, hours: String(DEFAULT_EVERY_HOURS) };
  }
  return { kind: 'daily', time: DEFAULT_DAILY_TIME, hours: String(DEFAULT_EVERY_HOURS) };
}

/** Strict 24-hour HH:MM. Returns the normalised text, or null. */
export function parseTime(value: string): string | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${match[2]}`;
}

/** A Schedule from the draft, or the message to show under the field. */
export function draftToSchedule(draft: ScheduleDraft): { schedule: Schedule } | { error: string } {
  if (draft.kind === 'daily') {
    const time = parseTime(draft.time);
    if (!time) return { error: 'Use a time like 03:00 (24-hour clock).' };
    return { schedule: { kind: 'daily', time } };
  }
  const text = draft.hours.trim();
  const hours = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(hours) || hours < MIN_EVERY_HOURS || hours > MAX_EVERY_HOURS) {
    return { error: `Enter a whole number of hours from ${MIN_EVERY_HOURS} to ${MAX_EVERY_HOURS}.` };
  }
  return { schedule: { kind: 'every', hours } };
}

/** How a schedule reads on a card. */
export function scheduleText(schedule: Schedule | null | undefined): string {
  if (!schedule) return 'No schedule';
  if (schedule.kind === 'daily') return `Every day at ${schedule.time}`;
  const hours = Number(schedule.hours) || 0;
  if (hours === 1) return 'Every hour';
  return `Every ${hours} hours`;
}

/** Keep-versions field: 1–30, whole numbers only. */
export const KEEP_MIN = 1;
export const KEEP_MAX = 30;
export const DEFAULT_KEEP = 3;

export function parseKeep(value: string): { keep: number } | { error: string } {
  const text = value.trim();
  const keep = Number(text);
  if (!/^\d+$/.test(text) || keep < KEEP_MIN || keep > KEEP_MAX) {
    return { error: `Keep between ${KEEP_MIN} and ${KEEP_MAX} versions.` };
  }
  return { keep };
}

export function keepText(keep: number): string {
  return `Keep ${keep} ${plural(keep, 'version', 'versions')}`;
}
