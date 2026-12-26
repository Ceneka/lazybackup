import { beforeEach, describe, expect, test } from 'bun:test';
import { pageWorkList, resetWorkPagingForTests, WORK_LIST_MAX_BYTES } from './work-page';

const item = (n: number) => ({ key: `k${String(n).padStart(6, '0')}` });
const page = (items: Array<{ key: string }>, maxItems: number, maxBytes?: number) =>
  pageWorkList({ peerId: 'p', list: 'pulls', items, idOf: (i) => i.key, maxItems, maxBytes }).map((i) => i.key);

describe('work list paging', () => {
  beforeEach(resetWorkPagingForTests);

  test('a short list is passed through unchanged on every poll', () => {
    const items = [item(1), item(2), item(3)];
    expect(page(items, 10)).toEqual(items.map((i) => i.key));
    expect(page(items, 10)).toEqual(items.map((i) => i.key));
  });

  test('the oldest items come first and finished ones make room', () => {
    let items = Array.from({ length: 25 }, (_, n) => item(n));
    const delivered: string[] = [];
    let polls = 0;
    while (items.length > 0) {
      const got = page(items, 10);
      delivered.push(...got);
      items = items.filter((i) => !got.includes(i.key));
      polls += 1;
    }
    expect(polls).toBe(3);
    expect(delivered).toEqual(Array.from({ length: 25 }, (_, n) => item(n).key));
  });

  test('items that never finish cannot starve the others', () => {
    const stuck = Array.from({ length: 10 }, (_, n) => item(n));
    let good = Array.from({ length: 30 }, (_, n) => item(100 + n));
    for (let poll = 0; poll < 8 && good.length > 0; poll += 1) {
      const got = page([...stuck, ...good], 10);
      good = good.filter((i) => !got.includes(i.key));
    }
    expect(good).toEqual([]);
  });

  test('new arrivals do not starve an item that failed before', () => {
    const stuck = item(0);
    let offered = 0;
    for (let poll = 0; poll < 20; poll += 1) {
      // Ten fresh items in every poll, all delivered.
      const fresh = Array.from({ length: 10 }, (_, n) => item(1000 + poll * 10 + n));
      if (page([stuck, ...fresh], 10).includes(stuck.key)) offered += 1;
    }
    expect(offered).toBeGreaterThan(1);
  });

  test('the byte budget holds, and one oversized item is still offered', () => {
    const long = Array.from({ length: 5000 }, (_, n) => ({ key: `${'x'.repeat(1000)}${n}` }));
    const got = pageWorkList({ peerId: 'p', list: 'pulls', items: long, idOf: (i) => i.key, maxItems: 5000 });
    expect(Buffer.byteLength(JSON.stringify(got))).toBeLessThanOrEqual(WORK_LIST_MAX_BYTES + 2);
    expect(got.length).toBeGreaterThan(900);
    expect(page([{ key: 'y'.repeat(500) }], 10, 100)).toHaveLength(1);
  });
});
