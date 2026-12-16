import { afterEach, describe, expect, test } from 'bun:test';
import { GET } from './route';
import { emitBackupEvent } from '@/lib/events/backup-events';

describe('GET /api/events', () => {
  test('forwards restore.* and run.progress as named SSE events', async () => {
    const controller = new AbortController();
    const request = new Request('http://127.0.0.1/api/events', {
      signal: controller.signal,
    });
    const response = await GET(request);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';

    const readChunk = async () => {
      const { value, done } = await reader.read();
      if (value && !done) text += decoder.decode(value);
    };

    try {
      await readChunk();
      expect(text).toContain(': connected');

      emitBackupEvent({
        type: 'restore.started',
        restoreId: 'r-1',
        historyId: 'h-1',
        configId: 'cfg-1',
        status: 'running',
        at: '2026-12-16T10:00:00.000Z',
      });
      emitBackupEvent({
        type: 'run.progress',
        kind: 'restore',
        id: 'r-1',
        configId: 'cfg-1',
        phase: 'restoring',
        logAppend: 'working\n',
        at: '2026-12-16T10:00:01.000Z',
      });
      emitBackupEvent({
        type: 'restore.finished',
        restoreId: 'r-1',
        historyId: 'h-1',
        configId: 'cfg-1',
        status: 'success',
        at: '2026-12-16T10:00:02.000Z',
      });

      for (let i = 0; i < 5 && !text.includes('event: restore.finished'); i += 1) {
        await readChunk();
      }
      expect(text).toContain('event: restore.started');
      expect(text).toContain('event: run.progress');
      expect(text).toContain('"logAppend":"working\\n"');
      expect(text).toContain('event: restore.finished');
    } finally {
      await reader.cancel().catch(() => {});
      controller.abort();
    }
  });
});
