/**
 * V1 regression fixture (S0): Monitor logs viewer (/logs).
 * Locks the current behavior of the Logs tab: SSE subscription to /api/logs,
 * filters ALL, CHAT, SKILLS, MEMORY, RAG, LLM, WORK, HEALTH, SCHED, ERRORS,
 * FOLLOW/PAUSED auto-scroll toggle and CLEAR.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { LogEntry } from '@/lib/logger-shared';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('next/dynamic', () => () => () => null);

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  close() { this.closed = true; }
  open() { act(() => { this.onopen?.(); }); }
  fail() { act(() => { this.onerror?.(); }); }
  send(entry: LogEntry) { act(() => { this.onmessage?.({ data: JSON.stringify(entry) }); }); }
  sendRaw(data: string) { act(() => { this.onmessage?.({ data }); }); }
}

import LogsClient from '@/app/logs/LogsClient';

let nextId = 1;
function entry(context: string, message: string, level: LogEntry['level'] = 'log'): LogEntry {
  return { id: nextId++, ts: '10:00:00.000', level, context, message };
}

const FILTER_LABELS = ['ALL', 'CHAT', 'SKILLS', 'MEMORY', 'RAG', 'LLM', 'WORK', 'HEALTH', 'SCHED', 'ERRORS'];

function renderMonitor() {
  const view = render(<LogsClient userId="admin" MODELS={[]} defaultModel="qwen2.5:3b" />);
  const source = FakeEventSource.instances[FakeEventSource.instances.length - 1];
  return { ...view, source };
}

function shownMessages(messages: string[]): string[] {
  return messages.filter((m) => screen.queryByText(m) !== null);
}

beforeAll(() => {
  (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  Element.prototype.scrollIntoView = jest.fn();
});

beforeEach(() => {
  FakeEventSource.instances = [];
  nextId = 1;
});

describe('Monitor logs viewer', () => {
  it('subscribes to /api/logs and shows the LIVE / RECONNECTING indicator', () => {
    const { source } = renderMonitor();
    expect(source.url).toBe('/api/logs');
    expect(screen.getByText('● RECONNECTING')).toBeInTheDocument();
    source.open();
    expect(screen.getByText('■ LIVE')).toBeInTheDocument();
    source.fail();
    expect(screen.getByText('● RECONNECTING')).toBeInTheDocument();
  });

  it('appends streamed entries, shows the line count and ignores malformed events', () => {
    const { source } = renderMonitor();
    expect(screen.getByText('— waiting for output —')).toBeInTheDocument();
    source.send(entry('ChatRoute', 'hello chat'));
    source.sendRaw('not json');
    source.send(entry('LLM', 'model call'));
    expect(screen.getByText('hello chat')).toBeInTheDocument();
    expect(screen.getByText('model call')).toBeInTheDocument();
    expect(screen.getByText('2 lines')).toBeInTheDocument();
  });

  it('offers exactly the current filter buttons in order', () => {
    renderMonitor();
    const labels = screen.getAllByRole('button').map((b) => b.textContent).filter((t) => FILTER_LABELS.includes(t ?? ''));
    expect(labels).toEqual(FILTER_LABELS);
  });

  it('filters by context and by error/warn level', () => {
    const { source } = renderMonitor();
    const samples: Array<[string, string]> = [
      ['ChatRoute', 'msg chat'],
      ['Skills', 'msg skills'],
      ['SystemSkills', 'msg systemskills'],
      ['Memory', 'msg memory'],
      ['RAG', 'msg rag'],
      ['LLM', 'msg llm'],
      ['Workspace', 'msg workspace'],
      ['Health', 'msg health'],
      ['Scheduler', 'msg scheduler'],
      ['System', 'msg system error'],
      ['DB', 'msg db warn'],
    ];
    for (const [context, message] of samples) {
      const level = message.endsWith('error') ? 'error' : message.endsWith('warn') ? 'warn' : 'log';
      source.send(entry(context, message, level));
    }
    const all = samples.map(([, m]) => m);

    const expected: Record<string, string[]> = {
      ALL: all,
      CHAT: ['msg chat'],
      SKILLS: ['msg skills', 'msg systemskills'],
      MEMORY: ['msg memory'],
      RAG: ['msg rag'],
      LLM: ['msg llm'],
      WORK: ['msg workspace'],
      HEALTH: ['msg health'],
      SCHED: ['msg scheduler'],
      ERRORS: ['msg system error', 'msg db warn'],
    };

    for (const label of FILTER_LABELS) {
      fireEvent.click(screen.getByRole('button', { name: label }));
      expect({ label, shown: shownMessages(all) }).toEqual({ label, shown: expected[label] });
      expect(screen.getByText(`${expected[label].length} lines`)).toBeInTheDocument();
    }
  });

  it('toggles FOLLOW / PAUSED and pauses when the user scrolls up', () => {
    const { container } = renderMonitor();
    const follow = screen.getByRole('button', { name: '⬇ FOLLOW' });
    fireEvent.click(follow);
    expect(screen.getByRole('button', { name: '⏸ PAUSED' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '⏸ PAUSED' }));
    expect(screen.getByRole('button', { name: '⬇ FOLLOW' })).toBeInTheDocument();

    const scroller = container.querySelector('div[style*="overflow-y: auto"]') as HTMLDivElement;
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 200, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', { value: 100, configurable: true, writable: true });
    fireEvent.scroll(scroller);
    expect(screen.getByRole('button', { name: '⏸ PAUSED' })).toBeInTheDocument();

    scroller.scrollTop = 790;
    fireEvent.scroll(scroller);
    expect(screen.getByRole('button', { name: '⬇ FOLLOW' })).toBeInTheDocument();
  });

  it('CLEAR hides entries received so far and keeps later ones, without touching the server buffer', () => {
    const { source } = renderMonitor();
    source.send(entry('ChatRoute', 'old one'));
    source.send(entry('Memory', 'old two'));
    fireEvent.click(screen.getByRole('button', { name: 'CLEAR' }));
    expect(screen.queryByText('old one')).toBeNull();
    expect(screen.queryByText('old two')).toBeNull();
    expect(screen.getByText('— waiting for output —')).toBeInTheDocument();

    source.send(entry('RAG', 'new one'));
    expect(screen.getByText('new one')).toBeInTheDocument();
    expect(screen.getByText('1 lines')).toBeInTheDocument();
  });

  it('closes the stream on unmount', () => {
    const { source, unmount } = renderMonitor();
    unmount();
    expect(source.closed).toBe(true);
  });
});
