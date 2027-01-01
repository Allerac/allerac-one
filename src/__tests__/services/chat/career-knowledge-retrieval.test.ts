/** @jest-environment node */
type Doc = {
  id: string;
  domain: string;
  source: string;
  admin?: boolean;
  bridge?: boolean;
  published: boolean;
  disabled?: boolean;
  deleted?: boolean;
};

let docs: Doc[] = [];
const mockQuery = jest.fn();
const mockRevision = jest.fn();
const mockUnified = jest.fn();
const mockEmbedding = jest.fn();

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: { query: (...args: unknown[]) => mockQuery(...args) },
}));
jest.mock('@/app/lib/v1-knowledge', () => ({
  searchableRevision: (...args: unknown[]) => mockRevision(...args),
}));
jest.mock('@/app/services/rag/embedding.service', () => ({
  EmbeddingService: jest.fn().mockImplementation(() => ({
    generateEmbedding: (...args: unknown[]) => mockEmbedding(...args),
  })),
}));
jest.mock('@/app/services/knowledge/knowledge-search.service', () => ({
  formatKnowledgeContext: jest.fn(),
  getKnowledgeSearchService: () => ({ search: (...args: unknown[]) => mockUnified(...args) }),
}));

const mockGetConversation = jest.fn();
jest.mock('@/app/services/database/chat.service', () => ({
  ChatService: jest.fn().mockImplementation(() => ({
    getConversationForUser: (...args: unknown[]) => mockGetConversation(...args),
    loadMessages: jest.fn(async () => []),
    saveMessage: jest.fn(async () => ({ success: true })),
  })),
}));
jest.mock('@/app/services/chat/primary-conversation', () => ({
  acquireConversationLock: jest.fn(), loadPrimaryPromptHistory: jest.fn(), scheduleCompaction: jest.fn(),
}));
jest.mock('@/app/services/chat/segment-summarizer', () => ({ makeSegmentSummarizer: jest.fn() }));
jest.mock('@/federation/unit-profile.repository', () => ({
  loadChatSoulIdentity: jest.fn(async () => undefined),
  loadUnitProfile: jest.fn(async () => ({ name: 'unit', displayName: 'Unit' })),
}));
jest.mock('@/app/services/agent/unit-agents.repository', () => ({ listUnitAgents: jest.fn(async () => []) }));
jest.mock('@/app/services/skills/skills.service', () => ({ skillsService: { completeSkillUsage: jest.fn() } }));
jest.mock('@/federation/peer-presence', () => ({ hasActivePeers: jest.fn(async () => false), listActivePeerLabels: jest.fn() }));
jest.mock('@/app/lib/shell-policy', () => ({ ...jest.requireActual('@/app/lib/shell-policy'), isShellAllowedFor: jest.fn(() => false) }));
jest.mock('@/app/services/chat/chat-skill-resolver', () => ({ resolveActiveChatSkill: jest.fn(async () => null) }));
const mockPipeline = jest.fn();
jest.mock('@/app/services/chat/chat-pipeline', () => ({ runChatPipeline: (input: unknown) => mockPipeline(input) }));
jest.mock('@/app/services/chat/chat-runtime-context', () => ({ loadChatRuntimeContext: jest.fn(async () => ({ timezone: 'UTC' })) }));
jest.mock('@/app/services/chat/chat-image-processor', () => ({ processChatImages: jest.fn(async () => null) }));
const mockRelease = jest.fn();
jest.mock('@/app/lib/v1-releases', () => ({
  ...jest.requireActual('@/app/lib/v1-releases'),
  resolveReleaseRuntime: (...args: unknown[]) => mockRelease(...args),
  recordMessageRelease: jest.fn(async () => undefined),
}));

import { executeChatMessage } from '@/app/services/chat/chat-execution.service';

const BRIDGE_EMAIL = 'control-plane-test@service.allerac.invalid';

