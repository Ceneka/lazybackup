import { describe, expect, test } from 'bun:test';
import {
  linkedCopyTriggerSkipReason,
  triggerLinkedCopies,
  type LinkedCopyTriggerDeps,
} from './linked-copy-runner';

const parent = {
  id: 'parent-1',
  name: 'Daily web',
  destinationKind: 'local' as string | null,
  copyOfConfigId: null as string | null,
};

describe('linkedCopyTriggerSkipReason', () => {
  test('only a successful, non-copy, non-peer parent triggers copies', () => {
    expect(linkedCopyTriggerSkipReason(parent, 'success')).toBeNull();
    expect(linkedCopyTriggerSkipReason(parent, 'failed')).toBeTruthy();
    expect(linkedCopyTriggerSkipReason(parent, 'running')).toBeTruthy();
    expect(
      linkedCopyTriggerSkipReason({ ...parent, copyOfConfigId: 'grand' }, 'success')
    ).toBeTruthy();
    expect(
      linkedCopyTriggerSkipReason(
        { ...parent, destinationKind: 'peer' },
        'success'
      )
    ).toBeTruthy();
  });
});

describe('triggerLinkedCopies', () => {
  function deps(
    copies: Array<{ id: string; name: string }>,
    runOne: LinkedCopyTriggerDeps['runOne']
  ): LinkedCopyTriggerDeps & { listed: string[] } {
    const listed: string[] = [];
    return {
      listed,
      listEnabledCopies: async (parentId) => {
        listed.push(parentId);
        return copies;
      },
      runOne,
    };
  }

  test('does nothing for a failed parent run', async () => {
    const d = deps([{ id: 'c1', name: 'Copy 1' }], async () => {
      throw new Error('should not run');
    });
    const result = await triggerLinkedCopies({
      parentConfig: parent,
      parentHistoryId: 'hist-1',
      parentStatus: 'failed',
      deps: d,
    });
    expect(result.ran).toEqual([]);
    expect(result.skippedReason).toBeTruthy();
    expect(d.listed).toEqual([]);
  });

  test('runs enabled copies one at a time, in order', async () => {
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const result = await triggerLinkedCopies({
      parentConfig: parent,
      parentHistoryId: 'hist-1',
      parentStatus: 'success',
      deps: deps(
        [
          { id: 'c1', name: 'Copy 1' },
          { id: 'c2', name: 'Copy 2' },
        ],
        async (copyId, parentHistoryId) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          events.push(`${copyId}:start:${parentHistoryId}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          events.push(`${copyId}:end`);
          active -= 1;
        }
      ),
    });

    expect(result.ran).toEqual(['c1', 'c2']);
    expect(result.failures).toEqual([]);
    expect(maxActive).toBe(1);
    expect(events).toEqual([
      'c1:start:hist-1',
      'c1:end',
      'c2:start:hist-1',
      'c2:end',
    ]);
  });

  test('a failing copy never stops the next one and never throws', async () => {
    const result = await triggerLinkedCopies({
      parentConfig: parent,
      parentHistoryId: 'hist-1',
      parentStatus: 'success',
      deps: deps(
        [
          { id: 'bad', name: 'Broken copy' },
          { id: 'good', name: 'Good copy' },
        ],
        async (copyId) => {
          if (copyId === 'bad') throw new Error('rsync exit 23');
        }
      ),
    });

    expect(result.ran).toEqual(['good']);
    expect(result.failures).toEqual([
      { id: 'bad', name: 'Broken copy', error: 'rsync exit 23' },
    ]);
  });

  test('a listing failure is swallowed (the parent run already succeeded)', async () => {
    const result = await triggerLinkedCopies({
      parentConfig: parent,
      parentHistoryId: 'hist-1',
      parentStatus: 'success',
      deps: {
        listEnabledCopies: async () => {
          throw new Error('db is locked');
        },
        runOne: async () => {
          throw new Error('should not run');
        },
      },
    });
    expect(result.ran).toEqual([]);
    expect(result.failures).toEqual([]);
  });
});
