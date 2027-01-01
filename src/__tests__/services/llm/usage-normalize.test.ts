import {
  estimateUsage,
  messagesText,
  usageFromAnthropic,
  usageFromGeminiNative,
  usageFromOllama,
  usageFromOpenAI,
} from '@/app/services/llm/usage-normalize';

describe('usage normalization', () => {
  test('OpenAI usage keeps cached and reasoning tokens as parts of the totals', () => {
    expect(usageFromOpenAI({
      prompt_tokens: 1000,
      completion_tokens: 300,
      prompt_tokens_details: { cached_tokens: 400 },
      completion_tokens_details: { reasoning_tokens: 120 },
    })).toEqual({
      promptTokens: 1000,
      completionTokens: 300,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      reasoningTokens: 120,
      estimated: false,
    });
  });

  test('Anthropic input_tokens excludes cache tokens, so they are added back', () => {
    expect(usageFromAnthropic({
      input_tokens: 100,
      cache_creation_input_tokens: 2000,
      cache_read_input_tokens: 5000,
      output_tokens: 250,
    })).toEqual({
      promptTokens: 7100,
      completionTokens: 250,
      cacheReadTokens: 5000,
      cacheWriteTokens: 2000,
      reasoningTokens: 0,
      estimated: false,
    });
  });

  test('Ollama final chunk counts', () => {
    expect(usageFromOllama({ done: true, prompt_eval_count: 42, eval_count: 7 })).toMatchObject({
      promptTokens: 42,
      completionTokens: 7,
      estimated: false,
    });
  });

  test('Gemini native usage counts thinking tokens as output', () => {
    expect(usageFromGeminiNative({
      promptTokenCount: 500,
      candidatesTokenCount: 1290,
      thoughtsTokenCount: 10,
      cachedContentTokenCount: 100,
    })).toMatchObject({
      promptTokens: 500,
      completionTokens: 1300,
      cacheReadTokens: 100,
      reasoningTokens: 10,
    });
  });

  test('missing or empty usage is null, so callers can estimate instead', () => {
    expect(usageFromOpenAI(undefined)).toBeNull();
    expect(usageFromOpenAI({ prompt_tokens: 0, completion_tokens: 0 })).toBeNull();
    expect(usageFromAnthropic(null)).toBeNull();
    expect(usageFromOllama({ done: true })).toBeNull();
  });

  test('estimates about four characters per token and marks it', () => {
    const text = messagesText([
      { content: 'abcd'.repeat(10) },
      { content: [{ type: 'text', text: 'abcd'.repeat(5) }, { type: 'image_url' }] },
    ]);
    expect(estimateUsage(text, 'abcdabcd')).toMatchObject({
      promptTokens: 16,
      completionTokens: 2,
      estimated: true,
    });
  });
});
