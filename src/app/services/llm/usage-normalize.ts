// Provider usage payloads → one shape. Pure functions, no I/O.
//
// promptTokens is the TOTAL input, cache reads and writes included; the cache
// counts are partitions of it (the convention @pydantic/genai-prices expects).
// completionTokens includes reasoning tokens, which every provider bills as
// output.

export type LLMPurpose =
  | 'chat'          // a reply to a person (web, API, Telegram)
  | 'agent'         // background agent runs
  | 'job'           // scheduled jobs
  | 'orchestrator'  // planning and merging multi-agent work
  | 'summary'       // conversation segment summaries
  | 'memory'        // long-term memory summaries
  | 'distill'       // standing-instruction distillation
  | 'social'        // Instagram captions and DM replies
  | 'eval'          // skill evaluation
  | 'benchmark'     // model benchmarks
  | 'image'         // image editing
  | 'embedding';    // RAG embeddings

export interface NormalizedUsage {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** True when the provider reported nothing and the counts were estimated from text length. */
  estimated: boolean;
}

/** A provider's usage object, read field by field: none of its fields is trusted to be there. */
type RawUsage = Record<string, unknown> & {
  prompt_tokens_details?: { cached_tokens?: unknown } | null;
  completion_tokens_details?: { reasoning_tokens?: unknown } | null;
};

function asUsage(value: unknown): RawUsage | null {
  return value && typeof value === 'object' ? value as RawUsage : null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** OpenAI-compatible `usage` (OpenAI, Gemini's OpenAI endpoint, GitHub Models). */
export function usageFromOpenAI(raw: unknown): NormalizedUsage | null {
  const usage = asUsage(raw);
  if (!usage) return null;
  const promptTokens = count(usage.prompt_tokens);
  const completionTokens = count(usage.completion_tokens);
  if (promptTokens === 0 && completionTokens === 0) return null;
  return {
    promptTokens,
    completionTokens,
    cacheReadTokens: Math.min(count(usage.prompt_tokens_details?.cached_tokens), promptTokens),
    cacheWriteTokens: 0,
    reasoningTokens: count(usage.completion_tokens_details?.reasoning_tokens),
    estimated: false,
  };
}

/**
 * Anthropic `usage`. Its input_tokens EXCLUDES cache reads and writes, so they
 * are added back to get the total input.
 */
export function usageFromAnthropic(raw: unknown): NormalizedUsage | null {
  const usage = asUsage(raw);
  if (!usage) return null;
  const uncached = count(usage.input_tokens);
  const cacheWriteTokens = count(usage.cache_creation_input_tokens);
  const cacheReadTokens = count(usage.cache_read_input_tokens);
  const completionTokens = count(usage.output_tokens);
  const promptTokens = uncached + cacheWriteTokens + cacheReadTokens;
  if (promptTokens === 0 && completionTokens === 0) return null;
  return {
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: 0,
    estimated: false,
  };
}

/** Ollama's final chunk (`done: true`). */
export function usageFromOllama(raw: unknown): NormalizedUsage | null {
  const final = asUsage(raw);
  if (!final) return null;
  const promptTokens = count(final.prompt_eval_count);
  const completionTokens = count(final.eval_count);
  if (promptTokens === 0 && completionTokens === 0) return null;
  return { promptTokens, completionTokens, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, estimated: false };
}

/** Gemini native `usageMetadata` (generateContent). */
export function usageFromGeminiNative(raw: unknown): NormalizedUsage | null {
  const usageMetadata = asUsage(raw);
  if (!usageMetadata) return null;
  const promptTokens = count(usageMetadata.promptTokenCount);
  const reasoningTokens = count(usageMetadata.thoughtsTokenCount);
  const completionTokens = count(usageMetadata.candidatesTokenCount) + reasoningTokens;
  if (promptTokens === 0 && completionTokens === 0) return null;
  return {
    promptTokens,
    completionTokens,
    cacheReadTokens: Math.min(count(usageMetadata.cachedContentTokenCount), promptTokens),
    cacheWriteTokens: 0,
    reasoningTokens,
    estimated: false,
  };
}

/** Rough token count (~4 characters per token) for when a provider reports none. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function messagesText(messages: Array<{ content: unknown }>): string {
  return messages.map(message => {
    if (typeof message.content === 'string') return message.content;
    if (Array.isArray(message.content)) {
      return message.content
        .map((part: { text?: unknown } | null) => (typeof part?.text === 'string' ? part.text : ''))
        .join('\n');
    }
    return '';
  }).join('\n');
}

export function estimateUsage(inputText: string, outputText: string): NormalizedUsage {
  return {
    promptTokens: estimateTokens(inputText),
    completionTokens: estimateTokens(outputText),
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    estimated: true,
  };
}
