const mockCreate = jest.fn();
const mockStream = jest.fn();
jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    messages: { create: mockCreate, stream: mockStream },
  })),
}));

const logApiCall = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app/services/infrastructure/metrics.service', () => ({
  MetricsService: jest.fn().mockImplementation(() => ({
    logApiCall: (...args: unknown[]) => logApiCall(...args),
    logTokenUsage: jest.fn().mockResolvedValue(undefined),
  })),
}));

const recordLlmUsage = jest.fn().mockResolvedValue(0);
const notifyBillingError = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app/services/llm/usage', () => ({
  ...jest.requireActual('@/app/services/llm/usage-normalize'),
  classifyBillingError: jest.requireActual('@/app/services/llm/usage').classifyBillingError,
  recordLlmUsage: (...args: unknown[]) => recordLlmUsage(...args),
  notifyBillingError: (...args: unknown[]) => notifyBillingError(...args),
}));

const assertWithinSpendLimit = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app/services/llm/spend-limit', () => ({
  ...jest.requireActual('@/app/services/llm/spend-limit'),
  assertWithinSpendLimit: (...args: unknown[]) => assertWithinSpendLimit(...args),
}));

import { LLMService } from '@/app/services/llm/llm.service';
import { SpendLimitExceededError } from '@/app/services/llm/spend-limit';

/** A response whose body yields one chunk per line (no ReadableStream in this test environment). */
function sseResponse(lines: string[]) {
  const chunks = lines.map(line => Buffer.from(`${line}\n`));
  let index = 0;
  const reader = {
    read: async () => (index < chunks.length
      ? { done: false, value: chunks[index++] }
      : { done: true, value: undefined }),
  };
  return { ok: true, status: 200, body: { getReader: () => reader } } as unknown as Response;
}

async function drain(stream: AsyncGenerator<string>): Promise<string> {
  let text = '';
  for await (const token of stream) text += token;
  return text;
}

const base = {
  model: 'gpt-4o',
  messages: [{ role: 'user', content: 'hi' }],
  purpose: 'chat' as const,
  userId: 'user-1',
  conversationId: 'conv-1',
  domain: 'openworld',
};

describe('LLMService usage accounting', () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  test('an OpenAI stream asks for usage and records it with its attribution', async () => {
    fetchMock.mockResolvedValue(sseResponse([
      'data: {"choices":[{"delta":{"content":"Hel"}}]}',
      'data: {"choices":[{"delta":{"content":"lo"}}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":4}}}',
      'data: [DONE]',
    ]));
    const service = new LLMService('openai', 'https://api.example/v1', { openaiToken: 'k' });

    await expect(drain(service.streamChatCompletion(base))).resolves.toBe('Hello');

    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.stream_options).toEqual({ include_usage: true });
    expect(sent).not.toHaveProperty('purpose');
    expect(sent).not.toHaveProperty('domain');
    expect(assertWithinSpendLimit).toHaveBeenCalledWith('openworld', 'openai');
    expect(recordLlmUsage).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'openai',
      model: 'gpt-4o',
      usage: expect.objectContaining({ promptTokens: 12, completionTokens: 3, cacheReadTokens: 4, estimated: false }),
      attribution: { purpose: 'chat', userId: 'user-1', conversationId: 'conv-1', domain: 'openworld' },
    }));
  });

  test('a stream without usage is estimated from the text', async () => {
    fetchMock.mockResolvedValue(sseResponse([
      'data: {"choices":[{"delta":{"content":"abcdefgh"}}]}',
      'data: [DONE]',
    ]));
    const service = new LLMService('github', 'https://gh.example', { githubToken: 'k' });
    await drain(service.streamChatCompletion(base));
    expect(recordLlmUsage).toHaveBeenCalledWith(expect.objectContaining({
      usage: expect.objectContaining({ completionTokens: 2, estimated: true }),
    }));
  });

  test('an Anthropic stream records input from message_start and output from message_delta', async () => {
    mockStream.mockReturnValue((async function* () {
      yield { type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 100, output_tokens: 1 } } };
      yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Oi' } };
      yield { type: 'message_delta', usage: { output_tokens: 9 } };
    })());
    const service = new LLMService('anthropic', 'https://api.anthropic.com', { anthropicToken: 'k' });

    await expect(drain(service.streamChatCompletion({ ...base, model: 'claude-sonnet-4-6' }))).resolves.toBe('Oi');
    expect(recordLlmUsage).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'anthropic',
      usage: expect.objectContaining({ promptTokens: 120, cacheReadTokens: 100, completionTokens: 9 }),
    }));
  });

  test('a non-streamed Anthropic call now records its tokens', async () => {
    mockCreate.mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 30, output_tokens: 5 },
    });
    const service = new LLMService('anthropic', 'https://api.anthropic.com', { anthropicToken: 'k' });
    const response = await service.chatCompletion({ ...base, model: 'claude-haiku-4-5-20251001' });
    expect(response.usage).toEqual({ prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 });
    expect(recordLlmUsage).toHaveBeenCalledWith(expect.objectContaining({
      usage: expect.objectContaining({ promptTokens: 30, completionTokens: 5 }),
    }));
  });

  test('an Ollama stream records the counts of its final chunk', async () => {
    // jsdom lacks AbortSignal.timeout, which the Ollama call uses.
    const signalCtor = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal };
    if (typeof signalCtor.timeout !== 'function') {
      signalCtor.timeout = () => new AbortController().signal;
    }
    fetchMock.mockResolvedValue(sseResponse([
      '{"message":{"content":"local"},"done":false}',
      '{"done":true,"prompt_eval_count":8,"eval_count":2}',
    ]));
    const service = new LLMService('ollama', 'http://ollama:11434');
    await drain(service.streamChatCompletion({ ...base, model: 'qwen2.5:3b' }));
    expect(recordLlmUsage).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'ollama',
      usage: expect.objectContaining({ promptTokens: 8, completionTokens: 2, estimated: false }),
    }));
  });

  test('a domain over its spend cap stops the call before it reaches the provider', async () => {
    assertWithinSpendLimit.mockRejectedValueOnce(new SpendLimitExceededError('openworld', 'daily', 5, 5));
    const service = new LLMService('openai', 'https://api.example/v1', { openaiToken: 'k' });
    await expect(service.chatCompletion(base)).rejects.toBeInstanceOf(SpendLimitExceededError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('used-up OpenAI credits are logged as such and alerted', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota.' } }),
    });
    const service = new LLMService('openai', 'https://api.example/v1', { openaiToken: 'k' });
    await expect(service.chatCompletion(base)).rejects.toThrow('exceeded your current quota');
    expect(logApiCall).toHaveBeenCalledWith(expect.objectContaining({ error_type: 'CreditExhaustedError' }));
    expect(notifyBillingError).toHaveBeenCalledWith('openai', 'credit_exhausted', 'openworld');
    expect(recordLlmUsage).not.toHaveBeenCalled();
  });
});