const release = {
  instructions: 'Career instructions',
  tools: {},
  rules: { ragOnly: true, language: '', forbiddenTopics: '', dontKnowMessage: '' },
  model: {},
  releaseId: 'release-1',
};

async function run(domain: string, extra: Record<string, unknown> = {}) {
  mockGetConversation.mockResolvedValue({ id: 'conv-1', domain_slug: domain, is_primary: false });
  return executeChatMessage({
    user: { id: 'bot-user', is_admin: false, name: 'Bot', email: 'bot@example.com', created_at: new Date() },
    conversationId: 'conv-1',
    domain,
    message: 'Where has Gianclaudio worked?',
    modelId: 'configured-model',
    provider: 'ollama',
    locale: 'en',
    ...extra,
  });
}

function systemPrompt(): string {
  return mockPipeline.mock.calls[mockPipeline.mock.calls.length - 1][0].messages[0].content;
}

function row(d: Doc) {
  return {
    chunk_id: 'chunk-' + d.id,
    document_id: d.id,
    content: 'CONTENT:' + d.id,
    distance: 0.1,
    metadata: {},
    document_filename: d.id + '.md',
  };
}

describe('career Knowledge retrieval on the Control API path', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    docs = [
      { id: 'career-cv', domain: 'career', source: 'upload', admin: true, published: true },
      { id: 'career-bridge', domain: 'career', source: 'upload', bridge: true, published: true },
      { id: 'career-note', domain: 'career', source: 'note', admin: true, published: true },
      { id: 'career-ticket', domain: 'career', source: 'ticket', admin: true, published: true },
      { id: 'other-domain', domain: 'openworld', source: 'upload', admin: true, published: true },
      { id: 'private-user', domain: 'career', source: 'upload', published: true },
      { id: 'career-draft', domain: 'career', source: 'upload', admin: true, published: false },
      { id: 'career-disabled', domain: 'career', source: 'upload', admin: true, published: true, disabled: true },
      { id: 'career-deleted', domain: 'career', source: 'upload', admin: true, published: true, deleted: true },
    ];
    mockRelease.mockResolvedValue(release);
    mockRevision.mockResolvedValue('published-revision');
    mockEmbedding.mockResolvedValue({ embedding: [0.1, 0.2] });
    mockPipeline.mockResolvedValue('answer');

    // Simulate the database, applying only the filters present in the SQL.
    mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM knowledge_revision_items')) {
        let found = docs.filter((d) => d.published);
        if (sql.includes('NOT ri.disabled')) found = found.filter((d) => !d.disabled);
        if (sql.includes('knowledge_source_tombstones')) found = found.filter((d) => !d.deleted);
        if (sql.includes('d.domain_slug = $2')) found = found.filter((d) => d.domain === params[1]);
        if (sql.includes("d.source_type IN ('upload', 'crawler')")) {
          found = found.filter((d) => d.source === 'upload' || d.source === 'crawler');
        }
        return { rows: found.map(row) };
      }
      if (sql.includes('FROM documents d') && sql.includes('JOIN users u')) {
        let found = docs.filter((d) => (params[0] as string[]).includes(d.id));
        if (sql.includes("d.domain_slug = 'career'")) found = found.filter((d) => d.domain === 'career');
        if (sql.includes("d.source_type IN ('upload', 'crawler')")) {
          found = found.filter((d) => d.source === 'upload' || d.source === 'crawler');
        }
        if (sql.includes('knowledge_source_tombstones')) found = found.filter((d) => !d.deleted);
        if (sql.includes('u.is_admin = true')) {
          const bridge = sql.includes("u.email = '" + BRIDGE_EMAIL + "'");
          found = found.filter((d) => d.admin || (bridge && d.bridge));
        }
        return { rows: found.map((d) => ({ id: d.id, source_type: d.source })) };
      }
      if (sql.includes('FROM document_chunks')) return { rows: docs.map(row) };
      return { rows: [], rowCount: 0 };
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('adds only published career documents from an admin or the Control Plane', async () => {
    await run('career');
    const prompt = systemPrompt();

    expect(prompt).toContain('<retrieved_knowledge>');
    expect(prompt).toContain('CONTENT:career-cv');
    expect(prompt).toContain('CONTENT:career-bridge');
    for (const excluded of ['career-note', 'career-ticket', 'other-domain', 'private-user', 'career-draft', 'career-disabled', 'career-deleted']) {
      expect(prompt).not.toContain('CONTENT:' + excluded);
    }
    expect(prompt).not.toContain('use your general knowledge');
    expect(mockUnified).not.toHaveBeenCalled();
    expect(mockRevision).toHaveBeenCalledWith('career');
    const search = mockQuery.mock.calls.find(([sql]) => String(sql).includes('FROM knowledge_revision_items'))!;
    expect(search[1]).toEqual(['[0.1,0.2]', 'career', 0.8, 5, 'published-revision']);
    expect(mockPipeline.mock.calls[0][0].activeTools).toEqual([]);
  });

  it('drops non-document or unrelated results even if the vector query returns them', async () => {
    const original = mockQuery.getMockImplementation()!;
    mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM knowledge_revision_items')) {
        return { rows: [...docs.map(row), row({ id: 'memory', domain: 'career', source: 'memory', published: true })] };
      }
      return original(sql, params);
    });

    await run('career');
    const prompt = systemPrompt();
    expect(prompt).toContain('CONTENT:career-cv');
    for (const excluded of ['career-note', 'career-ticket', 'other-domain', 'private-user', 'career-deleted', 'memory']) {
      expect(prompt).not.toContain('CONTENT:' + excluded);
    }
  });

  it('returns no Knowledge when there is no published revision', async () => {
    mockRevision.mockResolvedValue(null);
    await run('career');
    expect(systemPrompt()).not.toContain('<retrieved_knowledge>');
    expect(mockQuery.mock.calls.some(([sql]) => /document_chunks|search_document_chunks/.test(String(sql)))).toBe(false);
  });

  it('does not search before the agent has a published release', async () => {
    mockRelease.mockResolvedValue(null);
    await run('career');
    expect(mockEmbedding).not.toHaveBeenCalled();
    expect(systemPrompt()).not.toContain('<retrieved_knowledge>');
  });

  it('does not send an unmasked message to embeddings during a PIIno outage', async () => {
    await run('career', { persistedMessage: '[REDACTION_UNAVAILABLE]' });
    expect(mockEmbedding).not.toHaveBeenCalled();
    expect(systemPrompt()).not.toContain('<retrieved_knowledge>');
  });

  it.each(['embedding', 'search', 'source check'])('answers without context when %s fails', async (failure) => {
    const internal = new Error('internal database details secret');
    if (failure === 'embedding') mockEmbedding.mockRejectedValue(internal);
    const original = mockQuery.getMockImplementation()!;
    mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
      if (failure === 'search' && sql.includes('FROM knowledge_revision_items')) throw internal;
      if (failure === 'source check' && sql.includes('JOIN users u')) throw internal;
      return original(sql, params);
    });

    const result = await run('career');
    expect(result.content).toBe('answer');
    expect(systemPrompt()).not.toContain('CONTENT:');
    expect(systemPrompt()).not.toContain('internal database details');
    expect(JSON.stringify(result)).not.toContain('internal database details');
  });

  it.each(['alleracweb', 'openworld', 'academy'])('keeps %s unchanged on the Control API path', async (domain) => {
    await run(domain);
    expect(mockEmbedding).not.toHaveBeenCalled();
    expect(mockRevision).not.toHaveBeenCalled();
    expect(mockUnified).not.toHaveBeenCalled();
    expect(systemPrompt()).not.toContain('<retrieved_knowledge>');
  });
});
