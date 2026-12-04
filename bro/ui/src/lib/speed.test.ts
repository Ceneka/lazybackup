import { describe, expect, test } from 'bun:test';
import {
  customSpeedText,
  customSpeedToKbps,
  speedLabel,
  speedSavedMessage,
  speedSelectValue,
} from './speed';

describe('transfer speed', () => {
  test('presets map to a select value; anything else is custom', () => {
    expect(speedSelectValue(0)).toBe('0');
    expect(speedSelectValue(5120)).toBe('5120');
    expect(speedSelectValue(2000)).toBe('custom');
  });

  test('a custom limit shows its MB/s text; presets show none', () => {
    expect(customSpeedText(2048)).toBe('2');
    expect(customSpeedText(1536)).toBe('1.5');
    expect(customSpeedText(1024)).toBe('');
    expect(customSpeedText(0)).toBe('');
  });

  test('custom input is validated between 0.1 and 976 MB/s', () => {
    expect(customSpeedToKbps('0')).toBeNull();
    expect(customSpeedToKbps('0.1')).toBe(102);
    expect(customSpeedToKbps('2')).toBe(2048);
    expect(customSpeedToKbps('977')).toBeNull();
    expect(customSpeedToKbps('abc')).toBeNull();
  });

  test('labels and saved messages', () => {
    expect(speedLabel(0)).toBe('Unlimited');
    expect(speedLabel(1024)).toBe('1 MB/s');
    expect(speedSavedMessage(0)).toBe('Saved. No limit.');
    expect(speedSavedMessage(1024)).toBe('Saved. Limited to 1 MB/s.');
  });
});
