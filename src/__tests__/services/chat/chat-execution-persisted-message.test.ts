/** @jest-environment node */
jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: jest.fn() } }));
const mockGetConversation = jest.fn();
const mockSaveMessage = jest.fn();
jest.mock('@/app/services/database/chat.service', () => ({
  ChatService: jest.fn().mockImplementation(() => ({
    getConversationForUser: (...args: unknown[]) => mockGetConversation(...args),
    loadMessages: jest.fn(async () => []),
    saveMessage: (...args: unknown[]) => mockSaveMessage(...args),
  })),
}));
jest.mock('@/app/services/chat/primary-conversation', () => ({
  acquireConversationLock: jest.fn(),
  loadPrimaryPromptHistory: jest.fn(),
  scheduleCompaction: jest.fn(),
}));
jest.mock('@/app/services/chat/segment-summarizer', () => ({ makeSegmentSummarizer: jest.fn() }));
jest.mock('@/app/services/knowledge/chat-knowledge-context', () => ({ loadChatKnowledgeContext: jest.fn(async () => '') }));
jest.mock('@/federation/unit-profile.repository', () => ({
  loadChatSoulIdentity: jest.fn(async () => undefined),
  loadUnitProfile: jest.fn(async () => ({ name: 'unit', displayName: 'Unit' })),
}));
jest.mock('@/app/services/agent/unit-agents.repository', () => ({ listUnitAgents: jest.fn(async () => []) }));
jest.mock('@/app/services/skills/skills.service', () => ({ skillsService: { completeSkillUsage: jest.fn() } }));
jest.mock('@/app/services/chat/chat-tool-registry', () => ({
  PUBLIC_DOMAINS: ['alleracweb', 'openworld'],
  canUseFederationTools: jest.fn(() => false),
  resolveChatTools: jest.fn(async () => []),
}));
jest.mock('@/federation/peer-presence', () => ({ hasActivePeers: jest.fn(async () => false), listActivePeerLabels: jest.fn() }));
jest.mock('@/app/lib/shell-policy', () => ({ isShellAllowedFor: jest.fn(() => false) }));
jest.mock('@/app/services/chat/chat-skill-resolver', () => ({ resolveActiveChatSkill: jest.fn(async () => null) }));
const mockPipeline = jest.fn();
jest.mock('@/app/services/chat/chat-pipeline', () => ({ runChatPipeline: (input: unknown) => mockPipeline(input) }));
jest.mock('@/app/services/chat/chat-runtime-context', () => ({ loadChatRuntimeContext: jest.fn(async () => ({ timezone: 'UTC' })) }));
jest.mock('@/app/services/chat/chat-image-processor', () => ({ processChatImages: jest.fn(async () => null) }));

import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
import { REDACTION_UNAVAILABLE_PLACEHOLDER } from '@/app/services/privacy/piino-client';

describe('executeChatMessage persistedMessage override', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetConversation.mockResolvedValue({ id: 'conv-1', domain_slug: 'openworld', is_primary: false });
    mockSaveMessage.mockResolvedValue({ success: true });
    mockPipeline.mockResolvedValue('Local Ollama answer');
  });

  it('persists persistedMessage to Postgres while passing message to the LLM pipeline', async () => {
    const result = await executeChatMessage({
      user: { id: 'bot-user', is_admin: false, name: 'Bot', email: 'bot@example.com', created_at: new Date() },
      conversationId: 'conv-1',
      domain: 'openworld',
      message: 'My name is Maria Silva',
      persistedMessage: REDACTION_UNAVAILABLE_PLACEHOLDER,
      modelId: 'llama3.2:latest',
      provider: 'ollama',
      locale: 'en',
    });

    expect(result.content).toBe('Local Ollama answer');
    expect(mockSaveMessage).toHaveBeenCalledWith(
      'conv-1',
      'user',
      REDACTION_UNAVAILABLE_PLACEHOLDER,
      { userId: 'bot-user' },
    );
    expect(mockPipeline).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'My name is Maria Silva',
        messages: expect.arrayContaining([
          { role: 'user', content: 'My name is Maria Silva' },
        ]),
      }),
    );
  });
});
