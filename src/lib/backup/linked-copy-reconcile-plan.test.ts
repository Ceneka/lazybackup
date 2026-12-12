import { describe, expect, test } from 'bun:test';
import {
  LINKED_COPY_RECONCILE_MAX_AGE_MS,
  linkedCopyReconcileSkipReason,
  planLinkedCopyReconciliation,
  type LinkedCopyReconcileEntry,
} from './linked-copy-reconcile-plan';

const NOW = new Date('2026-12-12T12:00:00Z');

function entry(
  overrides: Partial<LinkedCopyReconcileEntry> = {},
  parentRunOverrides: Partial<NonNullable<LinkedCopyReconcileEntry['parentRun']>> = {}
): LinkedCopyReconcileEntry {
  return {
    copy: { id: 'copy-1', name: 'Offsite copy' },
    parent: {
      id: 'parent-1',
      name: 'Daily web',
      destinationKind: 'local',
      copyOfConfigId: null,
    },
    parentRunning: false,
    copyRunning: false,
    parentRun: {
      id: 'hist-parent-1',
      startTime: new Date('2026-12-12T02:00:00Z'),
      endTime: new Date('2026-12-12T02:05:00Z'),
      ...parentRunOverrides,
    },
    copyLatestStart: null,
    ...overrides,
  };
}

describe('linkedCopyReconcileSkipReason', () => {
  test('an enabled copy of a recent successful parent is eligible', () => {
    expect(linkedCopyReconcileSkipReason(entry(), NOW)).toBeNull();
  });

  test('never chains or copies from a Bro peer parent', () => {
    expect(
      linkedCopyReconcileSkipReason(
        entry({ parent: { ...entry().parent, copyOfConfigId: 'grand' } }),
        NOW
      )
    ).toContain('chain');
    expect(
      linkedCopyReconcileSkipReason(
        entry({ parent: { ...entry().parent, destinationKind: 'peer' } }),
        NOW
      )
    ).toContain('Bro Space');
  });

  test('skips a running parent or copy', () => {
    expect(linkedCopyReconcileSkipReason(entry({ parentRunning: true }), NOW)).toBe(
      'parent is running'
    );
    expect(linkedCopyReconcileSkipReason(entry({ copyRunning: true }), NOW)).toBe(
      'copy is already running'
    );
  });

  test('skips when the parent has no successful run with a live artifact', () => {
    expect(linkedCopyReconcileSkipReason(entry({ parentRun: null }), NOW)).toContain(
      'no successful run'
    );
  });

  test('only replays parents that succeeded within the last 7 days', () => {
    const justInside = new Date(NOW.getTime() - LINKED_COPY_RECONCILE_MAX_AGE_MS);
    const tooOld = new Date(NOW.getTime() - LINKED_COPY_RECONCILE_MAX_AGE_MS - 1000);
    expect(
      linkedCopyReconcileSkipReason(entry({}, { endTime: justInside }), NOW)
    ).toBeNull();
    expect(
      linkedCopyReconcileSkipReason(entry({}, { endTime: tooOld }), NOW)
    ).toContain('older');
  });

  test('skips a copy that already ran after the parent success', () => {
    const afterParent = new Date('2026-12-12T02:10:00Z');
    expect(
      linkedCopyReconcileSkipReason(entry({ copyLatestStart: afterParent }), NOW)
    ).toContain('already ran');
    // A copy that started before the parent finished (and failed) is replayed.
    const beforeParent = new Date('2026-12-12T01:00:00Z');
    expect(
      linkedCopyReconcileSkipReason(entry({ copyLatestStart: beforeParent }), NOW)
    ).toBeNull();
  });
});

describe('planLinkedCopyReconciliation', () => {
  test('returns the parent run to replay for each eligible copy', () => {
    expect(planLinkedCopyReconciliation([entry()], NOW)).toEqual([
      {
        copyId: 'copy-1',
        copyName: 'Offsite copy',
        parentId: 'parent-1',
        parentName: 'Daily web',
        parentHistoryId: 'hist-parent-1',
      },
    ]);
  });

  test('orders a backlog by parent success, oldest first', () => {
    const plan = planLinkedCopyReconciliation(
      [
        entry(
          { copy: { id: 'copy-new', name: 'New copy' } },
          { id: 'hist-new', endTime: new Date('2026-12-12T10:00:00Z') }
        ),
        entry(
          { copy: { id: 'copy-old', name: 'Old copy' } },
          { id: 'hist-old', endTime: new Date('2026-12-12T04:00:00Z') }
        ),
      ],
      NOW
    );
    expect(plan.map((item) => item.copyId)).toEqual(['copy-old', 'copy-new']);
  });

  test('ineligible entries never enter the plan', () => {
    expect(
      planLinkedCopyReconciliation(
        [
          entry({ copyRunning: true }),
          entry({ parentRunning: true }),
          entry({ copyLatestStart: new Date('2026-12-12T03:00:00Z') }),
          entry({ parent: { ...entry().parent, destinationKind: 'peer' } }),
        ],
        NOW
      )
    ).toEqual([]);
  });
});
