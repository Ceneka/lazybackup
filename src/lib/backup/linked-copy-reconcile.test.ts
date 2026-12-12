import { describe, expect, test } from 'bun:test';
import { reconcileLinkedCopies, type LinkedCopyReconcileDeps } from './linked-copy-reconcile';
import type {
  LinkedCopyReconcileEntry,
  LinkedCopyReconcilePlanItem,
} from './linked-copy-reconcile-plan';

const NOW = new Date('2026-12-12T12:00:00Z');

function entry(id: string, parentHistoryId: string): LinkedCopyReconcileEntry {
  return {
    copy: { id, name: `Copy ${id}` },
    parent: {
      id: `parent-${id}`,
      name: `Parent ${id}`,
      destinationKind: 'local',
      copyOfConfigId: null,
    },
    parentRunning: false,
    copyRunning: false,
    parentRun: {
      id: parentHistoryId,
      startTime: new Date('2026-12-12T02:00:00Z'),
      endTime: new Date('2026-12-12T02:05:00Z'),
    },
    copyLatestStart: null,
  };
}

const copyA = entry('a', 'hist-a');
const copyB = entry('b', 'hist-b');

function covered(entryItem: LinkedCopyReconcileEntry): LinkedCopyReconcileEntry {
  return { ...entryItem, copyLatestStart: new Date('2026-12-12T02:10:00Z') };
}

function deps(overrides: Partial<LinkedCopyReconcileDeps>): LinkedCopyReconcileDeps {
  return {
    delay: async () => {},
    now: () => NOW,
    loadEntries: async () => [],
    runCopy: async () => {},
    ...overrides,
  };
}

describe('reconcileLinkedCopies', () => {
  test('replays missed copies sequentially, after the settle delay', async () => {
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const started = new Set<string>();

    const result = await reconcileLinkedCopies({
      delayMs: 1234,
      deps: deps({
        delay: async (ms) => {
          events.push(`delay:${ms}`);
        },
        loadEntries: async () =>
          [copyA, copyB].map((item) =>
            started.has(item.copy.id) ? covered(item) : item
          ),
        runCopy: async (item: LinkedCopyReconcilePlanItem) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          events.push(`run:${item.copyId}:${item.parentHistoryId}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          started.add(item.copyId);
          active -= 1;
        },
      }),
    });

    expect(events).toEqual([
      'delay:1234',
      'run:a:hist-a',
      'run:b:hist-b',
    ]);
    expect(maxActive).toBe(1);
    expect(result.ran).toEqual(['a', 'b']);
    expect(result.failures).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  test('is idempotent: a copy covered while reconciling is skipped, not run twice', async () => {
    const ran: string[] = [];
    let loads = 0;

    const result = await reconcileLinkedCopies({
      deps: deps({
        loadEntries: async () => {
          loads += 1;
          // The first load is the initial plan (both eligible). Before the first
          // run, the normal post-parent trigger already covered copy a.
          if (loads === 1) return [copyA, copyB];
          return [covered(copyA), copyB];
        },
        runCopy: async (item) => {
          ran.push(item.copyId);
        },
      }),
    });

    expect(ran).toEqual(['b']);
    expect(result.ran).toEqual(['b']);
    expect(result.skipped).toEqual([
      { id: 'a', name: 'Copy a', reason: 'already covered by a later run' },
    ]);
  });

  test('one failing copy does not stop the next', async () => {
    const ran: string[] = [];
    const result = await reconcileLinkedCopies({
      deps: deps({
        loadEntries: async () => [copyA, copyB],
        runCopy: async (item) => {
          if (item.copyId === 'a') throw new Error('parent artifact is gone');
          ran.push(item.copyId);
        },
      }),
    });

    expect(ran).toEqual(['b']);
    expect(result.ran).toEqual(['b']);
    expect(result.failures).toEqual([
      { id: 'a', name: 'Copy a', error: 'parent artifact is gone' },
    ]);
  });

  test('a loader failure never throws', async () => {
    const result = await reconcileLinkedCopies({
      deps: deps({
        loadEntries: async () => {
          throw new Error('db is locked');
        },
      }),
    });
    expect(result).toEqual({ ran: [], failures: [], skipped: [] });
  });

  test('nothing to replay means no runs and no delay side effects', async () => {
    const result = await reconcileLinkedCopies({
      deps: deps({ loadEntries: async () => [covered(copyA)] }),
    });
    expect(result).toEqual({ ran: [], failures: [], skipped: [] });
  });
});
