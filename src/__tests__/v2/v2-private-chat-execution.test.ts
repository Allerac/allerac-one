const mockLoadPrivateMessages = jest.fn();
const mockSavePrivateMessage = jest.fn();
const mockLoadChatKnowledgeContext = jest.fn();
const mockLoadChatRuntimeContext = jest.fn();
const mockResolveChatTools = jest.fn();
const mockRunChatPipeline = jest.fn();
const mockSaveTrace = jest.fn();
const mockPseudonymizeText = jest.fn();
const mockAssertWithinSpendLimit = jest.fn();
const mockPoolConnect = jest.fn();

jest.mock('@/app/services/private/private-chat-access', () => {
  const actual = jest.requireActual('@/app/services/private/private-chat-access');
  return {
    ...actual,
    loadPrivateMessages: (...args: unknown[]) => mockLoadPrivateMessages(...args),
    savePrivateMessage: (...args: unknown[]) => mockSavePrivateMessage(...args),
  };
});

jest.mock('@/app/services/knowledge/chat-knowledge-context', () => ({
  loadChatKnowledgeContext: (...args: unknown[]) => mockLoadChatKnowledgeContext(...args),
}));

jest.mock('@/app/services/chat/chat-runtime-context', () => ({
  loadChatRuntimeContext: (...args: unknown[]) => mockLoadChatRuntimeContext(...args),
}));

jest.mock('@/app/services/chat/chat-tool-registry', () => ({
  PUBLIC_DOMAINS: ['alleracweb', 'openworld'],
  resolveChatTools: (...args: unknown[]) => mockResolveChatTools(...args),
}));

jest.mock('@/app/services/chat/chat-pipeline', () => ({
  runChatPipeline: (...args: unknown[]) => mockRunChatPipeline(...args),
}));

jest.mock('@/federation/unit-profile.repository', () => ({
  loadChatSoulIdentity: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/app/lib/v1-releases', () => ({
  currentReleaseContext: jest.fn().mockReturnValue(null),
  filterToolsByReleasePolicy: jest.fn((tools: unknown[]) => tools),
  formatReleaseRulesBlock: jest.fn().mockReturnValue(''),
  recordMessageRelease: jest.fn().mockResolvedValue(undefined),
  resolveReleaseRuntime: jest.fn().mockResolvedValue(null),
}));

jest.mock('@/app/lib/v1-traces', () => {
  const actual = jest.requireActual('@/app/lib/v1-traces');
  return {
    ...actual,
    observeTraceEvent: jest.fn(),
    saveTrace: (...args: unknown[]) => mockSaveTrace(...args),
  };
});

jest.mock('@/app/services/privacy/piino-client', () => {
  const actual = jest.requireActual('@/app/services/privacy/piino-client');
  return {
    ...actual,
    pseudonymizeText: (...args: unknown[]) => mockPseudonymizeText(...args),
  };
});

jest.mock('@/app/services/llm/spend-limit', () => ({
  assertWithinSpendLimit: (...args: unknown[]) => mockAssertWithinSpendLimit(...args),
  isSpendLimitExceededError: jest.fn((err: unknown) => Boolean(err && (err as { name?: string }).name === 'SpendLimitExceededError')),
}));

jest.mock('@/app/clients/db', () => ({
  __esModule: true,
  default: {
    query: jest.fn(),
    connect: (...args: unknown[]) => mockPoolConnect(...args),
  },
}));

import {
  buildAnonymousTeamAuthorMap,
  detectAtAiMention,
  executePrivateChatTurn,
  filterPrivateUnitTools,
  PRIVATE_UNIT_ALLOWED_TOOL_NAMES,
  PrivatePiinoUnavailableError,
} from '@/app/services/private/private-chat-execution.service';
import { PiinoUnavailableError } from '@/app/services/privacy/piino-client';
import { runConversationPurge } from '@/app/lib/v1-traces';

const ALICE = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'alice.secret@acme.com',
  name: 'Alice Secret',
  is_admin: false,
  created_at: new Date('2026-12-01T00:00:00Z'),
};

const BOB_ID = '22222222-2222-4222-8222-222222222222';
const TEAM_CONV_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const TEAM_CONV = {
  id: TEAM_CONV_ID,
  userId: ALICE.id,
  title: 'Q4 Planning',
  domainSlug: 'chat',
  visibility: 'team' as const,
  aiLeaseUntil: null,
  aiBusy: false,
  createdAt: '2026-12-27T10:00:00Z',
  updatedAt: '2026-12-27T10:00:00Z',
};

