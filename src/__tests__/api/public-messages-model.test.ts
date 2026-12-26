/** @jest-environment node */
/**
 * Public unit API callers cannot pick the model: public domains always answer
 * with the configured model. Non-public domains keep accepting a named model.
 */
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { POST as sendMessage } from '@/app/api/v1/conversations/[id]/messages/route';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';

type DomainSettings = { get: jest.Mock; toOverride: jest.Mock; usageFromSettings: jest.Mock; checkAndAlert: jest.Mock };
type MockChatService = {
  createConversation: jest.Mock;
  getConversationForUser: jest.Mock;
  countMessages: jest.Mock;
};

jest.mock('@/app/lib/auth-session', () => {
  class MockUnauthorizedError extends Error {}
  class MockForbiddenError extends Error {}
  return {
    UnauthorizedError: MockUnauthorizedError,
    ForbiddenError: MockForbiddenError,
    requireCurrentUser: jest.fn(),
    assertDomainAccess: jest.fn(),
  };
});

jest.mock('@/app/services/api-keys/api-key.service', () => ({
  ApiKeyMissingScopeError: class MockApiKeyMissingScopeError extends Error {
    constructor(public readonly requiredScope: string) {
      super(`API key is missing required scope: ${requiredScope}`);
      this.name = 'ApiKeyMissingScopeError';
    }
  },
  apiKeyService: { validateBearerToken: jest.fn() },
}));

jest.mock('next/headers', () => ({
  cookies: jest.fn(async () => ({ get: jest.fn(() => undefined) })),
}));

jest.mock('@/app/services/database/chat.service', () => ({
  ChatService: jest.fn(() => {
    if (!(globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0ChatService) {
      (globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0ChatService = {
        createConversation: jest.fn(),
        getConversationForUser: jest.fn(),
        countMessages: jest.fn(),
      };
    }
    return (globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0ChatService;
  }),
}));

jest.mock('@/app/services/chat/chat-execution.service', () => ({
  ChatConversationNotFoundError: class MockChatConversationNotFoundError extends Error {},
  ChatMessagePersistenceError: class MockChatMessagePersistenceError extends Error {},
  executeChatMessage: jest.fn(),
}));

jest.mock('@/app/services/chat/chat-runtime-context', () => ({
  ChatProviderConfigurationError: class MockChatProviderConfigurationError extends Error {},
}));

jest.mock('@/app/services/llm/chat-model-resolver', () => ({
  NoChatModelError: class MockNoChatModelError extends Error {},
  resolveChatModel: jest.fn(async () => ({ modelId: 'configured-model', provider: 'anthropic' })),
}));

jest.mock('@/app/services/user/user-settings.service', () => ({
  UserSettingsService: jest.fn(() => ({ loadUserSettings: jest.fn(async () => ({ language: 'en' })) })),
}));

jest.mock('@/app/lib/operation-limiter', () => {
  (globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0Limit = jest.fn();
  const callLimit = (...args: unknown[]) => (globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0Limit!(...args);
  return { acquireOperationLimit: callLimit, acquireOperationLimitAsync: async (...args: unknown[]) => callLimit(...args) };
});

jest.mock('@/app/services/domains/domain-rate-limit-settings.service', () => {
  (globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0DomainSettings = {
    get: jest.fn(async () => ({})),
    toOverride: jest.fn(() => undefined),
    usageFromSettings: jest.fn(() => ({})),
    checkAndAlert: jest.fn(async () => undefined),
  };
  return { domainRateLimitSettingsService: (globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0DomainSettings };
});

import { resolveChatModel } from '@/app/services/llm/chat-model-resolver';

const mockApiKeyService = jest.mocked(apiKeyService);
const mockChatService = () => (globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0ChatService!;
const mockLimit = () => (globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0Limit!;
const mockExecuteChatMessage = jest.mocked(executeChatMessage);
const mockResolveChatModel = jest.mocked(resolveChatModel);

const botUser = {
  id: 'bot-user',
  email: 'bot@example.com',
  name: 'Public bot',
  is_admin: false,
  created_at: new Date('2026-01-01T00:00:00.000Z'),
};

const routeParams = (id: string) => ({ params: Promise.resolve({ id }) });

function sendRequest(body: unknown): Request {
  return new Request('https://unit.example/api/v1/conversations/conversation-id/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-public-key' },
    body: JSON.stringify(body),
  });
}

function conversationRow(domain: string) {
  return {
    id: 'conversation-id',
    user_id: botUser.id,
    title: 'title',
    domain_slug: domain,
    pinned: false,
    created_at: new Date('2026-12-20T10:00:00.000Z'),
    updated_at: new Date('2026-12-20T10:00:00.000Z'),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockApiKeyService.validateBearerToken.mockResolvedValue(botUser as never);
  mockChatService().countMessages.mockResolvedValue(2);
  mockLimit().mockImplementation(() => ({ allowed: true, headers: {}, lease: { release: jest.fn() } }));
  mockResolveChatModel.mockResolvedValue({ modelId: 'configured-model', provider: 'anthropic' } as never);
  mockExecuteChatMessage.mockResolvedValue({ conversationId: 'conversation-id', content: 'Answer', events: [] });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('public messages API model selection', () => {
  it.each(['alleracweb', 'openworld', 'academy'])(
    'uses the configured model for %s when the caller names another model and provider',
    async (domain) => {
      mockChatService().getConversationForUser.mockResolvedValue(conversationRow(domain));

      const response = await sendMessage(
        sendRequest({ message: 'Hello', model: 'expensive-model', provider: 'github' }),
        routeParams('conversation-id'),
      );

      expect(response.status).toBe(201);
      expect(mockResolveChatModel).toHaveBeenCalledWith({ userId: botUser.id, domainSlug: domain });
      expect(mockExecuteChatMessage).toHaveBeenCalledWith(expect.objectContaining({
        domain,
        modelId: 'configured-model',
        provider: 'anthropic',
      }));
    },
  );

  it('uses the configured model for a public domain when the caller names only a model', async () => {
    mockChatService().getConversationForUser.mockResolvedValue(conversationRow('openworld'));

    const response = await sendMessage(
      sendRequest({ message: 'Hello', model: 'expensive-model' }),
      routeParams('conversation-id'),
    );

    expect(response.status).toBe(201);
    expect(mockExecuteChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      modelId: 'configured-model',
      provider: 'anthropic',
    }));
  });

  it('still lets non-public domains name a model and provider', async () => {
    mockChatService().getConversationForUser.mockResolvedValue(conversationRow('chat'));

    const response = await sendMessage(
      sendRequest({ message: 'Hello', model: 'gpt-4o', provider: 'github' }),
      routeParams('conversation-id'),
    );

    expect(response.status).toBe(201);
    expect(mockResolveChatModel).not.toHaveBeenCalled();
    expect(mockExecuteChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      domain: 'chat',
      modelId: 'gpt-4o',
      provider: 'github',
    }));
  });
});
