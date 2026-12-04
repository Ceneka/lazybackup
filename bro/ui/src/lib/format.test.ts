import { describe, expect, test } from 'bun:test';
import { formatBytes, plural, timeAgo, timeUntil } from './format';

describe('formatBytes', () => {
  test('uses binary units with one decimal below 10', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(10 * 1024 ** 3)).toBe('10 GB');
    expect(formatBytes('nope')).toBe('0 B');
  });
});

describe('timeAgo', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  test('reads as a human phrase', () => {
    expect(timeAgo(null)).toBe('not yet');
    expect(timeAgo('garbage')).toBe('not yet');
    expect(timeAgo(new Date(now - 10_000).toISOString(), now)).toBe('just now');
    expect(timeAgo(new Date(now - 60_000).toISOString(), now)).toBe('1 minute ago');
    expect(timeAgo(new Date(now - 3 * 3600_000).toISOString(), now)).toBe('3 hours ago');
    expect(timeAgo(new Date(now - 26 * 3600_000).toISOString(), now)).toBe('yesterday');
  });
});

describe('timeUntil', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  test('counts down in minutes and hours', () => {
    expect(timeUntil(null, now)).toBe('');
    expect(timeUntil(new Date(now - 1000).toISOString(), now)).toBe('soon');
    expect(timeUntil(new Date(now + 10_000).toISOString(), now)).toBe('in under a minute');
    expect(timeUntil(new Date(now + 5 * 60_000).toISOString(), now)).toBe('in 5 min');
    expect(timeUntil(new Date(now + 3 * 3600_000).toISOString(), now)).toBe('in about 3 h');
  });
});

test('plural picks the form for the count', () => {
  expect(plural(1, 'backup', 'backups')).toBe('backup');
  expect(plural(2, 'backup', 'backups')).toBe('backups');
});
