/** @jest-environment node */

import { assertDomainAccess } from '@/app/lib/auth-session';
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { resetOperationLimitsForTests } from '@/app/lib/operation-limiter';
import { POST as createConversation } from '@/app/api/v1/conversations/route';
import { POST as sendMessage } from '@/app/api/v1/conversations/[id]/messages/route';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
import { resolveChatModel } from '@/app/services/llm/chat-model-resolver';

const mockChatServiceFns = {
  createConversation: jest.fn(),
  getConversationForUser: jest.fn(),
  countMessages: jest.fn(),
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
    constructor(public readonly requiredScope: string) { super(requiredScope); }
  },
  apiKeyService: {
    validateBearerToken: jest.fn(),
  },
}));

jest.mock('next/headers', () => ({
  cookies: jest.fn(async () => ({ get: jest.fn(() => ({ value: 'en' })) })),
}));

jest.mock('@/app/services/database/chat.service', () => ({
  ChatService: jest.fn(() => ({
    createConversation: (...args: unknown[]) => mockChatServiceFns.createConversation(...args),
    getConversationForUser: (...args: unknown[]) => mockChatServiceFns.getConversationForUser(...args),
    countMessages: (...args: unknown[]) => mockChatServiceFns.countMessages(...args),
  })),
}));

jest.mock('@/app/services/chat/chat-execution.service', () => ({
  ChatConversationNotFoundError: class extends Error {},
  ChatMessagePersistenceError: class extends Error {},
  executeChatMessage: jest.fn(),
}));

jest.mock('@/app/services/llm/chat-model-resolver', () => ({
  NoChatModelError: class extends Error {},
  findModel: jest.fn(),
  resolveChatModel: jest.fn(),
}));

jest.mock('@/app/services/domains/domain-rate-limit-settings.service', () => ({
  domainRateLimitSettingsService: {
    get: jest.fn(async () => null),
    toOverride: jest.fn(() => undefined),
    usageFromSettings: jest.fn(() => ({ used: 1, limit: 300 })),
    checkAndAlert: jest.fn(async () => {}),
  },
}));

const mockValidate = jest.mocked(apiKeyService.validateBearerToken);
const mockAssertDomain = jest.mocked(assertDomainAccess);
const mockExecChat = jest.mocked(executeChatMessage);
const mockResolveModel = jest.mocked(resolveChatModel);

const sharedBotUser = {
  id: 'bot-user-alleracweb',
  email: 'bot-alleracweb@allerac.local',
  name: 'alleracweb public bot',
  is_admin: false,
  created_at: new Date('2026-01-01T00:00:00.000Z'),
};

