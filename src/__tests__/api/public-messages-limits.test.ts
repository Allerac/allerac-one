/** @jest-environment node */
import { apiKeyService } from '@/app/services/api-keys/api-key.service';
import { POST as sendMessage } from '@/app/api/v1/conversations/[id]/messages/route';
import { executeChatMessage } from '@/app/services/chat/chat-execution.service';
import {
  DEFAULT_PUBLIC_CHAT_MAX_MESSAGE_LENGTH,
  detectImageFormat,
  getPublicChatMaxMessageLength,
  validateImageAttachments,
} from '@/app/services/chat/image-attachment-validation';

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

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF87_BYTES = Buffer.from('GIF87a\x01\x00', 'binary');
const GIF89_BYTES = Buffer.from('GIF89a\x01\x00', 'binary');
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from([0x56, 0x50, 0x38, 0x20]),
]);

const PNG_DATA_URI = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const JPEG_DATA_URI = `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`;
const GIF_DATA_URI = `data:image/gif;base64,${GIF89_BYTES.toString('base64')}`;
const WEBP_DATA_URI = `data:image/webp;base64,${WEBP_BYTES.toString('base64')}`;

const chatServiceMock = (globalThis as unknown as { __a4ChatService: MockChatService }).__a4ChatService;

function makeRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/v1/conversations/conv-1/messages', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-key',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

describe('image-attachment-validation helpers', () => {
  const originalMax = process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH;

  afterEach(() => {
    if (originalMax === undefined) delete process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH;
    else process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH = originalMax;
  });

  it('detects PNG, JPEG, GIF87a/GIF89a, and WebP magic bytes', () => {
    expect(detectImageFormat(PNG_BYTES)).toBe('png');
    expect(detectImageFormat(JPEG_BYTES)).toBe('jpeg');
    expect(detectImageFormat(GIF87_BYTES)).toBe('gif');
    expect(detectImageFormat(GIF89_BYTES)).toBe('gif');
    expect(detectImageFormat(WEBP_BYTES)).toBe('webp');
    expect(detectImageFormat(Buffer.from('not an image'))).toBeNull();
  });

  it('resolves PUBLIC_CHAT_MAX_MESSAGE_LENGTH with positive integer fallback', () => {
    delete process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH;
    expect(getPublicChatMaxMessageLength()).toBe(DEFAULT_PUBLIC_CHAT_MAX_MESSAGE_LENGTH);

    process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH = '4096';
    expect(getPublicChatMaxMessageLength()).toBe(4096);

    process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH = '0';
    expect(getPublicChatMaxMessageLength()).toBe(DEFAULT_PUBLIC_CHAT_MAX_MESSAGE_LENGTH);

    process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH = '-50';
    expect(getPublicChatMaxMessageLength()).toBe(DEFAULT_PUBLIC_CHAT_MAX_MESSAGE_LENGTH);

    process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH = '1200abc';
    expect(getPublicChatMaxMessageLength()).toBe(DEFAULT_PUBLIC_CHAT_MAX_MESSAGE_LENGTH);
  });

  it('rejects mismatched MIME types and unknown formats', () => {
    expect(validateImageAttachments([{ url: PNG_DATA_URI }])).toEqual({ ok: true });
    expect(validateImageAttachments([{ url: JPEG_DATA_URI }])).toEqual({ ok: true });
    expect(validateImageAttachments([{ url: GIF_DATA_URI }])).toEqual({ ok: true });
    expect(validateImageAttachments([{ url: WEBP_DATA_URI }])).toEqual({ ok: true });

    const mismatch = validateImageAttachments([
      { url: `data:image/jpeg;base64,${PNG_BYTES.toString('base64')}` },
    ]);
    expect(mismatch.ok).toBe(false);

    const svg = validateImageAttachments([
      { url: `data:image/svg+xml;base64,${Buffer.from('<svg></svg>').toString('base64')}` },
    ]);
    expect(svg.ok).toBe(false);
  });
});

