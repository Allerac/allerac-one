/** @jest-environment node */
/**
 * V1 regression fixture (S0): Monitor logs stream.
 * Locks the current behavior of GET /api/logs: admin-only SSE that replays the
 * in-memory buffer on connect and then streams every new entry.
 */
import { UnauthorizedError } from '@/app/lib/auth-session';

jest.mock('@/app/lib/auth-session', () => {
  const actual = jest.requireActual('@/app/lib/auth-session');
  return { ...actual, requireCurrentAdmin: jest.fn() };
});

import { requireCurrentAdmin } from '@/app/lib/auth-session';
import { GET } from '@/app/api/logs/route';
import { logBuffer } from '@/lib/logger';
import type { LogEntry } from '@/lib/logger-shared';

const mockRequireCurrentAdmin = jest.mocked(requireCurrentAdmin);

function entry(id: number, context: string, message: string, level: LogEntry['level'] = 'log'): LogEntry {
  return { id, ts: '10:00:00.000', level, context, message };
}

type Reader = ReadableStreamDefaultReader<Uint8Array>;

/** Reads SSE frames until the accumulated text ends with a blank line. */
async function readEvents(reader: Reader, pending: { value: Promise<ReadableStreamReadResult<Uint8Array>> | null }, untilCount: number): Promise<string[]> {
  const decoder = new TextDecoder();
  let buffer = '';
  const events: string[] = [];
  while (events.length < untilCount) {
    pending.value ??= reader.read();
    const result = await pending.value;
    pending.value = null;
    if (result.done) break;
    buffer += decoder.decode(result.value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() ?? '';
    events.push(...parts.filter(Boolean));
  }
  return events;
}

describe('GET /api/logs (Monitor SSE stream)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireCurrentAdmin.mockResolvedValue({ id: 'admin' } as never);
  });

  it('requires an admin session', async () => {
    mockRequireCurrentAdmin.mockRejectedValueOnce(new UnauthorizedError('Unauthorized'));
    const response = await GET(new Request('http://localhost/api/logs'));
    expect(response.status).toBe(401);
    expect(await response.text()).toBe('Unauthorized');
  });

  it('streams the buffered history, then new entries, as SSE data events', async () => {
    const before = logBuffer.getAll().length;
    logBuffer.push(entry(900001, 'ChatRoute', 'history line'));

    const controller = new AbortController();
    const response = await GET(new Request('http://localhost/api/logs', { signal: controller.signal }));

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(response.headers.get('X-Accel-Buffering')).toBe('no');

    const reader = response.body!.getReader();
    const pending = { value: null };
    const historyEvents = await readEvents(reader, pending, before + 1);
    expect(historyEvents).toHaveLength(before + 1);
    expect(historyEvents[historyEvents.length - 1]).toBe(`data: ${JSON.stringify(entry(900001, 'ChatRoute', 'history line'))}`);

    logBuffer.push(entry(900002, 'LLM', 'live line', 'warn'));
    const live = await readEvents(reader, pending, 1);
    expect(live).toEqual([`data: ${JSON.stringify(entry(900002, 'LLM', 'live line', 'warn'))}`]);

    const listenersBefore = logBuffer.listenerCount('entry');
    controller.abort();
    expect(logBuffer.listenerCount('entry')).toBe(listenersBefore - 1);
  });
});
