/** @jest-environment node */
import { assertDomainAccess } from '@/app/lib/auth-session';
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { POST as sendMessage } from '@/app/api/v1/conversations/[id]/messages/route';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
import { resolveChatModel } from '@/app/services/llm/chat-model-resolver';
import { assertWithinSpendLimit, SpendLimitExceededError } from '@/app/services/llm/spend-limit';
import {
  PiinoUnavailableError,
  pseudonymizeText,
  REDACTION_UNAVAILABLE_PLACEHOLDER,
} from '@/app/services/privacy/piino-client';

type MockChatService = {
  getConversationForUser: jest.Mock;
  countMessages: jest.Mock;
  saveMessage: jest.Mock;
};

jest.mock('@/app/lib/auth-session', () => ({
  UnauthorizedError: class extends Error {},
  ForbiddenError: class extends Error {},
  requireCurrentUser: jest.fn(),
  assertDomainAccess: jest.fn(),
}));

jest.mock('@/app/services/api-keys/api-key.service', () => ({
  ApiKeyMissingScopeError: class extends Error {},
  apiKeyService: { validateBearerToken: jest.fn() },
}));

jest.mock('next/headers', () => ({
  cookies: jest.fn(async () => ({ get: jest.fn(() => undefined) })),
}));

jest.mock('@/app/services/database/chat.service', () => ({
  ChatService: jest.fn(() => {
    const g = globalThis as unknown as { __piinoChat?: MockChatService };
    g.__piinoChat ??= {
      getConversationForUser: jest.fn(),
      countMessages: jest.fn(),
      saveMessage: jest.fn(),
    };
    return g.__piinoChat;
  }),
}));

jest.mock('@/app/services/chat/chat-execution.service', () => ({
  ChatConversationNotFoundError: class extends Error {},
  ChatMessagePersistenceError: class extends Error {},
  executeChatMessage: jest.fn(),
}));

jest.mock('@/app/services/chat/chat-runtime-context', () => ({
  ChatProviderConfigurationError: class extends Error {},
}));

jest.mock('@/app/services/llm/chat-model-resolver', () => ({
  NoChatModelError: class extends Error {},
  findModel: jest.fn(() => undefined),
  resolveChatModel: jest.fn(async () => ({ modelId: 'claude-sonnet-4-20250514', provider: 'anthropic' })),
}));

jest.mock('@/app/services/user/user-settings.service', () => ({
  UserSettingsService: jest.fn(() => ({ loadUserSettings: jest.fn(async () => ({ language: 'en' })) })),
}));

jest.mock('@/app/lib/operation-limiter', () => ({
  acquireOperationLimit: () => ({ allowed: true, headers: {}, lease: { release: jest.fn() } }),
  acquireOperationLimitAsync: async () => ({ allowed: true, headers: {}, lease: { release: jest.fn() } }),
}));

jest.mock('@/app/services/domains/domain-rate-limit-settings.service', () => ({
  domainRateLimitSettingsService: {
    get: jest.fn(async () => ({})),
    toOverride: jest.fn(() => undefined),
    usageFromSettings: jest.fn(() => ({})),
    checkAndAlert: jest.fn(async () => undefined),
  },
}));

jest.mock('@/app/services/llm/spend-limit', () => {
  const actual = jest.requireActual('@/app/services/llm/spend-limit');
  return {
    ...actual,
    assertWithinSpendLimit: jest.fn(async () => undefined),
  };
});

jest.mock('@/app/services/telegram/telegram-alert.service', () => ({
  sendTelegramAlert: jest.fn(async () => undefined),
}));

jest.mock('@/app/services/privacy/piino-client', () => {
  const actual = jest.requireActual('@/app/services/privacy/piino-client');
  return {
    ...actual,
    pseudonymizeText: jest.fn(),
  };
});

const chat = () => (globalThis as unknown as { __piinoChat: MockChatService }).__piinoChat;
const mockExecute = jest.mocked(executeChatMessage);
const mockResolveModel = jest.mocked(resolveChatModel);
const mockPseudonymize = jest.mocked(pseudonymizeText);
const mockAssertWithinSpendLimit = jest.mocked(assertWithinSpendLimit);

const originalPiinoFlag = process.env.ALLERAC_V1_PIINO_ENABLED;
const originalBudgetFlag = process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED;
const originalFallbackModel = process.env.ALLERAC_V1_FALLBACK_MODEL;

