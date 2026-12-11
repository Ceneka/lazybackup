import { describe, expect, test } from 'bun:test';
import { PROVISIONAL_KEY_MAX_AGE_MS, planProvisionalSweep } from './provisional-keys';

const NOW = new Date('2026-12-11T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const OLD = new Date(NOW.getTime() - PROVISIONAL_KEY_MAX_AGE_MS - HOUR_MS);
const YOUNG = new Date(NOW.getTime() - HOUR_MS);

describe('planProvisionalSweep', () => {
  test('deletes old provisional keys nothing references', () => {
    const plan = planProvisionalSweep(
      [{ id: 'k1', provisional: true, createdAt: OLD }],
      [],
      NOW
    );

    expect(plan).toEqual({ claimIds: [], deleteIds: ['k1'] });
  });

  test('claims old provisional keys a server or Git repo references', () => {
    const plan = planProvisionalSweep(
      [
        { id: 'server-key', provisional: true, createdAt: OLD },
        { id: 'repo-key', provisional: true, createdAt: OLD },
        { id: 'unused', provisional: true, createdAt: OLD },
      ],
      new Set(['server-key', 'repo-key']),
      NOW
    );

    expect(plan).toEqual({
      claimIds: ['server-key', 'repo-key'],
      deleteIds: ['unused'],
    });
  });

  test('leaves young provisional keys untouched', () => {
    const plan = planProvisionalSweep(
      [{ id: 'fresh', provisional: true, createdAt: YOUNG }],
      [],
      NOW
    );

    expect(plan).toEqual({ claimIds: [], deleteIds: [] });
  });

  test('leaves non-provisional keys untouched even when old and unused', () => {
    const plan = planProvisionalSweep(
      [{ id: 'manual', provisional: false, createdAt: OLD }],
      [],
      NOW
    );

    expect(plan).toEqual({ claimIds: [], deleteIds: [] });
  });

  test('accepts epoch milliseconds for createdAt (legacy/test rows)', () => {
    const plan = planProvisionalSweep(
      [{ id: 'k1', provisional: true, createdAt: OLD.getTime() }],
      [],
      NOW.getTime()
    );

    expect(plan.deleteIds).toEqual(['k1']);
  });
});
