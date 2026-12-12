import { describe, expect, test } from 'bun:test';
import {
  assertBandwidthLimitKbps,
  bandwidthLimitBytesPerSecond,
  formatBandwidthLimit,
  formatBandwidthLimitInput,
  isValidBandwidthLimitKbps,
  MAX_BANDWIDTH_LIMIT_KBPS,
  parseBandwidthLimitMbps,
} from './bandwidth';

describe('bandwidth limits', () => {
  test('validates the accepted KiB/s range', () => {
    expect(isValidBandwidthLimitKbps(1)).toBe(true);
    expect(isValidBandwidthLimitKbps(2560)).toBe(true);
    expect(isValidBandwidthLimitKbps(MAX_BANDWIDTH_LIMIT_KBPS)).toBe(true);
    expect(isValidBandwidthLimitKbps(0)).toBe(false);
    expect(isValidBandwidthLimitKbps(1.5)).toBe(false);
    expect(isValidBandwidthLimitKbps(MAX_BANDWIDTH_LIMIT_KBPS + 1)).toBe(false);
    expect(isValidBandwidthLimitKbps(null)).toBe(false);
    expect(isValidBandwidthLimitKbps(undefined)).toBe(false);
  });

  test('rejects invalid limits in argv builders', () => {
    expect(assertBandwidthLimitKbps(2048)).toBe(2048);
    expect(() => assertBandwidthLimitKbps(0)).toThrow(/Invalid bandwidth limit/);
  });

  test('converts KiB/s to bytes/s', () => {
    expect(bandwidthLimitBytesPerSecond(1)).toBe(1024);
    expect(bandwidthLimitBytesPerSecond(2560)).toBe(2560 * 1024);
  });

  test('formats logs and detail labels', () => {
    expect(formatBandwidthLimit(null)).toBe('Unlimited');
    expect(formatBandwidthLimit(1024)).toBe('1 MB/s');
    expect(formatBandwidthLimit(2560)).toBe('2.5 MB/s');
    expect(formatBandwidthLimit(100 * 1024)).toBe('100 MB/s');
    expect(formatBandwidthLimit(1536)).toBe('1.5 MB/s');
  });

  test('round-trips the MB/s form value', () => {
    expect(parseBandwidthLimitMbps('')).toBeNull();
    expect(parseBandwidthLimitMbps('0')).toBeNull();
    expect(parseBandwidthLimitMbps('-2')).toBeNull();
    expect(parseBandwidthLimitMbps('abc')).toBeNull();
    expect(parseBandwidthLimitMbps('2.5')).toBe(2560);
    expect(parseBandwidthLimitMbps('0.0001')).toBe(1);
    expect(parseBandwidthLimitMbps('99999999')).toBe(MAX_BANDWIDTH_LIMIT_KBPS);
    expect(formatBandwidthLimitInput(2560)).toBe('2.5');
    expect(formatBandwidthLimitInput(null)).toBe('');
  });
});