describe('V2 Private Units — @ai detection, tool filtering, PIIno masking, and retention', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    jest.clearAllMocks();

    mockLoadChatRuntimeContext.mockResolvedValue({
      githubToken: null,
      tavilyApiKey: 'should-never-be-passed',
      googleApiKey: null,
      anthropicApiKey: 'sk-ant-test',
      openaiApiKey: null,
      userLocation: 'Secret Office',
      userInstructions: 'Personal secret instruction',
      modelBaseUrl: '',
      timezone: 'UTC',
    });

    mockResolveChatTools.mockResolvedValue([
      { function: { name: 'search_knowledge' } },
      { function: { name: 'get_today_info' } },
      { function: { name: 'search_web' } },
      { function: { name: 'read_url' } },
      { function: { name: 'create_memory' } },
      { function: { name: 'recall_memory' } },
      { function: { name: 'list_notes' } },
      { function: { name: 'run_shell' } },
    ]);

    mockAssertWithinSpendLimit.mockResolvedValue(undefined);
    mockRunChatPipeline.mockResolvedValue('Masked assistant reply');
    mockSaveTrace.mockResolvedValue(undefined);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('detects @ai with case-insensitive word boundaries and ignores email addresses', () => {
    expect(detectAtAiMention('@ai summarize this')).toBe(true);
    expect(detectAtAiMention('Hey @AI, can you help?')).toBe(true);
    expect(detectAtAiMention('Please check (@Ai)')).toBe(true);
    expect(detectAtAiMention('What do you think @ai?')).toBe(true);
    expect(detectAtAiMention('Look at this @ai!')).toBe(true);

    expect(detectAtAiMention('Email me at foo@ai.com')).toBe(false);
    expect(detectAtAiMention('Contact bob@ai-corp.io today')).toBe(false);
    expect(detectAtAiMention('Flying @airlines tomorrow')).toBe(false);
    expect(detectAtAiMention('Ping @ai_bot later')).toBe(false);
    expect(detectAtAiMention('Regular team update')).toBe(false);
  });

  it('builds deterministic anonymous Member N labels per conversation', () => {
    const map = buildAnonymousTeamAuthorMap(
      [
        { role: 'user', authorUserId: BOB_ID },
        { role: 'assistant', authorUserId: null },
        { role: 'user', authorUserId: ALICE.id },
      ],
      ALICE.id,
    );
    expect(map.labelForUser(BOB_ID)).toBe('Member 1');
    expect(map.labelForUser(ALICE.id)).toBe('Member 2');
  });

  it('filters out web, memory, note, knowledge-search, and shell tools leaving only safe tools', () => {
    const filtered = filterPrivateUnitTools([
      { function: { name: 'search_knowledge' } },
      { function: { name: 'get_today_info' } },
      { function: { name: 'search_web' } },
      { function: { name: 'read_url' } },
      { function: { name: 'create_memory' } },
      { function: { name: 'recall_memory' } },
      { function: { name: 'list_notes' } },
      { function: { name: 'run_shell' } },
    ]);
    expect(filtered.map((t) => t.function?.name)).toEqual(['get_today_info']);
    // B-1: search_knowledge bypasses documentsOnly, memory/notes disabling and PIIno.
    expect(PRIVATE_UNIT_ALLOWED_TOOL_NAMES).not.toContain('search_knowledge');
    expect(PRIVATE_UNIT_ALLOWED_TOOL_NAMES).toEqual(['get_today_info']);
  });

  it('masks current message, prior user+assistant history, and RAG excerpts with PIIno, anonymizes authors, disables memory/web tools, and records user_id on trace', async () => {
    mockLoadPrivateMessages.mockResolvedValue({
      conversation: TEAM_CONV,
      aiBusy: false,
      messages: [
        {
          id: 'm1',
          conversationId: TEAM_CONV_ID,
          role: 'user',
          content: 'Bob CPF 111.222.333-44',
          authorUserId: BOB_ID,
          authorName: 'Bob Realname',
          aiInvoked: true,
          modelId: null,
          modelFallback: false,
          createdAt: '2026-12-27T10:01:00Z',
        },
        {
          id: 'm2',
          conversationId: TEAM_CONV_ID,
          role: 'assistant',
          content: 'Noted Bob CPF 111.222.333-44',
          authorUserId: null,
          authorName: null,
          aiInvoked: false,
          modelId: 'claude-3-5-sonnet',
          modelFallback: false,
          createdAt: '2026-12-27T10:01:10Z',
        },
      ],
    });

    mockLoadChatKnowledgeContext.mockResolvedValue('RAG doc mentions Alice email alice.secret@acme.com');

    mockPseudonymizeText.mockImplementation(async ({ text }: { text: string }) => ({
      text: `[MASKED:${text}]`,
    }));

    mockSavePrivateMessage
      .mockResolvedValueOnce({
        id: 'm3',
        conversationId: TEAM_CONV_ID,
        role: 'user',
        content: '[MASKED:@ai check Alice phone +55 11 99999-0000]',
        authorUserId: ALICE.id,
        authorName: 'Alice Secret',
        aiInvoked: true,
        modelId: null,
        modelFallback: false,
        createdAt: '2026-12-27T10:02:00Z',
      })
      .mockResolvedValueOnce({
        id: 'm4',
        conversationId: TEAM_CONV_ID,
        role: 'assistant',
        content: 'Masked assistant reply',
        authorUserId: null,
        authorName: null,
        aiInvoked: false,
        modelId: 'claude-3-5-sonnet',
        modelFallback: false,
        createdAt: '2026-12-27T10:02:05Z',
      });

    const result = await executePrivateChatTurn({
      user: ALICE,
      conversation: TEAM_CONV,
      message: '@ai check Alice phone +55 11 99999-0000',
      aiInvoked: true,
      modelId: 'claude-3-5-sonnet',
      provider: 'anthropic',
      locale: 'en',
      budget: { publicPath: true, mode: 'normal' },
      env: {
        ALLERAC_V1_PIINO_ENABLED: 'true',
        PIINO_URL: 'http://piino:8000',
        PIINO_API_KEY: 'test-key',
      },
    });

    expect(result.assistantMessage.content).toBe('Masked assistant reply');

    // 1. Document-only RAG: memories=false, includeNotes=false, documentsOnly=true
    expect(mockLoadChatKnowledgeContext).toHaveBeenCalledWith(
      expect.objectContaining({
        memories: false,
        includeNotes: false,
        documentsOnly: true,
        // PIIno active + external LLM: retrieval query is the masked message, never raw text.
        query: '[MASKED:@ai check Alice phone +55 11 99999-0000]',
      }),
    );
    expect(mockLoadChatKnowledgeContext).not.toHaveBeenCalledWith(
      expect.objectContaining({ query: '@ai check Alice phone +55 11 99999-0000' }),
    );

    // 2. PIIno masked current message, user history, assistant history, and RAG context (4 calls)
    expect(mockPseudonymizeText).toHaveBeenCalledTimes(4);
    for (const call of mockPseudonymizeText.mock.calls) {
      expect(call[0].mappingId).toBe(TEAM_CONV_ID);
    }

    // 3. Persisted user message is the masked text
    expect(mockSavePrivateMessage.mock.calls[0][2].content).toBe(
      '[MASKED:@ai check Alice phone +55 11 99999-0000]',
    );

    // 4. LLM payload has anonymous Member 1 / Member 2 labels, masked RAG, NO real names/emails, NO web/memory tools
    const pipelineArg = mockRunChatPipeline.mock.calls[0][0];
    expect(pipelineArg.tavilyApiKey).toBeUndefined();
    expect(pipelineArg.activeTools.map((t: { function: { name: string } }) => t.function.name)).toEqual([
      'get_today_info',
    ]);
    const serialized = JSON.stringify(pipelineArg.messages);
    expect(serialized).toContain('[Member 1]: [MASKED:Bob CPF 111.222.333-44]');
    expect(serialized).toContain('[MASKED:Noted Bob CPF 111.222.333-44]');
    expect(serialized).toContain('[Member 2]: [MASKED:@ai check Alice phone +55 11 99999-0000]');
    expect(serialized).toContain('[MASKED:RAG doc mentions Alice email alice.secret@acme.com]');
    expect(serialized).not.toContain('Alice Secret');
    expect(serialized).not.toContain('Bob Realname');
    expect(serialized).not.toContain('Personal secret instruction');

    // 5. Trace records user_id
    expect(mockSaveTrace).toHaveBeenCalledWith(
      TEAM_CONV_ID,
      'chat',
      'claude-3-5-sonnet',
      'anthropic',
      ALICE.id,
    );
  });

  it('fails closed with PrivatePiinoUnavailableError (503) when PIIno is unreachable for an external LLM', async () => {
    mockLoadPrivateMessages.mockResolvedValue({
      conversation: TEAM_CONV,
      aiBusy: false,
      messages: [],
    });
    mockLoadChatKnowledgeContext.mockResolvedValue('');
    mockPseudonymizeText.mockRejectedValue(
      new PiinoUnavailableError('down', { code: 'network_error', retryAfter: '45' }),
    );

    await expect(
      executePrivateChatTurn({
        user: ALICE,
        conversation: TEAM_CONV,
        message: '@ai private question',
        aiInvoked: true,
        modelId: 'claude-3-5-sonnet',
        provider: 'anthropic',
        locale: 'en',
        budget: { publicPath: true, mode: 'normal' },
        env: { ALLERAC_V1_PIINO_ENABLED: 'true' },
      }),
    ).rejects.toThrow(PrivatePiinoUnavailableError);

    expect(mockSavePrivateMessage).not.toHaveBeenCalled();
    expect(mockRunChatPipeline).not.toHaveBeenCalled();
  });

  it('continues on local Ollama when in budget fallback mode even if PIIno is unreachable', async () => {
    mockLoadPrivateMessages.mockResolvedValue({
      conversation: TEAM_CONV,
      aiBusy: false,
      messages: [],
    });
    mockLoadChatKnowledgeContext.mockResolvedValue('');
    mockPseudonymizeText.mockRejectedValue(
      new PiinoUnavailableError('down', { code: 'network_error' }),
    );

    // Simulate monthly spend limit exceeded -> triggers local Ollama fallback
    const monthlyErr = Object.assign(new Error('Monthly spend limit exceeded'), {
      name: 'SpendLimitExceededError',
      code: 'spend_limit_exceeded',
      window: 'monthly',
    });
    mockAssertWithinSpendLimit.mockRejectedValue(monthlyErr);

    mockSavePrivateMessage
      .mockResolvedValueOnce({
        id: 'm1',
        conversationId: TEAM_CONV_ID,
        role: 'user',
        content: '[REDACTION_UNAVAILABLE]',
        authorUserId: ALICE.id,
        authorName: 'Alice Secret',
        aiInvoked: true,
        modelId: null,
        modelFallback: false,
        createdAt: '2026-12-27T10:02:00Z',
      })
      .mockResolvedValueOnce({
        id: 'm2',
        conversationId: TEAM_CONV_ID,
        role: 'assistant',
        content: 'Local Ollama answer',
        authorUserId: null,
        authorName: null,
        aiInvoked: false,
        modelId: 'qwen2.5:3b',
        modelFallback: true,
        createdAt: '2026-12-27T10:02:05Z',
      });
    mockRunChatPipeline.mockResolvedValue('Local Ollama answer');

    const budget = { publicPath: true, mode: 'normal' as const };
    const result = await executePrivateChatTurn({
      user: ALICE,
      conversation: TEAM_CONV,
      message: '@ai local question',
      aiInvoked: true,
      modelId: 'claude-3-5-sonnet',
      provider: 'anthropic',
      locale: 'en',
      budget,
      env: {
        ALLERAC_V1_PIINO_ENABLED: 'true',
        ALLERAC_V1_BUDGET_FALLBACK_ENABLED: 'true',
        ALLERAC_V1_FALLBACK_MODEL: 'qwen2.5:3b',
      },
    });

    expect(result.provider).toBe('ollama');
    expect(result.modelId).toBe('qwen2.5:3b');
    expect(budget.mode).toBe('fallback');
    expect(mockRunChatPipeline).toHaveBeenCalledTimes(1);
  });

  it('extends 30-day retention purge to all conversations in private mode (including skill_chat_messages)', async () => {
    process.env.ALLERAC_V1_TRACES_ENABLED = 'true';
    process.env.ALLERAC_UNIT_MODE = 'private';
    process.env.ALLERAC_V2_PRIVATE_UNITS_ENABLED = 'true';

    const clientQuery = jest.fn()
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockResolvedValueOnce({ rows: [] }) // INSERT v1_maintenance_jobs
      .mockResolvedValueOnce({ rows: [{ last_finished_at: null, last_status: null }] }) // SELECT FOR UPDATE
      .mockResolvedValueOnce({ rows: [] }) // UPDATE last_started_at
      .mockResolvedValueOnce({ rows: [{ id: TEAM_CONV_ID }] }) // SELECT stale conversations (all domains in private mode)
      .mockResolvedValueOnce({ rows: [] }) // DELETE skill_chat_messages
      .mockResolvedValueOnce({ rows: [] }) // UPDATE tokens_usage
      .mockResolvedValueOnce({ rows: [] }) // DELETE chat_conversations
      .mockResolvedValueOnce({ rows: [] }) // UPDATE v1_maintenance_jobs ok
      .mockResolvedValueOnce({ rows: [] }); // COMMIT

    mockPoolConnect.mockResolvedValue({
      query: clientQuery,
      release: jest.fn(),
    });

    const result = await runConversationPurge({ force: true });
    expect(result).toEqual({ ran: true, conversations: 1 });

    // Stale query in private mode does NOT restrict to PUBLIC_DOMAINS
    const staleSql = clientQuery.mock.calls[4][0] as string;
    expect(staleSql).not.toContain('domain_slug = ANY');
    expect(clientQuery.mock.calls[5][0]).toContain('DELETE FROM skill_chat_messages');
    expect(clientQuery.mock.calls[7][0]).toContain('DELETE FROM chat_conversations');
  });
});