describe('POST /api/v1/conversations/[id]/messages size and attachment limits', () => {
  const originalMax = process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH;
    (apiKeyService.validateBearerToken as jest.Mock).mockResolvedValue({
      id: 'user-1',
      email: 'bot@allerac.local',
      name: 'Bot',
      isAdmin: false,
      apiKeyId: 'key-1',
    });
    chatServiceMock.countMessages.mockResolvedValue(0);
    (executeChatMessage as jest.Mock).mockResolvedValue({
      messageId: 'msg-1',
      content: 'ok',
    });
  });

  afterEach(() => {
    if (originalMax === undefined) delete process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH;
    else process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH = originalMax;
  });

  it('rejects public-domain messages exceeding the default 8,000-char cap with 400 invalid_request', async () => {
    chatServiceMock.getConversationForUser.mockResolvedValue({ id: 'conv-1', domain_slug: 'alleracweb' });

    const res = await sendMessage(
      makeRequest({ message: 'a'.repeat(8_001) }),
      { params: Promise.resolve({ id: 'conv-1' }) },
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('invalid_request');
    expect(executeChatMessage).not.toHaveBeenCalled();
  });

  it('respects PUBLIC_CHAT_MAX_MESSAGE_LENGTH override on public domains', async () => {
    process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH = '50';
    chatServiceMock.getConversationForUser.mockResolvedValue({ id: 'conv-1', domain_slug: 'openworld' });

    const tooLong = await sendMessage(
      makeRequest({ message: 'a'.repeat(51) }),
      { params: Promise.resolve({ id: 'conv-1' }) },
    );
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).error.code).toBe('invalid_request');

    const okRes = await sendMessage(
      makeRequest({ message: 'a'.repeat(50) }),
      { params: Promise.resolve({ id: 'conv-1' }) },
    );
    expect(okRes.status).toBe(201);
  });

  it('allows messages longer than 8,000 chars on non-public domains', async () => {
    chatServiceMock.getConversationForUser.mockResolvedValue({ id: 'conv-1', domain_slug: 'chat' });

    const res = await sendMessage(
      makeRequest({ message: 'a'.repeat(12_000) }),
      { params: Promise.resolve({ id: 'conv-1' }) },
    );

    expect(res.status).toBe(201);
    expect(executeChatMessage).toHaveBeenCalled();
  });

  it('rejects image attachments on public domains with 400 invalid_request', async () => {
    chatServiceMock.getConversationForUser.mockResolvedValue({ id: 'conv-1', domain_slug: 'alleracweb' });

    const res = await sendMessage(
      makeRequest({ message: 'hello', imageAttachments: [{ url: PNG_DATA_URI }] }),
      { params: Promise.resolve({ id: 'conv-1' }) },
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('invalid_request');
    expect(body.error.message).toMatch(/Attachments are not supported on public domains/i);
    expect(executeChatMessage).not.toHaveBeenCalled();
  });

  it('accepts valid magic-byte images on non-public domains', async () => {
    chatServiceMock.getConversationForUser.mockResolvedValue({ id: 'conv-1', domain_slug: 'chat' });

    for (const url of [PNG_DATA_URI, JPEG_DATA_URI, GIF_DATA_URI, WEBP_DATA_URI]) {
      const res = await sendMessage(
        makeRequest({ message: 'check this', imageAttachments: [{ url }] }),
        { params: Promise.resolve({ id: 'conv-1' }) },
      );
      expect(res.status).toBe(201);
    }
  });

  it('rejects invalid or mismatched magic-byte images on non-public domains with 400 invalid_request', async () => {
    chatServiceMock.getConversationForUser.mockResolvedValue({ id: 'conv-1', domain_slug: 'chat' });

    const invalidRes = await sendMessage(
      makeRequest({
        message: 'bad bytes',
        imageAttachments: [{ url: `data:image/png;base64,${Buffer.from('not-a-png').toString('base64')}` }],
      }),
      { params: Promise.resolve({ id: 'conv-1' }) },
    );
    expect(invalidRes.status).toBe(400);
    expect((await invalidRes.json()).error.code).toBe('invalid_request');

    const mismatchRes = await sendMessage(
      makeRequest({
        message: 'mismatched mime',
        imageAttachments: [{ url: `data:image/jpeg;base64,${PNG_BYTES.toString('base64')}` }],
      }),
      { params: Promise.resolve({ id: 'conv-1' }) },
    );
    expect(mismatchRes.status).toBe(400);
    expect((await mismatchRes.json()).error.code).toBe('invalid_request');
    expect(executeChatMessage).not.toHaveBeenCalled();
  });
});