function makeRequest(body: unknown): Request {
  return new Request('https://unit.example/api/v1/conversations/conv-piino-1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer public-key' },
    body: JSON.stringify(body),
  });
}

const routeContext = { params: Promise.resolve({ id: 'conv-piino-1' }) };

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.ALLERAC_V1_PIINO_ENABLED;
  delete process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED;
  delete process.env.ALLERAC_V1_FALLBACK_MODEL;

  jest.mocked(apiKeyService.validateBearerToken).mockResolvedValue({
    id: 'bot-user',
    email: 'bot@example.com',
    name: 'bot',
    isAdmin: false,
  } as never);
  jest.mocked(assertDomainAccess).mockResolvedValue(undefined);
  chat().getConversationForUser.mockResolvedValue({
    id: 'conv-piino-1',
    user_id: 'bot-user',
    domain_slug: 'openworld',
  });
  chat().countMessages.mockResolvedValue(0);
  mockResolveModel.mockResolvedValue({
    modelId: 'claude-sonnet-4-20250514',
    provider: 'anthropic',
    source: 'domain',
    temperature: 0.7,
    maxTokens: 2000,
    fallbackModelId: null,
    localOnly: false,
    skipped: [],
  });
  mockAssertWithinSpendLimit.mockResolvedValue(undefined);
  mockExecute.mockResolvedValue({
    conversationId: 'conv-piino-1',
    content: 'Safe assistant reply',
    events: [],
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  if (originalPiinoFlag === undefined) delete process.env.ALLERAC_V1_PIINO_ENABLED;
  else process.env.ALLERAC_V1_PIINO_ENABLED = originalPiinoFlag;
  if (originalBudgetFlag === undefined) delete process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED;
  else process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED = originalBudgetFlag;
  if (originalFallbackModel === undefined) delete process.env.ALLERAC_V1_FALLBACK_MODEL;
  else process.env.ALLERAC_V1_FALLBACK_MODEL = originalFallbackModel;
  jest.restoreAllMocks();
});

