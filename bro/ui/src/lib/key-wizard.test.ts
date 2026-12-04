import { describe, expect, test } from 'bun:test';
import {
  checkPassphrase,
  lastFour,
  maskKey,
  matchesLastFour,
  nextStep,
  previousStep,
  startStep,
  stepsFor,
} from './key-wizard';

const KEY = 'AGE-SECRET-KEY-1QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7LFAKEXYZ2344';

describe('wizard routes', () => {
  test('file-only skips the copy step, copy-only skips the file step, both does everything', () => {
    expect(stepsFor('file')).toEqual(['intro', 'route', 'file', 'confirm', 'done']);
    expect(stepsFor('copy')).toEqual(['intro', 'route', 'copy', 'confirm', 'done']);
    expect(stepsFor('both')).toEqual(['intro', 'route', 'file', 'copy', 'confirm', 'done']);
  });

  test('next and previous walk one step at a time and stop at the ends', () => {
    expect(nextStep('both', 'file')).toBe('copy');
    expect(nextStep('file', 'file')).toBe('confirm');
    expect(nextStep('file', 'done')).toBe('done');
    expect(previousStep('both', 'copy')).toBe('file');
    expect(previousStep('file', 'intro')).toBe('intro');
  });

  test('a key that exists but is unconfirmed resumes at the check, not the intro', () => {
    expect(startStep('resume')).toBe('confirm');
    expect(startStep('file')).toBe('intro');
    expect(previousStep('resume', 'confirm')).toBe('confirm');
  });
});

describe('passphrase rules', () => {
  test('at least 12 characters, and the two entries must match', () => {
    expect(checkPassphrase('short', 'short')).toEqual({ ok: false, hint: 'Use at least 12 characters (7 more).' });
    expect(checkPassphrase('correct horse', 'correct horsf')).toEqual({
      ok: false,
      hint: 'The two passphrases don’t match yet.',
    });
  });

  test('a 12-character phrase passes, and longer or spaced phrases are rated strong', () => {
    expect(checkPassphrase('abcdefghijkl', 'abcdefghijkl')).toMatchObject({ ok: true, strength: 'good' });
    expect(checkPassphrase('correct horse battery', 'correct horse battery')).toMatchObject({ ok: true, strength: 'strong' });
    expect(checkPassphrase('a'.repeat(20), 'a'.repeat(20))).toMatchObject({ ok: true, strength: 'strong' });
  });

  test('counts characters, not bytes', () => {
    expect(checkPassphrase('ñññññññññññ', 'ñññññññññññ')).toEqual({ ok: false, hint: 'Use at least 12 characters (1 more).' });
  });
});

describe('the last-four check', () => {
  test('the last four characters of the key are what gets typed back', () => {
    expect(lastFour(KEY)).toBe('2344');
    expect(lastFour(`  ${KEY}\n`)).toBe('2344');
  });

  test('typed answers ignore case and spaces', () => {
    expect(matchesLastFour(KEY, '2344')).toBe(true);
    expect(matchesLastFour(KEY, ' 23 44 ')).toBe(true);
    expect(matchesLastFour(KEY, '2345')).toBe(false);
    expect(matchesLastFour(KEY, '')).toBe(false);
  });

  test('the masked key shows only the last four characters and keeps the length', () => {
    const masked = maskKey(KEY);
    expect(masked.endsWith('2344')).toBe(true);
    expect(Array.from(masked).length).toBe(KEY.length);
    expect(masked).not.toContain('AGE');
  });
});
