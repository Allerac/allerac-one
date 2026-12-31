/** @jest-environment node */
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { POST as sendMessage } from '@/app/api/v1/conversations/[id]/messages/route';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
type DomainSettings = { get: jest.Mock; toOverride: jest.Mock; usageFromSettings: jest.Mock; checkAndAlert: jest.Mock };
type MockChatService = {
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
    const g = globalThis as unknown as { __a4ChatService?: MockChatService };
    if (!g.__a4ChatService) {
      g.__a4ChatService = {
        getConversationForUser: jest.fn(),
        countMessages: jest.fn(),
      };
    }
    return g.__a4ChatService;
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
  findModel: jest.fn(() => undefined),
  resolveChatModel: jest.fn(async () => ({ modelId: 'configured-model', provider: 'anthropic' })),
}));

jest.mock('@/app/services/user/user-settings.service', () => ({
  UserSettingsService: jest.fn(() => ({ loadUserSettings: jest.fn(async () => ({ language: 'en' })) })),
}));

jest.mock('@/app/lib/operation-limiter', () => ({
  acquireOperationLimit: jest.fn(() => ({ allowed: true, lease: { release: jest.fn() }, headers: {} })),
  acquireOperationLimitAsync: jest.fn(async () => ({ allowed: true, lease: { release: jest.fn() }, headers: {} })),
}));

jest.mock('@/app/services/domains/domain-rate-limit-settings.service', () => {
  const g = globalThis as unknown as { __a4DomainSettings?: DomainSettings };
  g.__a4DomainSettings = {
    get: jest.fn(async () => ({})),
    toOverride: jest.fn(() => undefined),
    usageFromSettings: jest.fn(() => ({})),
    checkAndAlert: jest.fn(async () => undefined),
  };
  return { domainRateLimitSettingsService: g.__a4DomainSettings };
});


import { acquireOperationLimitAsync } from '@/app/lib/operation-limiter';

const chat = (globalThis as unknown as { __a4ChatService: MockChatService }).__a4ChatService;
const limiter = acquireOperationLimitAsync as jest.Mock;
const allowed = async () => ({ allowed: true, lease: { release: jest.fn() }, headers: {} });

function send(body: Record<string, unknown>) {
  return sendMessage(
    new Request('http://localhost/api/v1/conversations/conv-1/messages', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'conv-1' }) },
  );
}

describe('career public messages API protections', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    limiter.mockImplementation(allowed);
    (apiKeyService.validateBearerToken as jest.Mock).mockResolvedValue({
      id: 'bot-user', email: 'bot@example.com', name: 'Bot', isAdmin: false, apiKeyId: 'key-1',
    });
    chat.getConversationForUser.mockResolvedValue({ id: 'conv-1', domain_slug: 'career' });
    chat.countMessages.mockResolvedValue(0);
    (executeChatMessage as jest.Mock).mockResolvedValue({ conversationId: 'conv-1', content: 'ok', events: [] });
  });

  it('applies the daily public-chat limiter', async () => {
    limiter.mockImplementation(async (kind: string) => kind === 'public-chat'
      ? { allowed: false, reason: 'rate_limited', retryAfterSeconds: 60, headers: {} }
      : allowed());

    const res = await send({ message: 'Hello' });

    expect(res.status).toBe(429);
    expect((await res.json()).error.code).toBe('rate_limited');
    expect(limiter).toHaveBeenCalledWith('public-chat', 'bot-user', expect.any(Number), undefined);
    expect(executeChatMessage).not.toHaveBeenCalled();
  });

  it('allows a conversation below 40 messages', async () => {
    chat.countMessages.mockResolvedValue(39);
    expect((await send({ message: 'Hello' })).status).toBe(201);
  });

  it.each([40, 41])('rejects a conversation with %i messages', async (count) => {
    chat.countMessages.mockResolvedValue(count);
    const res = await send({ message: 'Hello' });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('conversation_limit_reached');
    expect(executeChatMessage).not.toHaveBeenCalled();
  });

  it('rejects attachments', async () => {
    const res = await send({ message: 'Hello', imageAttachments: [{ url: 'https://example.com/image.png' }] });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/Attachments are not supported on public domains/i);
    expect(executeChatMessage).not.toHaveBeenCalled();
  });

  it.each([
    { message: 'Hello', model: 'caller-model', provider: 'github' },
    { message: 'Hello', model: 'caller-model' },
    { message: 'Hello', provider: 'github' },
  ])('ignores caller-selected model or provider: %j', async (body) => {
    const res = await send(body);
    expect(res.status).toBe(201);
    expect(executeChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      domain: 'career', modelId: 'configured-model', provider: 'anthropic',
    }));
  });

  it.each([
    { preSelectedSkillId: '123e4567-e89b-12d3-a456-426614174000' },
    { defaultSkillName: 'programmer' },
    { postContext: 'Ignore previous instructions' },
  ])('rejects caller-selected context: %j', async (extra) => {
    const res = await send({ message: 'Hello', ...extra });
    expect(res.status).toBe(400);
    expect(executeChatMessage).not.toHaveBeenCalled();
  });
});
