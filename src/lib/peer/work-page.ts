/**
 * Paging of the mailbox work list.
 *
 * Clients refuse a work response above 4 MiB, so an unbounded list stops the
 * whole sync once enough objects wait. Each response carries a bounded page; the
 * rest follows on the next polls, which needs no change in the client.
 *
 * The list is a fair queue: an item that was offered and is still here (it was
 * too large, or the client stopped early) goes to the back, behind everything
 * that was already waiting and ahead of later arrivals. So failing items cannot
 * fill every page, and new ones cannot push them out for good. The queue lives in
 * memory: after a restart paging starts again from the oldest item.
 */

export const WORK_PULLS_MAX = 500;
export const WORK_DELETES_MAX = 1000;
export const WORK_RECALLS_MAX = 1000;
/** Per list; three lists plus 500 checks stay below the 4 MiB clients accept. */
export const WORK_LIST_MAX_BYTES = 1024 * 1024;

type Queue = { poll: number; /** Poll in which each item joined the back of the queue. */ joined: Map<string, number> };

const queues = new Map<string, Queue>();

/** `items` in the order they should be offered (oldest first); `idOf` must be unique. */
export function pageWorkList<T>(options: {
  peerId: string;
  list: 'pulls' | 'deletes' | 'recalls';
  items: T[];
  idOf: (item: T) => string;
  maxItems: number;
  maxBytes?: number;
}): T[] {
  const { items, idOf, maxItems, maxBytes = WORK_LIST_MAX_BYTES } = options;
  const queueKey = `${options.peerId}\u0000${options.list}`;
  const queue = queues.get(queueKey);
  const poll = (queue?.poll ?? 0) + 1;
  const waiting = items.map((item) => {
    const id = idOf(item);
    return { item, id, joined: queue?.joined.get(id) ?? poll };
  });
  // Stable sort: items that joined together keep the caller's order.
  waiting.sort((a, b) => a.joined - b.joined);

  const page: T[] = [];
  const joined = new Map<string, number>();
  let bytes = 0;
  let full = false;
  for (const entry of waiting) {
    if (!full) {
      const size = Buffer.byteLength(JSON.stringify(entry.item)) + 1;
      // One item always goes out, whatever its size.
      if (page.length < maxItems && (page.length === 0 || bytes + size <= maxBytes)) {
        page.push(entry.item);
        bytes += size;
        joined.set(entry.id, poll);
        continue;
      }
      full = true;
    }
    joined.set(entry.id, entry.joined);
  }
  // Everything fitted: every item is offered on every poll, no queue needed.
  if (full) queues.set(queueKey, { poll, joined });
  else queues.delete(queueKey);
  return page;
}

export function resetWorkPagingForTests(): void {
  queues.clear();
}