function postJson(url: string, body: unknown, headers: Record<string, string>): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('Public API per-key and per-IP rate limiting', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    resetOperationLimitsForTests();
    process.env.RATE_LIMIT_CONVERSATION_CREATE_REQUESTS = '2';
    process.env.RATE_LIMIT_CONVERSATION_CREATE_IP_REQUESTS = '2';
    process.env.RATE_LIMIT_CHAT_REQUESTS = '2';
    process.env.RATE_LIMIT_PUBLIC_CHAT_IP_REQUESTS = '2';
    mockAssertDomain.mockResolvedValue(undefined);
    mockChatServiceFns.createConversation.mockResolvedValue('conv-1');
    mockChatServiceFns.getConversationForUser.mockResolvedValue({
      id: 'conv-1',
      user_id: sharedBotUser.id,
      title: 'Public chat',
      domain_slug: 'alleracweb',
      pinned: false,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    });
    mockChatServiceFns.countMessages.mockResolvedValue(0);
    mockResolveModel.mockResolvedValue({
      modelId: 'llama3.2',
      provider: 'ollama',
      source: 'domain',
      temperature: 0.7,
      maxTokens: 2048,
      fallbackModelId: null,
      localOnly: false,
      skipped: [],
    });
    mockExecChat.mockResolvedValue({ conversationId: 'conv-1', content: 'ok', events: [] });
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    resetOperationLimitsForTests();
  });

  it('isolates conversation creation rate limits per API key on a shared service account', async () => {
    mockValidate.mockImplementation(async (token: string) => ({
      ...sharedBotUser,
      apiKeyId: token === 'alr_live_keyA' ? 'key-A' : 'key-B',
    }));

    const r1 = await createConversation(postJson('http://localhost/api/v1/conversations', { title: 't1', domainSlug: 'alleracweb' }, { Authorization: 'Bearer alr_live_keyA' }));
    const r2 = await createConversation(postJson('http://localhost/api/v1/conversations', { title: 't2', domainSlug: 'alleracweb' }, { Authorization: 'Bearer alr_live_keyA' }));
    const r3 = await createConversation(postJson('http://localhost/api/v1/conversations', { title: 't3', domainSlug: 'alleracweb' }, { Authorization: 'Bearer alr_live_keyA' }));

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(429);
    expect(r3.headers.get('Retry-After')).toBeTruthy();

    const rB = await createConversation(postJson('http://localhost/api/v1/conversations', { title: 'tB', domainSlug: 'alleracweb' }, { Authorization: 'Bearer alr_live_keyB' }));
    expect(rB.status).toBe(201);
  });

  it('enforces per-IP rate limiting on conversation creation', async () => {
    process.env.RATE_LIMIT_CONVERSATION_CREATE_REQUESTS = '10';
    mockValidate.mockResolvedValue({ ...sharedBotUser, apiKeyId: 'key-shared' });

    const r1 = await createConversation(postJson('http://localhost/api/v1/conversations', { title: 't1', domainSlug: 'alleracweb' }, { Authorization: 'Bearer alr_live_s', 'cf-connecting-ip': '203.0.113.1' }));
    const r2 = await createConversation(postJson('http://localhost/api/v1/conversations', { title: 't2', domainSlug: 'alleracweb' }, { Authorization: 'Bearer alr_live_s', 'cf-connecting-ip': '203.0.113.1' }));
    const r3 = await createConversation(postJson('http://localhost/api/v1/conversations', { title: 't3', domainSlug: 'alleracweb' }, { Authorization: 'Bearer alr_live_s', 'cf-connecting-ip': '203.0.113.1' }));
    const rOtherIp = await createConversation(postJson('http://localhost/api/v1/conversations', { title: 't4', domainSlug: 'alleracweb' }, { Authorization: 'Bearer alr_live_s', 'cf-connecting-ip': '203.0.113.2' }));

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(429);
    expect(r3.headers.get('Retry-After')).toBeTruthy();
    expect(rOtherIp.status).toBe(201);
  });

  it('enforces per-key and per-IP rate limits on public message sending', async () => {
    const params = { params: Promise.resolve({ id: 'conv-1' }) };
    mockValidate.mockImplementation(async (token: string) => ({
      ...sharedBotUser,
      apiKeyId: token === 'alr_live_keyA' ? 'key-A' : 'key-B',
    }));

    // Exhaust key-A across different IPs -> key-A gets 429, key-B still succeeds.
    const m1 = await sendMessage(postJson('http://localhost/api/v1/conversations/conv-1/messages', { message: 'hi 1' }, { Authorization: 'Bearer alr_live_keyA', 'x-forwarded-for': '198.51.100.1' }), params);
    const m2 = await sendMessage(postJson('http://localhost/api/v1/conversations/conv-1/messages', { message: 'hi 2' }, { Authorization: 'Bearer alr_live_keyA', 'x-forwarded-for': '198.51.100.2' }), params);
    const m3 = await sendMessage(postJson('http://localhost/api/v1/conversations/conv-1/messages', { message: 'hi 3' }, { Authorization: 'Bearer alr_live_keyA', 'x-forwarded-for': '198.51.100.3' }), params);
    const mB1 = await sendMessage(postJson('http://localhost/api/v1/conversations/conv-1/messages', { message: 'hi B1' }, { Authorization: 'Bearer alr_live_keyB', 'x-forwarded-for': '198.51.100.9' }), params);

    expect(m1.status).toBe(201);
    expect(m2.status).toBe(201);
    expect(m3.status).toBe(429);
    expect(m3.headers.get('Retry-After')).toBeTruthy();
    expect(mB1.status).toBe(201);

    // Now exhaust a single IP on key-B with higher per-key limit -> IP gets 429.
    process.env.RATE_LIMIT_CHAT_REQUESTS = '10';
    const mB2 = await sendMessage(postJson('http://localhost/api/v1/conversations/conv-1/messages', { message: 'hi B2' }, { Authorization: 'Bearer alr_live_keyB', 'x-forwarded-for': '198.51.100.9' }), params);
    const mB3 = await sendMessage(postJson('http://localhost/api/v1/conversations/conv-1/messages', { message: 'hi B3' }, { Authorization: 'Bearer alr_live_keyB', 'x-forwarded-for': '198.51.100.9' }), params);
    expect(mB2.status).toBe(201);
    expect(mB3.status).toBe(429);
    expect(mB3.headers.get('Retry-After')).toBeTruthy();
  });
});