describe('POST /api/v1/conversations/[id]/messages — PIIno integration', () => {
  it('does not call PIIno when ALLERAC_V1_PIINO_ENABLED is off', async () => {
    const res = await sendMessage(
      makeRequest({ message: 'My name is Maria Silva and my email is maria@example.com' }),
      routeContext,
    );

    expect(res.status).toBe(201);
    expect(mockPseudonymize).not.toHaveBeenCalled();
    expect(mockExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'My name is Maria Silva and my email is maria@example.com',
      }),
    );
    expect(mockExecute.mock.calls[0][0].persistedMessage).toBeUndefined();
  });

  it('masks public-domain user messages before external LLM and persists masked text when flag is on', async () => {
    process.env.ALLERAC_V1_PIINO_ENABLED = 'true';
    mockPseudonymize.mockResolvedValue({
      text: 'My name is [PERSON_1] and my email is [EMAIL_1]',
    });

    const res = await sendMessage(
      makeRequest({ message: 'My name is Maria Silva and my email is maria@example.com' }),
      routeContext,
    );

    expect(res.status).toBe(201);
    expect(mockPseudonymize).toHaveBeenCalledWith({
      text: 'My name is Maria Silva and my email is maria@example.com',
      mappingId: 'conv-piino-1',
      maskOrganizations: false,
    });
    expect(mockExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'My name is [PERSON_1] and my email is [EMAIL_1]',
        persistedMessage: 'My name is [PERSON_1] and my email is [EMAIL_1]',
        provider: 'anthropic',
      }),
    );
  });

  it('fails closed with 503 for public-domain external LLM when PIIno fails or is unconfigured', async () => {
    process.env.ALLERAC_V1_PIINO_ENABLED = 'true';
    mockPseudonymize.mockRejectedValue(
      new PiinoUnavailableError('PIIno service is not configured', { code: 'unconfigured' }),
    );

    const res = await sendMessage(
      makeRequest({ message: 'My CPF is 123.456.789-00' }),
      routeContext,
    );

    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('30');
    expect(await res.json()).toEqual({
      error: 'service_unavailable',
      message: 'Privacy protection service is temporarily unavailable. Please try again shortly.',
    });
    expect(mockExecute).not.toHaveBeenCalled();
    expect(chat().saveMessage).not.toHaveBeenCalled();
  });

  it('forwards a bounded PIIno Retry-After value on the external-LLM 503', async () => {
    process.env.ALLERAC_V1_PIINO_ENABLED = 'true';
    mockPseudonymize.mockRejectedValue(
      new PiinoUnavailableError('PIIno service returned HTTP 429', {
        code: 'http_error',
        status: 429,
        retryAfter: '12',
      }),
    );

    const res = await sendMessage(
      makeRequest({ message: 'My CPF is 123.456.789-00' }),
      routeContext,
    );

    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('12');
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('masks public-domain user messages for local Ollama when PIIno succeeds', async () => {
    process.env.ALLERAC_V1_PIINO_ENABLED = 'true';
    mockResolveModel.mockResolvedValue({
      modelId: 'llama3.2:latest',
      provider: 'ollama',
      source: 'domain',
      temperature: 0.7,
      maxTokens: 2000,
      fallbackModelId: null,
      localOnly: false,
      skipped: [],
    });
    mockPseudonymize.mockResolvedValue({
      text: 'My name is [PERSON_1]',
    });

    const res = await sendMessage(
      makeRequest({ message: 'My name is Maria Silva' }),
      routeContext,
    );

    expect(res.status).toBe(201);
    expect(mockPseudonymize).toHaveBeenCalledWith({
      text: 'My name is Maria Silva',
      mappingId: 'conv-piino-1',
      maskOrganizations: false,
    });
    expect(mockExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'ollama',
        message: 'My name is [PERSON_1]',
        persistedMessage: 'My name is [PERSON_1]',
      }),
    );
  });

  it('continues with local Ollama and persists [REDACTION_UNAVAILABLE] when PIIno fails', async () => {
    process.env.ALLERAC_V1_PIINO_ENABLED = 'true';
    mockResolveModel.mockResolvedValue({
      modelId: 'llama3.2:latest',
      provider: 'ollama',
      source: 'domain',
      temperature: 0.7,
      maxTokens: 2000,
      fallbackModelId: null,
      localOnly: false,
      skipped: [],
    });
    mockPseudonymize.mockRejectedValue(
      new PiinoUnavailableError('PIIno service returned HTTP 503', { code: 'http_error', status: 503 }),
    );

    const res = await sendMessage(
      makeRequest({ message: 'My name is Maria Silva' }),
      routeContext,
    );

    expect(res.status).toBe(201);
    expect(mockPseudonymize).toHaveBeenCalledTimes(1);
    expect(mockExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'ollama',
        message: 'My name is Maria Silva',
        persistedMessage: REDACTION_UNAVAILABLE_PLACEHOLDER,
      }),
    );
  });

  it('routes to local Ollama with [REDACTION_UNAVAILABLE] when budget fallback is active and PIIno fails', async () => {
    process.env.ALLERAC_V1_PIINO_ENABLED = 'true';
    process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED = 'true';
    process.env.ALLERAC_V1_FALLBACK_MODEL = 'qwen2.5:3b';
    mockPseudonymize.mockRejectedValue(
      new PiinoUnavailableError('PIIno request timed out after 5000ms', { code: 'timeout' }),
    );
    mockAssertWithinSpendLimit.mockRejectedValue(
      new SpendLimitExceededError('openworld', 'monthly', 15, 10),
    );

    const res = await sendMessage(
      makeRequest({ message: 'My name is Maria Silva' }),
      routeContext,
    );

    expect(res.status).toBe(201);
    expect(mockExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'ollama',
        modelId: 'qwen2.5:3b',
        message: 'My name is Maria Silva',
        persistedMessage: REDACTION_UNAVAILABLE_PLACEHOLDER,
      }),
    );
  });

  it('does not force PIIno on non-public domains even when the flag is on', async () => {
    process.env.ALLERAC_V1_PIINO_ENABLED = 'true';
    chat().getConversationForUser.mockResolvedValue({
      id: 'conv-piino-1',
      user_id: 'bot-user',
      domain_slug: 'general',
    });

    const res = await sendMessage(
      makeRequest({ message: 'Private admin conversation with Maria Silva' }),
      routeContext,
    );

    expect(res.status).toBe(201);
    expect(mockPseudonymize).not.toHaveBeenCalled();
    expect(mockExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: 'general',
        message: 'Private admin conversation with Maria Silva',
      }),
    );
    expect(mockExecute.mock.calls[0][0].persistedMessage).toBeUndefined();
  });
});
