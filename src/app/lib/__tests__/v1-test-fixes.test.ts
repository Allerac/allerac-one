/** @jest-environment node */

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: { query: jest.fn() },
}));
jest.mock('@/app/api/v1/_lib/auth', () => ({
  requireSessionAdmin: jest.fn(),
}));
jest.mock('@/app/lib/v1-desktop', () => ({
  loadV1DesktopData: jest.fn(),
}));
jest.mock('@/app/lib/v1-agent-page', () => ({
  getAgentPause: jest.fn(),
}));
jest.mock('@/app/services/llm/chat-model-resolver', () => ({
  resolveChatModel: jest.fn(),
}));

import pool from '@/app/clients/db';
import { requireSessionAdmin } from '@/app/api/v1/_lib/auth';
import { loadV1DesktopData } from '@/app/lib/v1-desktop';
import { getAgentPause } from '@/app/lib/v1-agent-page';
import { resolveChatModel } from '@/app/services/llm/chat-model-resolver';
import { POST as postPublishCheck } from '@/app/api/v1/manage/agents/[domain]/publish-check/route';
import { isServiceUnavailableError } from '@/app/lib/v1-unavailable';

const mockQuery = pool.query as unknown as jest.Mock;

describe('Publish connection test: RAG store check', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.ALLERAC_V1_UI_ENABLED = 'true';
    mockQuery.mockReset();
    (requireSessionAdmin as jest.Mock).mockResolvedValue({ id: 'admin-1', isAdmin: true });
    (loadV1DesktopData as jest.Mock).mockResolvedValue({ agents: [], main: null });
    (getAgentPause as jest.Mock).mockResolvedValue({ paused: false });
    (resolveChatModel as jest.Mock).mockResolvedValue({ modelId: 'llama3.2', provider: 'ollama' });
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  const run = async () => {
    const res = await postPublishCheck(new Request('http://localhost/x', { method: 'POST' }), {
      params: Promise.resolve({ domain: 'openworld' }),
    });
    return (await res.json()).data as { checks: Array<{ name: string; ok: boolean; detail: string }> };
  };

  test('queries the documents table scoped to the agent, excluding notes, not rag_documents', async () => {
    mockQuery.mockResolvedValue({ rows: [{ n: 1, indexed: 1 }] });
    const data = await run();
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).not.toMatch(/rag_documents/);
    expect(sql).toMatch(/FROM documents d/);
    expect(sql).toMatch(/document_chunks/);
    expect(sql).toMatch(/d\.domain_slug = \$1/);
    expect(sql).toMatch(/source_type, ''\) <> 'note'/);
    expect(params).toEqual(['openworld']);
    const rag = data.checks.find((c) => c.name === 'RAG store reachable');
    expect(rag).toEqual({ name: 'RAG store reachable', ok: true, detail: '1 document(s) indexed' });
  });

  test('reports sources that are not indexed yet', async () => {
    mockQuery.mockResolvedValue({ rows: [{ n: 2, indexed: 0 }] });
    const data = await run();
    expect(data.checks.find((c) => c.name === 'RAG store reachable')?.detail)
      .toBe('0 document(s) indexed (2 source(s) in Knowledge)');
  });

  test('marks the RAG store unreachable when the query fails', async () => {
    mockQuery.mockRejectedValue(new Error('connection refused'));
    const data = await run();
    expect(data.checks.find((c) => c.name === 'RAG store reachable')).toMatchObject({ ok: false });
  });
});

describe('isServiceUnavailableError', () => {
  test('detects fetch failures and connection errors, including causes', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11555'), { code: 'ECONNREFUSED' });
    expect(isServiceUnavailableError(new TypeError('fetch failed', { cause: refused }))).toBe(true);
    expect(isServiceUnavailableError(refused)).toBe(true);
    expect(isServiceUnavailableError(Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }))).toBe(true);
    expect(isServiceUnavailableError(new Error('Ollama embedding request timed out after 30000ms'))).toBe(true);
    const agg = Object.assign(new Error('failed'), { errors: [refused] });
    expect(isServiceUnavailableError(agg)).toBe(true);
  });

  test('leaves other errors alone', () => {
    expect(isServiceUnavailableError(new Error('relation "documents" does not exist'))).toBe(false);
    expect(isServiceUnavailableError(new Error('canceling statement due to statement timeout'))).toBe(false);
    expect(isServiceUnavailableError(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))).toBe(false);
    expect(isServiceUnavailableError(new Error('Embedding dimension mismatch: expected 768, received 1536'))).toBe(false);
    expect(isServiceUnavailableError(null)).toBe(false);
    expect(isServiceUnavailableError('boom')).toBe(false);
  });
});
