/** @jest-environment node */
/**
 * V1 S3: budget fallback on the public API path (decisions D3.2 and D4),
 * behind ALLERAC_V1_BUDGET_FALLBACK_ENABLED.
 */
import { assertDomainAccess } from '@/app/lib/auth-session';
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { POST as sendMessage } from '@/app/api/v1/conversations/[id]/messages/route';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
import { SpendLimitExceededError } from '@/app/services/llm/spend-limit';
import {
  fallbackAllowedHere,
  fallbackModelId,
  isBudgetFallbackEnabled,
  monthKey,
  pauseMessage,
  resetBudgetAlertState,
  runWithBudgetContext,
  serverTimeZone,
  setBudgetMode,
  alertBudgetThreshold,
  type BudgetContext,
} from '@/app/lib/v1-budget';

type MockChatService = {
  createConversation: jest.Mock;
  getConversationForUser: jest.Mock;
  countMessages: jest.Mock;
  saveMessage: jest.Mock;
};
type DomainSettings = { get: jest.Mock };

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
    const g = globalThis as unknown as { __s3Chat?: MockChatService };
    g.__s3Chat ??= { createConversation: jest.fn(), getConversationForUser: jest.fn(), countMessages: jest.fn(), saveMessage: jest.fn() };
    return g.__s3Chat;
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
  resolveChatModel: jest.fn(async () => ({ modelId: 'configured-model', provider: 'anthropic' })),
}));

jest.mock('@/app/services/user/user-settings.service', () => ({
  UserSettingsService: jest.fn(() => ({ loadUserSettings: jest.fn(async () => ({ language: 'en' })) })),
}));

jest.mock('@/app/lib/operation-limiter', () => ({
  acquireOperationLimit: () => ({ allowed: true, headers: {}, lease: { release: jest.fn() } }),
  acquireOperationLimitAsync: async () => ({ allowed: true, headers: {}, lease: { release: jest.fn() } }),
}));

jest.mock('@/app/services/domains/domain-rate-limit-settings.service', () => {
  const g = globalThis as unknown as { __s3Settings?: DomainSettings };
  g.__s3Settings = {
    get: jest.fn(async () => ({ telegramBotToken: null, telegramChatId: null })),
    toOverride: jest.fn(() => undefined),
    usageFromSettings: jest.fn(() => ({})),
    checkAndAlert: jest.fn(async () => undefined),
  } as DomainSettings;
  return { domainRateLimitSettingsService: g.__s3Settings };
});

jest.mock('@/app/services/telegram/telegram-alert.service', () => ({ sendTelegramAlert: jest.fn(async () => undefined) }));

jest.mock('@/app/clients/db', () => ({ __esModule: true, default: { query: jest.fn() } }));

const chat = () => (globalThis as unknown as { __s3Chat: MockChatService }).__s3Chat;
const mockExecute = jest.mocked(executeChatMessage);
const originalFlag = process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED;

function request(body: unknown): Request {
  return new Request('https://unit.example/api/v1/conversations/conversation-id/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer key' },
    body: JSON.stringify(body),
  });
}
const params = { params: Promise.resolve({ id: 'conversation-id' }) };

beforeEach(() => {
  jest.clearAllMocks();
  resetBudgetAlertState();
  jest.mocked(apiKeyService.validateBearerToken).mockResolvedValue({
    id: 'bot-user', email: 'bot@example.com', name: 'bot', is_admin: false, created_at: new Date(),
  } as never);
  jest.mocked(assertDomainAccess).mockResolvedValue(undefined);
  chat().getConversationForUser.mockResolvedValue({ id: 'conversation-id', user_id: 'bot-user', domain_slug: 'openworld' });
  chat().countMessages.mockResolvedValue(2);
  mockExecute.mockResolvedValue({ conversationId: 'conversation-id', content: 'Public answer', events: [] } as never);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  if (originalFlag === undefined) delete process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED;
  else process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED = originalFlag;
  jest.restoreAllMocks();
});

describe('flag and settings', () => {
  it('is off unless exactly "true"', () => {
    expect(isBudgetFallbackEnabled({})).toBe(false);
    expect(isBudgetFallbackEnabled({ ALLERAC_V1_BUDGET_FALLBACK_ENABLED: '1' })).toBe(false);
    expect(isBudgetFallbackEnabled({ ALLERAC_V1_BUDGET_FALLBACK_ENABLED: 'true' })).toBe(true);
  });

  it('uses UTC unless the server time zone is valid', () => {
    expect(serverTimeZone({})).toBe('UTC');
    expect(serverTimeZone({ ALLERAC_SERVER_TIMEZONE: 'Europe/London' })).toBe('Europe/London');
    expect(serverTimeZone({ ALLERAC_SERVER_TIMEZONE: 'Not/AZone' })).toBe('UTC');
  });

  it('computes the month key in the server time zone', () => {
    const at = new Date('2026-12-01T02:30:00Z');
    expect(monthKey(at, 'UTC')).toBe('2026-12');
    expect(monthKey(at, 'America/Sao_Paulo')).toBe('2026-11');
  });

  it('accepts only local fallback models', () => {
    expect(fallbackModelId({})).toBeNull();
    expect(fallbackModelId({ ALLERAC_V1_FALLBACK_MODEL: 'qwen2.5:3b' })).toBe('qwen2.5:3b');
    expect(fallbackModelId({ ALLERAC_V1_FALLBACK_MODEL: 'bad model; rm' })).toBeNull();
  });

  it('localizes the pause message', () => {
    expect(pauseMessage('pt')).toContain('indisponível');
    expect(pauseMessage('pt-BR')).toContain('indisponível');
    expect(pauseMessage('xx')).toContain('temporarily unavailable');
  });
});

