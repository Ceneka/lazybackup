import { describe, expect, test } from 'bun:test';
import {
  checkPassphrase,
  looksLikeKey,
  nextStep,
  normaliseKeyText,
  previousStep,
  proofFor,
  startStep,
  stepsFor,
} from './key-wizard';

// A key the same length as a real one (58 characters after the prefix).
const KEY = `AGE-SECRET-KEY-1QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7LFAKEXYZ2344${'Q'.repeat(15)}`;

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

  test('a key that already exists starts at the choice, a new one at the intro', () => {
    expect(startStep(true)).toBe('route');
    expect(startStep(false)).toBe('intro');
  });
});

describe('the proof that the key is saved', () => {
  test('the key file route is checked by re-opening the file', () => {
    expect(proofFor('file')).toBe('file');
  });

  test('a "both" user is checked with the file they also saved', () => {
    expect(proofFor('both')).toBe('file');
  });

  test('the password-manager route is checked by pasting the whole key back', () => {
    expect(proofFor('copy')).toBe('secret');
  });

  test('the confirm step comes after the copy step, so the key is off screen when it is checked', () => {
    expect(nextStep('copy', 'copy')).toBe('confirm');
    expect(nextStep('both', 'copy')).toBe('confirm');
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

describe('pasted keys', () => {
  test('whitespace from a paste is removed, the key itself is untouched', () => {
    expect(normaliseKeyText(`  ${KEY.slice(0, 20)}\n${KEY.slice(20)}\n`)).toBe(KEY);
  });

  test('a whole key looks like a key; a fragment or a word does not', () => {
    expect(looksLikeKey(KEY)).toBe(true);
    expect(looksLikeKey(`\n${KEY}  `)).toBe(true);
    expect(looksLikeKey(KEY.slice(-4))).toBe(false);
    expect(looksLikeKey('')).toBe(false);
    expect(looksLikeKey('password123')).toBe(false);
  });
});
