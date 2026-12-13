import { describe, expect, test } from 'bun:test';
import {
  HISTORY_MAX_LIMIT,
  parseHistoryListLimit,
  parseHistoryListOffset,
} from './history-params';

describe('parseHistoryListLimit', () => {
  test('clamps the historical default to the maximum', () => {
    expect(parseHistoryListLimit(null)).toBe(HISTORY_MAX_LIMIT);
    expect(parseHistoryListLimit('')).toBe(HISTORY_MAX_LIMIT);
  });

  test('keeps in-range values', () => {
    expect(parseHistoryListLimit('1')).toBe(1);
    expect(parseHistoryListLimit('100')).toBe(100);
    expect(parseHistoryListLimit('500')).toBe(500);
  });

  test('clamps above and below the range', () => {
    expect(parseHistoryListLimit('501')).toBe(500);
    expect(parseHistoryListLimit('999999')).toBe(500);
    expect(parseHistoryListLimit('0')).toBe(1);
    expect(parseHistoryListLimit('-25')).toBe(1);
  });

  test('non-numeric falls back to the default, then clamps', () => {
    expect(parseHistoryListLimit('abc')).toBe(500);
    expect(parseHistoryListLimit('12abc')).toBe(12);
  });
});

describe('parseHistoryListOffset', () => {
  test('defaults to 0 and rejects negatives', () => {
    expect(parseHistoryListOffset(null)).toBe(0);
    expect(parseHistoryListOffset('')).toBe(0);
    expect(parseHistoryListOffset('-1')).toBe(0);
    expect(parseHistoryListOffset('nope')).toBe(0);
  });

  test('keeps positive offsets', () => {
    expect(parseHistoryListOffset('0')).toBe(0);
    expect(parseHistoryListOffset('250')).toBe(250);
  });
});