describe('fallback is allowed only on the public path with the flag on', () => {
  it('is not allowed outside a public request', () => {
    process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED = 'true';
    expect(fallbackAllowedHere()).toBe(false);
  });

  it('is allowed inside a public request only with the flag on', async () => {
    process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED = 'true';
    const ctx: BudgetContext = { publicPath: true, mode: 'normal' };
    expect(await runWithBudgetContext(ctx, async () => fallbackAllowedHere())).toBe(true);
    delete process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED;
    const off: BudgetContext = { publicPath: true, mode: 'normal' };
    expect(await runWithBudgetContext(off, async () => fallbackAllowedHere())).toBe(false);
  });
});

describe('public messages route with the flag off', () => {
  beforeEach(() => { delete process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED; });

  it('keeps the unchanged 201 body without meta', async () => {
    const response = await sendMessage(request({ message: 'hi' }), params);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      data: { message: { conversationId: 'conversation-id', role: 'assistant', content: 'Public answer' }, events: [] },
    });
  });

  it('still returns 429 spend_limit_exceeded at the monthly cap', async () => {
    mockExecute.mockRejectedValue(new SpendLimitExceededError('openworld', 'monthly', 10, 10));
    const response = await sendMessage(request({ message: 'hi' }), params);
    expect(response.status).toBe(429);
    expect((await response.json()).error.code).toBe('spend_limit_exceeded');
  });
});

describe('public messages route with the flag on', () => {
  beforeEach(() => { process.env.ALLERAC_V1_BUDGET_FALLBACK_ENABLED = 'true'; });

  it('adds meta.mode = normal to a normal answer', async () => {
    const response = await sendMessage(request({ message: 'hi' }), params);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      data: {
        message: { conversationId: 'conversation-id', role: 'assistant', content: 'Public answer' },
        events: [],
        meta: { mode: 'normal' },
      },
    });
  });

  it('reports meta.mode = fallback when the pipeline fell back', async () => {
    mockExecute.mockImplementation(async () => {
      setBudgetMode('fallback');
      return { conversationId: 'conversation-id', content: 'Short local answer', events: [] } as never;
    });
    const response = await sendMessage(request({ message: 'hi' }), params);
    const body = await response.json();
    expect(response.status).toBe(201);
    expect(body.data.meta).toEqual({ mode: 'fallback' });
    expect(body.data.message.content).toBe('Short local answer');
  });

  it('returns a pause-style 201 answer instead of 429 when the monthly cap is hit and no fallback answered', async () => {
    mockExecute.mockRejectedValue(new SpendLimitExceededError('openworld', 'monthly', 10, 10));
    const response = await sendMessage(request({ message: 'hi', locale: 'pt' }), params);
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.data.meta).toEqual({ mode: 'paused' });
    expect(body.data.message.content).toBe(pauseMessage('pt'));
    expect(body.data.message.conversationId).toBe('conversation-id');
    expect(chat().saveMessage).toHaveBeenCalledWith('conversation-id', 'assistant', pauseMessage('pt'));
  });

  it('still answers paused when saving the paused reply fails', async () => {
    mockExecute.mockRejectedValue(new SpendLimitExceededError('openworld', 'monthly', 10, 10));
    chat().saveMessage.mockRejectedValueOnce(new Error('db down'));
    const response = await sendMessage(request({ message: 'hi' }), params);
    expect(response.status).toBe(201);
    expect((await response.json()).data.meta).toEqual({ mode: 'paused' });
  });

  it('keeps 429 for the rolling 24-hour abuse limit', async () => {
    mockExecute.mockRejectedValue(new SpendLimitExceededError('openworld', 'daily', 5, 5));
    const response = await sendMessage(request({ message: 'hi' }), params);
    expect(response.status).toBe(429);
    expect((await response.json()).error).toMatchObject({ code: 'spend_limit_exceeded', details: { window: 'daily' } });
  });
});

describe('80% alert', () => {
  it('alerts once per domain and month between 80% and 100%', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await alertBudgetThreshold('openworld', 7, 10);
    expect(warn).not.toHaveBeenCalled();
    await alertBudgetThreshold('openworld', 8.5, 10);
    await alertBudgetThreshold('openworld', 9, 10);
    expect(warn).toHaveBeenCalledTimes(1);
    await alertBudgetThreshold('openworld', 10, 10);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
