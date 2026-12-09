import { describe, expect, test } from 'bun:test';
import { defaultDraft, draftToSchedule, keepText, parseKeep, parseTime, scheduleText } from './schedule';

describe('schedule text', () => {
  test('daily and every-N-hours read the way the card shows them', () => {
    expect(scheduleText({ kind: 'daily', time: '03:00' })).toBe('Every day at 03:00');
    expect(scheduleText({ kind: 'every', hours: 6 })).toBe('Every 6 hours');
    expect(scheduleText({ kind: 'every', hours: 1 })).toBe('Every hour');
    expect(scheduleText(null)).toBe('No schedule');
  });

  test('keep wording agrees with the count', () => {
    expect(keepText(1)).toBe('Keep 1 version');
    expect(keepText(3)).toBe('Keep 3 versions');
  });
});

describe('time of day', () => {
  test('accepts 24-hour HH:MM and pads the hour', () => {
    expect(parseTime('3:05')).toBe('03:05');
    expect(parseTime('23:59')).toBe('23:59');
    expect(parseTime(' 00:00 ')).toBe('00:00');
  });

  test('rejects anything else', () => {
    for (const bad of ['24:00', '12:60', '3pm', '', '123:00', '12-30']) {
      expect(parseTime(bad)).toBeNull();
    }
  });
});

describe('draft to schedule', () => {
  test('a valid daily draft becomes a daily schedule with a normalised time', () => {
    expect(draftToSchedule({ kind: 'daily', time: '7:30', hours: '6' })).toEqual({
      schedule: { kind: 'daily', time: '07:30' },
    });
  });

  test('the default daily time is 03:00', () => {
    expect(defaultDraft()).toEqual({ kind: 'daily', time: '03:00', hours: '6' });
  });

  test('an invalid time explains the format', () => {
    expect(draftToSchedule({ kind: 'daily', time: '25:00', hours: '6' })).toEqual({
      error: 'Use a time like 03:00 (24-hour clock).',
    });
  });

  test('every-N-hours must be a whole number from 1 to 168', () => {
    expect(draftToSchedule({ kind: 'every', time: '03:00', hours: '12' })).toEqual({ schedule: { kind: 'every', hours: 12 } });
    for (const bad of ['0', '169', '2.5', '', 'six', '-1']) {
      expect('error' in draftToSchedule({ kind: 'every', time: '03:00', hours: bad })).toBe(true);
    }
  });

  test('editing an existing schedule starts from its own values', () => {
    expect(defaultDraft({ kind: 'every', hours: 4 })).toEqual({ kind: 'every', time: '03:00', hours: '4' });
    expect(defaultDraft({ kind: 'daily', time: '21:15' })).toEqual({ kind: 'daily', time: '21:15', hours: '6' });
  });
});

describe('keep versions', () => {
  test('1 to 30, whole numbers only', () => {
    expect(parseKeep('1')).toEqual({ keep: 1 });
    expect(parseKeep('30')).toEqual({ keep: 30 });
    for (const bad of ['0', '31', '2.5', '', 'many']) {
      expect('error' in parseKeep(bad)).toBe(true);
    }
  });
});
