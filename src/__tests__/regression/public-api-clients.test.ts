/** @jest-environment node */
/**
 * V1 regression fixture (S0): public API contract used by openworld and allerac-web.
 * Replays the request shapes those clients send (see fixtures/public-api-clients.json,
 * taken from their source) against the Control API route handlers and locks the
 * current responses, including the error envelopes the clients branch on.
 */
import { assertDomainAccess, UnauthorizedError } from '@/app/lib/auth-session';
import { ApiKeyMissingScopeError, apiKeyService } from '@/app/services/api-keys/api-key.service';
import { POST as createConversation } from '@/app/api/v1/conversations/route';
import { POST as sendMessage } from '@/app/api/v1/conversations/[id]/messages/route';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
import fixtures from './fixtures/public-api-clients.json';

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


import { SpendLimitExceededError } from '@/app/services/llm/spend-limit';

const mockApiKeyService = jest.mocked(apiKeyService);
const mockChatService = () => (globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0ChatService!;
const mockLimit = () => (globalThis as unknown as { __s0ChatService?: MockChatService; __s0Limit?: jest.Mock; __s0DomainSettings?: DomainSettings }).__s0Limit!;
const mockExecuteChatMessage = jest.mocked(executeChatMessage);
const mockAssertDomainAccess = jest.mocked(assertDomainAccess);

const botUser = {
  id: 'bot-user',
  email: 'bot@example.com',
  name: 'Public bot',
  is_admin: false,
  created_at: new Date('2026-01-01T00:00:00.000Z'),
};

const PUBLIC_KEY = 'test-public-key';
const BASE = 'https://unit.example';

function clientRequest(path: string, body: unknown, token: string | null = PUBLIC_KEY): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

const routeParams = (id: string) => ({ params: Promise.resolve({ id }) });
const allowed = () => ({ allowed: true, headers: {}, lease: { release: jest.fn() } });

function conversationRow(domain: string, title: string) {
  return {
    id: 'conversation-id',
    user_id: botUser.id,
    title,
    domain_slug: domain,
    pinned: false,
    created_at: new Date('2026-12-20T10:00:00.000Z'),
    updated_at: new Date('2026-12-20T10:00:00.000Z'),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockApiKeyService.validateBearerToken.mockResolvedValue(botUser as never);
  mockAssertDomainAccess.mockResolvedValue(undefined);
  mockChatService().createConversation.mockResolvedValue('conversation-id');
  mockChatService().countMessages.mockResolvedValue(2);
  mockLimit().mockImplementation(allowed);
  mockExecuteChatMessage.mockResolvedValue({ conversationId: 'conversation-id', content: 'Public answer', events: [] });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

const clients = [
  {
    name: 'openworld',
    domain: fixtures.openworld.domainSlug,
    creates: [fixtures.openworld.createConversation.body, fixtures.openworld.contactHandoff.body],
    sends: [fixtures.openworld.sendMessageWithLocale.body, fixtures.openworld.sendMessageWithoutLocale.body],
  },
  {
    name: 'allerac-web',
    domain: fixtures.alleracWeb.domainSlug,
    creates: [fixtures.alleracWeb.createConversation.body, fixtures.alleracWeb.leadHandoff.body],
    sends: [fixtures.alleracWeb.sendMessage.body],
  },
];

describe.each(clients)('$name public API contract', ({ domain, creates, sends }) => {
  it.each(creates.map((body) => [body.title, body] as const))(
    'creates a conversation titled "%s" and returns data.conversation.id with 201',
    async (_title, body) => {
      mockChatService().getConversationForUser.mockResolvedValue(conversationRow(domain, body.title));

      const response = await createConversation(clientRequest('/api/v1/conversations', body));

      expect(response.status).toBe(201);
      expect(mockApiKeyService.validateBearerToken).toHaveBeenCalledWith(PUBLIC_KEY, 'chat:write');
      expect(mockChatService().createConversation).toHaveBeenCalledWith(botUser.id, body.title, domain);
      expect(await response.json()).toEqual({
        data: {
          conversation: {
            id: 'conversation-id',
            title: body.title,
            domainSlug: domain,
            pinned: false,
            createdAt: '2026-12-20T10:00:00.000Z',
            updatedAt: '2026-12-20T10:00:00.000Z',
          },
        },
      });
    },
  );

  it.each(sends.map((body) => [JSON.stringify(body), body] as const))(
    'answers message %s with 201 and data.message.content',
    async (_label, body) => {
      mockChatService().getConversationForUser.mockResolvedValue(conversationRow(domain, 'title'));

      const response = await sendMessage(
        clientRequest('/api/v1/conversations/conversation-id/messages', body),
        routeParams('conversation-id'),
      );

      expect(response.status).toBe(201);
      const locale = 'locale' in body ? (body as { locale: string }).locale : 'en';
      expect(mockExecuteChatMessage).toHaveBeenCalledWith(expect.objectContaining({
        conversationId: 'conversation-id',
        domain,
        message: body.message,
        modelId: 'configured-model',
        provider: 'anthropic',
        locale,
      }));
      expect(await response.json()).toEqual({
        data: {
          message: { conversationId: 'conversation-id', role: 'assistant', content: 'Public answer' },
          events: [],
        },
      });
    },
  );

  it('returns 401 unauthorized without a valid key', async () => {
    mockApiKeyService.validateBearerToken.mockResolvedValue(null as never);
    const response = await createConversation(clientRequest('/api/v1/conversations', creates[0]));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: 'unauthorized', message: 'Unauthorized' } });

    mockRequireNoSession();
    const anonymous = await createConversation(clientRequest('/api/v1/conversations', creates[0], null));
    expect(anonymous.status).toBe(401);
  });

  it('returns 403 missing_scope when the key lacks chat:write', async () => {
    mockApiKeyService.validateBearerToken.mockRejectedValue(new ApiKeyMissingScopeError('chat:write'));
    const response = await sendMessage(
      clientRequest('/api/v1/conversations/conversation-id/messages', sends[0]),
      routeParams('conversation-id'),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'missing_scope', details: { requiredScope: 'chat:write' } } });
  });

  it('returns 403 conversation_limit_reached after 40 messages in one conversation', async () => {
    mockChatService().getConversationForUser.mockResolvedValue(conversationRow(domain, 'title'));
    mockChatService().countMessages.mockResolvedValue(40);
    const response = await sendMessage(
      clientRequest('/api/v1/conversations/conversation-id/messages', sends[0]),
      routeParams('conversation-id'),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: {
        code: 'conversation_limit_reached',
        message: 'This conversation has reached its message limit. Please start a new conversation.',
      },
    });
    expect(mockExecuteChatMessage).not.toHaveBeenCalled();
  });

  it('returns 429 rate_limited / concurrency_limited with retryAfterSeconds', async () => {
    mockChatService().getConversationForUser.mockResolvedValue(conversationRow(domain, 'title'));
    mockLimit().mockImplementationOnce(() => ({
      allowed: false, reason: 'rate', retryAfterSeconds: 30, headers: { 'Retry-After': '30' },
    }));
    const limited = await sendMessage(
      clientRequest('/api/v1/conversations/conversation-id/messages', sends[0]),
      routeParams('conversation-id'),
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('30');
    expect(await limited.json()).toEqual({
      error: { code: 'rate_limited', message: 'Chat rate limit exceeded', details: { retryAfterSeconds: 30 } },
    });

    mockLimit().mockImplementationOnce(() => ({
      allowed: false, reason: 'concurrency', retryAfterSeconds: 5, headers: { 'Retry-After': '5' },
    }));
    const busy = await sendMessage(
      clientRequest('/api/v1/conversations/conversation-id/messages', sends[0]),
      routeParams('conversation-id'),
    );
    expect(busy.status).toBe(429);
    expect(await busy.json()).toMatchObject({ error: { code: 'concurrency_limited', details: { retryAfterSeconds: 5 } } });
  });

  it('returns 429 rate_limited when the public domain daily volume cap is reached', async () => {
    mockChatService().getConversationForUser.mockResolvedValue(conversationRow(domain, 'title'));
    mockLimit()
      .mockImplementationOnce(allowed)
      .mockImplementationOnce(() => ({ allowed: false, reason: 'rate', retryAfterSeconds: 3600, headers: {} }));
    const response = await sendMessage(
      clientRequest('/api/v1/conversations/conversation-id/messages', sends[0]),
      routeParams('conversation-id'),
    );
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: {
        code: 'rate_limited',
        message: 'Daily chat volume limit exceeded for this domain',
        details: { retryAfterSeconds: 3600 },
      },
    });
  });

  it('returns 429 spend_limit_exceeded instead of a fallback answer when the spend cap is reached (current behavior)', async () => {
    mockChatService().getConversationForUser.mockResolvedValue(conversationRow(domain, 'title'));
    mockExecuteChatMessage.mockRejectedValue(new SpendLimitExceededError(domain, 'daily', 1, 1));
    const response = await sendMessage(
      clientRequest('/api/v1/conversations/conversation-id/messages', sends[0]),
      routeParams('conversation-id'),
    );
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: { code: 'spend_limit_exceeded', message: `The "${domain}" domain reached its cloud spend limit for the last 24 hours.`, details: { window: 'daily' } },
    });
  });

  it('returns 404 not_found for an unknown conversation', async () => {
    mockChatService().getConversationForUser.mockResolvedValue(null);
    const response = await sendMessage(
      clientRequest('/api/v1/conversations/missing/messages', sends[0]),
      routeParams('missing'),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: 'not_found' } });
  });

  it('rejects caller-controlled skill selection on the public domain', async () => {
    mockChatService().getConversationForUser.mockResolvedValue(conversationRow(domain, 'title'));
    const response = await sendMessage(
      clientRequest('/api/v1/conversations/conversation-id/messages', { ...sends[0], defaultSkillName: 'programmer' }),
      routeParams('conversation-id'),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'validation_error' } });
  });
});

function mockRequireNoSession() {
  const { requireCurrentUser } = jest.requireMock('@/app/lib/auth-session') as { requireCurrentUser: jest.Mock };
  requireCurrentUser.mockRejectedValue(new UnauthorizedError('Unauthorized'));
}
