import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { NextRequest } from 'next/server';

type Row = { id: string; status: string } | null;
let historyFixture: Row = null;

mock.module('@/lib/db', () => ({
  db: {
    query: {
      backupHistory: {
        findFirst: async () => historyFixture,
      },
    },
  },
}));

const { acquireRunControl, resetRunControlForTests } = await import(
  '@/lib/backup/run-control'
);
const { POST } = await import('@/app/api/history/[id]/cancel/route');

afterAll(async () => {
  // Module mocks are process-wide in Bun; restore full copies for later files.
  mock.restore();
  const freshDb = await import(`../../../../../lib/db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
});

beforeEach(() => {
  historyFixture = null;
  resetRunControlForTests();
});

function request(id: string) {
  return new NextRequest(`http://127.0.0.1/api/history/${id}/cancel`, {
    method: 'POST',
  });
}

async function cancel(id: string) {
  return POST(request(id), { params: Promise.resolve({ id }) });
}

describe('POST /api/history/[id]/cancel', () => {
  test('404 when the history entry does not exist', async () => {
    const response = await cancel('missing');
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/not found/i);
  });

  test('409 when the run already finished', async () => {
    historyFixture = { id: 'h1', status: 'success' };
    const response = await cancel('h1');
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/already finished/i);
  });

  test('404 when the row says running but no run is registered here', async () => {
    historyFixture = { id: 'h1', status: 'running' };
    const response = await cancel('h1');
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/not active in this process/i);
  });

  test('200 aborts the registered run', async () => {
    historyFixture = { id: 'h1', status: 'running' };
    const handle = acquireRunControl('h1');

    const response = await cancel('h1');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      success: boolean;
      historyId: string;
      message: string;
    };
    expect(body).toMatchObject({
      success: true,
      historyId: 'h1',
      message: 'Cancellation requested',
    });
    expect(handle.signal.aborted).toBe(true);
    expect((handle.signal.reason as Error).message).toBe('Cancelled by user');
  });
});
