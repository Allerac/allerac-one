// LLM Service with automatic metrics tracking
// Supports GitHub Models, Ollama, Gemini, Anthropic, and OpenAI providers
import { MetricsService } from '@/app/services/infrastructure/metrics.service';
import Anthropic from '@anthropic-ai/sdk';
import {
  classifyBillingError,
  estimateUsage,
  messagesText,
  notifyBillingError,
  recordLlmUsage,
  usageFromAnthropic,
  usageFromOllama,
  usageFromOpenAI,
  type LLMPurpose,
  type NormalizedUsage,
} from './usage';
import { assertWithinSpendLimit } from './spend-limit';
import { providerBaseUrl } from './provider-credentials';

const metricsService = new MetricsService();

export interface MessageContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: {
    url: string;
  };
}

export interface LLMRequest {
  model: string;
  messages: Array<{
    role: string;
    content: string | MessageContentPart[];
    tool_call_id?: string;
    tool_calls?: any;
  }>;
  temperature?: number;
  max_tokens?: number;
  tools?: any[];
  tool_choice?: string | { type: string; function: { name: string } };
  /** What the call is for; recorded with its tokens and cost. Never sent to the provider. */
  purpose: LLMPurpose;
  userId?: string;
  conversationId?: string;
  /** Domain the call serves: attributes its cost and applies the domain's spend caps. */
  domain?: string | null;
}

/** The request without our own fields, as sent to a provider. */
function toApiRequest(request: LLMRequest) {
  const { userId: _u, conversationId: _c, purpose: _p, domain: _d, ...apiRequest } = request;
  return apiRequest;
}

/** Filled by a provider's stream while it runs, read when it ends. */
/** An error that may carry the provider's HTTP status. */
type StatusError = Error & { status?: number };

interface StreamTracker {
  usage: NormalizedUsage | null;
  status?: number;
  errorCode?: string | null;
}

/** Builds the error for a failed streaming response, keeping the old message format. */
async function streamHttpError(response: Response, tracker: StreamTracker): Promise<Error> {
  const text = await response.text();
  tracker.status = response.status;
  try {
    tracker.errorCode = JSON.parse(text)?.error?.code ?? null;
  } catch { /* not JSON */ }
  return new Error(text || response.statusText);
}

export interface LLMResponse {
  choices: Array<{
    message: {
      role: string;
      content: string;
      tool_calls?: any[];
    };
    finish_reason: string;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  model: string;
}

type LLMProvider = 'github' | 'ollama' | 'gemini' | 'anthropic' | 'openai';

// Converts OpenAI-format messages to Anthropic MessageParam format.
// Key differences:
//   - role:'tool' → role:'user' with content:[{type:'tool_result',...}]
//   - role:'assistant' + tool_calls → content:[{type:'tool_use',...}]
//   - Consecutive tool_result blocks are grouped into one user message
//   - content image_url parts → Anthropic image blocks
function inferImageMediaType(base64Data: string): string | null {
  const normalized = base64Data.replace(/\s/g, '');
  if (normalized.startsWith('iVBORw0KGgo')) return 'image/png';
  if (normalized.startsWith('/9j/')) return 'image/jpeg';
  if (normalized.startsWith('R0lGOD')) return 'image/gif';

  try {
    const header = Buffer.from(normalized.slice(0, 32), 'base64');
    if (header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP') {
      return 'image/webp';
    }
  } catch {
    return null;
  }

  return null;
}

function convertImageUrlToAnthropicSource(url: string): any {
  const dataUriMatch = url.match(/^data:([^;,]+);base64,(.+)$/);
  if (dataUriMatch) {
    const inferredMediaType = inferImageMediaType(dataUriMatch[2]);
    return {
      type: 'base64',
      media_type: inferredMediaType || dataUriMatch[1],
      data: dataUriMatch[2],
    };
  }

  return {
    type: 'url',
    url,
  };
}

function convertContentToAnthropicContent(content: string | MessageContentPart[]): string | any[] {
  if (typeof content === 'string') return content;

  return content.flatMap(part => {
    if (part.type === 'text') {
      return part.text ? [{ type: 'text', text: part.text }] : [];
    }

    if (part.type === 'image_url' && part.image_url?.url) {
      return [{
        type: 'image',
        source: convertImageUrlToAnthropicSource(part.image_url.url),
      }];
    }

    return [];
  });
}

function convertToAnthropicMessages(
  messages: LLMRequest['messages']
): Anthropic.MessageParam[] {
  const result: Anthropic.MessageParam[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') continue;

    if (msg.role === 'tool') {
      const block: Anthropic.ToolResultBlockParam = {
        type: 'tool_result',
        tool_use_id: msg.tool_call_id!,
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
      };
      const last = result[result.length - 1];
      if (last?.role === 'user' && Array.isArray(last.content)) {
        (last.content as any[]).push(block);
      } else {
        result.push({ role: 'user', content: [block] });
      }
      continue;
    }

    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      const content: any[] = [];
      if (msg.content && typeof msg.content === 'string' && msg.content.trim()) {
        content.push({ type: 'text', text: msg.content });
      }
      for (const tc of msg.tool_calls) {
        let input: any = {};
        try {
          input = typeof tc.function.arguments === 'string'
            ? JSON.parse(tc.function.arguments)
            : (tc.function.arguments ?? {});
        } catch { /* keep {} */ }
        content.push({
          type: 'tool_use',
          id: tc.id || `toolu_${tc.function.name}_${Date.now()}`,
          name: tc.function.name,
          input,
        });
      }
      result.push({ role: 'assistant', content });
      continue;
    }

    result.push({
      role: msg.role as 'user' | 'assistant',
      content: convertContentToAnthropicContent(msg.content) as any,
    });
  }

  return result;
}

/** An LLMService for one provider and one API key, at the provider's server address. */
export function llmServiceForKey(provider: LLMProvider, apiKey: string): LLMService {
  return new LLMService(provider, providerBaseUrl(provider), {
    githubToken: provider === 'github' ? apiKey : undefined,
    geminiToken: provider === 'gemini' ? apiKey : undefined,
    anthropicToken: provider === 'anthropic' ? apiKey : undefined,
    openaiToken: provider === 'openai' ? apiKey : undefined,
  });
}

export class LLMService {
  private provider: LLMProvider;
  private baseUrl: string;
  private githubToken?: string;
  private geminiToken?: string;
  private anthropicToken?: string;
  private openaiToken?: string;
  private anthropicClient?: Anthropic;

  constructor(provider: LLMProvider, baseUrl: string, config?: { githubToken?: string; geminiToken?: string; anthropicToken?: string; openaiToken?: string }) {
    this.provider = provider;
    this.baseUrl = baseUrl;
    this.githubToken = config?.githubToken;
    this.geminiToken = config?.geminiToken;
    this.anthropicToken = config?.anthropicToken;
    this.openaiToken = config?.openaiToken;

    // Initialize Anthropic client if using anthropic provider
    if (provider === 'anthropic') {
      if (!this.anthropicToken) {
        throw new Error('Anthropic API key is required for anthropic provider');
      }
      this.anthropicClient = new Anthropic({ apiKey: this.anthropicToken });
    }

    // Validate token if required
    if (provider === 'github' && !this.githubToken) {
      throw new Error('GitHub token is required for github provider');
    }
    if (provider === 'gemini' && !this.geminiToken) {
      throw new Error('Google API key is required for gemini provider');
    }
    if (provider === 'openai' && !this.openaiToken) {
      throw new Error('OpenAI API key is required for openai provider');
    }
  }

  /**
   * Call LLM API with automatic metrics tracking
   */
  async chatCompletion(request: LLMRequest): Promise<LLMResponse> {
    await assertWithinSpendLimit(request.domain, this.provider);
    if (this.provider === 'github') {
      return this.githubChatCompletion(request);
    } else if (this.provider === 'gemini') {
      return this.geminiChatCompletion(request);
    } else if (this.provider === 'anthropic') {
      return this.anthropicChatCompletion(request);
    } else if (this.provider === 'openai') {
      return this.openaiChatCompletion(request);
    } else {
      return this.ollamaChatCompletion(request);
    }
  }

  /**
   * Stream LLM response, yielding string tokens one by one.
   * Tool-detection calls stay non-streaming; use this for the final user-facing response.
   */
  async *streamChatCompletion(request: LLMRequest): AsyncGenerator<string> {
    await assertWithinSpendLimit(request.domain, this.provider);
    const startTime = Date.now();
    const tracker: StreamTracker = { usage: null };
    let output = '';
    let failure: StatusError | null = null;
    try {
      const tokens = this.provider === 'github'
        ? this.githubStreamChatCompletion(request, tracker)
        : this.provider === 'gemini'
          ? this.geminiStreamChatCompletion(request, tracker)
          : this.provider === 'anthropic'
            ? this.anthropicStreamChatCompletion(request, tracker)
            : this.provider === 'openai'
              ? this.openaiStreamChatCompletion(request, tracker)
              : this.ollamaStreamChatCompletion(request, tracker);
      for await (const token of tokens) {
        output += token;
        yield token;
      }
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      // Also runs when the caller stops reading early. A call that failed
      // before producing text was most likely not billed; anything else is
      // counted, estimated from the text when the provider sent no usage.
      const usage = tracker.usage
        ?? (failure && !output ? null : estimateUsage(messagesText(request.messages), output));
      await this.logMetrics(request, {
        responseTime: Date.now() - startTime,
        success: !failure,
        statusCode: failure ? (failure.status ?? tracker.status ?? 500) : 200,
        errorMessage: failure?.message,
        errorType: failure ? (failure.name || 'Error') : undefined,
        errorCode: tracker.errorCode,
        usage,
        streamed: true,
      });
    }
  }

  private async *githubStreamChatCompletion(request: LLMRequest, tracker: StreamTracker): AsyncGenerator<string> {
    const apiRequest = toApiRequest(request);
    // GitHub Models is free; its stream is not asked for usage (estimated instead).
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.githubToken}`,
      },
      body: JSON.stringify({ ...apiRequest, stream: true }),
    });

    if (!response.ok) {
      throw await streamHttpError(response, tracker);
    }

    yield* this.readOpenAIStream(response, tracker);
  }

  /** Reads an OpenAI-style SSE stream, yielding text and keeping the last usage seen. */
  private async *readOpenAIStream(response: Response, tracker: StreamTracker): AsyncGenerator<string> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data: ')) continue;
        const data = trimmed.slice(6);
        if (data === '[DONE]') return;
        try {
          const parsed = JSON.parse(data);
          // Usage arrives in the last chunk (OpenAI) or in every chunk as a
          // running total (some Gemini versions): the last one wins either way.
          if (parsed.usage) tracker.usage = usageFromOpenAI(parsed.usage) ?? tracker.usage;
          const content = parsed.choices?.[0]?.delta?.content;
          if (content) yield content;
        } catch { /* skip malformed lines */ }
      }
    }
  }

  private async *ollamaStreamChatCompletion(request: LLMRequest, tracker: StreamTracker): AsyncGenerator<string> {
    // Convert multimodal messages to text-only for Ollama (doesn't support content arrays)
    const normalizedMessages = request.messages.map(msg => {
      if (Array.isArray(msg.content)) {
        const textParts: string[] = [];
        const imageParts: string[] = [];

        for (const part of msg.content) {
          if (part.type === 'text' && part.text) {
            textParts.push(part.text);
          } else if (part.type === 'image_url' && part.image_url?.url) {
            imageParts.push(part.image_url.url);
          }
        }

        let content = textParts.join('\n');
        if (imageParts.length > 0) {
          content += `\n\n[Image URLs: ${imageParts.join(', ')}]`;
        }

        return { ...msg, content };
      }
      return msg;
    });

    const body = {
      model: request.model,
      messages: normalizedMessages,
      stream: true,
      tools: request.tools,
      options: {
        temperature: request.temperature,
        num_predict: request.max_tokens,
      },
    };

    let response = await fetch(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      // Ollama streaming can take a long time — allow up to 10 minutes
      signal: AbortSignal.timeout(600000),
    });

    // If model doesn't support tools, retry without them
    if (!response.ok && request.tools?.length) {
      const text = await response.text();
      if (text.includes('does not support tools')) {
        console.log('[Ollama] Model does not support tools, retrying without tools');
        response = await fetch(`${this.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, tools: undefined }),
          signal: AbortSignal.timeout(600000),
        });
      } else {
        tracker.status = response.status;
        throw new Error(text || response.statusText);
      }
    }

    if (!response.ok) {
      throw await streamHttpError(response, tracker);
    }

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.done) {
            tracker.usage = usageFromOllama(parsed);
            return;
          }
          const content = parsed.message?.content;
          if (content) yield content;
        } catch { /* skip malformed lines */ }
      }
    }
  }

  /**
   * Call GitHub Models API
   */
  private async githubChatCompletion(request: LLMRequest): Promise<LLMResponse> {
    const startTime = Date.now();
    let response: Response | undefined;
    let success = true;
    let statusCode = 200;
    let errorMessage: string | undefined;

    try {
      const apiRequest = toApiRequest(request);
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.githubToken}`,
        },
        body: JSON.stringify(apiRequest),
      });

      statusCode = response.status;

      if (!response.ok) {
        success = false;
        let errorData: any;
        try {
          errorData = await response.json();
          errorMessage = errorData.error?.message || errorData.message || response.statusText;
        } catch {
          errorMessage = await response.text() || response.statusText;
        }

        // Format rate limit errors with helpful information
        if (errorMessage && errorMessage.includes('Rate limit')) {
          const match = errorMessage.match(/wait (\d+) seconds/);
          if (match) {
            const waitSeconds = parseInt(match[1]);
            const hours = Math.floor(waitSeconds / 3600);
            const minutes = Math.floor((waitSeconds % 3600) / 60);
            const waitTime = hours > 0
              ? `${hours} hour${hours > 1 ? 's' : ''} and ${minutes} minute${minutes !== 1 ? 's' : ''}`
              : `${minutes} minute${minutes !== 1 ? 's' : ''}`;

            errorMessage = `⏳ **Rate Limit Exceeded for ${request.model}**\n\nYou've reached the limit of requests for this model.\n\n⏱️ Wait ${waitTime} to use this model again.`;
          } else {
            errorMessage = `⏳ **Rate Limit Exceeded for ${request.model}**\n\n${errorMessage}`;
          }
        }

        // Log error metrics
        await this.logMetrics(request, {
          responseTime: Date.now() - startTime,
          success: false,
          statusCode,
          errorMessage,
          errorType: this.getErrorType(statusCode, errorMessage),
          errorCode: errorData?.error?.code,
        });

        throw new Error(errorMessage);
      }

      const data: LLMResponse = await response.json();

      // Log success metrics
      await this.logMetrics(request, {
        responseTime: Date.now() - startTime,
        success: true,
        statusCode: 200,
        usage: usageFromOpenAI(data.usage)
          ?? estimateUsage(messagesText(request.messages), data.choices?.[0]?.message?.content ?? ''),
        hasTools: request.tools && request.tools.length > 0,
        messageCount: request.messages.length,
      });

      return data;
    } catch (error: any) {
      // Ensure metrics are logged even if there's an exception
      if (success) {
        await this.logMetrics(request, {
          responseTime: Date.now() - startTime,
          success: false,
          statusCode: statusCode || 500,
          errorMessage: error.message,
          errorType: error.name || 'Error',
        });
      }
      throw error;
    }
  }

  /**
   * Call Gemini API (OpenAI-compatible endpoint)
   */
  private async geminiChatCompletion(request: LLMRequest): Promise<LLMResponse> {
    const startTime = Date.now();
    let response: Response | undefined;
    let success = true;
    let statusCode = 200;
    let errorMessage: string | undefined;

    try {
      const apiRequest = toApiRequest(request);
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.geminiToken}`,
        },
        body: JSON.stringify(apiRequest),
      });

      statusCode = response.status;

      if (!response.ok) {
        success = false;
        let errorData: any;
        try {
          errorData = await response.json();
          errorMessage = errorData.error?.message || errorData.message || response.statusText;
        } catch {
          errorMessage = await response.text() || response.statusText;
        }

        await this.logMetrics(request, {
          responseTime: Date.now() - startTime,
          success: false,
          statusCode,
          errorMessage,
          errorType: this.getErrorType(statusCode, errorMessage),
          errorCode: errorData?.error?.code,
        });

        throw new Error(errorMessage);
      }

      const data: LLMResponse = await response.json();

      await this.logMetrics(request, {
        responseTime: Date.now() - startTime,
        success: true,
        statusCode: 200,
        usage: usageFromOpenAI(data.usage)
          ?? estimateUsage(messagesText(request.messages), data.choices?.[0]?.message?.content ?? ''),
        hasTools: request.tools && request.tools.length > 0,
        messageCount: request.messages.length,
      });

      return data;
    } catch (error: any) {
      if (success) {
        await this.logMetrics(request, {
          responseTime: Date.now() - startTime,
          success: false,
          statusCode: statusCode || 500,
          errorMessage: error.message,
          errorType: error.name || 'Error',
        });
      }
      throw error;
    }
  }

  private async *geminiStreamChatCompletion(request: LLMRequest, tracker: StreamTracker): AsyncGenerator<string> {
    const apiRequest = toApiRequest(request);
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.geminiToken}`,
      },
      body: JSON.stringify({ ...apiRequest, stream: true, stream_options: { include_usage: true } }),
    });

    if (!response.ok) {
      throw await streamHttpError(response, tracker);
    }

    yield* this.readOpenAIStream(response, tracker);
  }

  /**
   * True for OpenAI's reasoning-family models (o1/o3/gpt-5.x), which have
   * quirks that regular chat models (gpt-4o, gpt-4.1, ...) don't share.
   */
  private isOpenAIReasoningModel(model: string): boolean {
    return /^(o\d|gpt-5)/.test(model);
  }

  /**
   * OpenAI's newer models (o1/o3/gpt-5.x reasoning family) reject the legacy
   * `max_tokens` param and require `max_completion_tokens` instead. They also
   * reject function tools combined with a non-'none' reasoning_effort on
   * /v1/chat/completions (so force it off whenever tools are present), and
   * only accept the default `temperature` of 1 (so drop any override).
   */
  private toOpenAIRequestBody(apiRequest: Record<string, any>): Record<string, any> {
    const { max_tokens, ...rest } = apiRequest;
    const body = max_tokens !== undefined ? { ...rest, max_completion_tokens: max_tokens } : rest;
    if (!this.isOpenAIReasoningModel(body.model)) return body;

    const { temperature: _temperature, ...reasoningBody } = body;
    if (reasoningBody.tools?.length && reasoningBody.reasoning_effort === undefined) {
      return { ...reasoningBody, reasoning_effort: 'none' };
    }
    return reasoningBody;
  }

  /**
   * Call OpenAI API (OpenAI-compatible endpoint)
   */
  private async openaiChatCompletion(request: LLMRequest): Promise<LLMResponse> {
    const startTime = Date.now();
    let response: Response | undefined;
    let success = true;
    let statusCode = 200;
    let errorMessage: string | undefined;

    try {
      const apiRequest = toApiRequest(request);
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.openaiToken}`,
        },
        body: JSON.stringify(this.toOpenAIRequestBody(apiRequest)),
      });

      statusCode = response.status;

      if (!response.ok) {
        success = false;
        let errorData: any;
        try {
          errorData = await response.json();
          errorMessage = errorData.error?.message || errorData.message || response.statusText;
        } catch {
          errorMessage = await response.text() || response.statusText;
        }

        await this.logMetrics(request, {
          responseTime: Date.now() - startTime,
          success: false,
          statusCode,
          errorMessage,
          errorType: this.getErrorType(statusCode, errorMessage),
          errorCode: errorData?.error?.code,
        });

        throw new Error(errorMessage);
      }

      const data: LLMResponse = await response.json();

      await this.logMetrics(request, {
        responseTime: Date.now() - startTime,
        success: true,
        statusCode: 200,
        usage: usageFromOpenAI(data.usage)
          ?? estimateUsage(messagesText(request.messages), data.choices?.[0]?.message?.content ?? ''),
        hasTools: request.tools && request.tools.length > 0,
        messageCount: request.messages.length,
      });

      return data;
    } catch (error: any) {
      if (success) {
        await this.logMetrics(request, {
          responseTime: Date.now() - startTime,
          success: false,
          statusCode: statusCode || 500,
          errorMessage: error.message,
          errorType: error.name || 'Error',
        });
      }
      throw error;
    }
  }

  private async *openaiStreamChatCompletion(request: LLMRequest, tracker: StreamTracker): AsyncGenerator<string> {
    const apiRequest = toApiRequest(request);
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.openaiToken}`,
      },
      body: JSON.stringify({
        ...this.toOpenAIRequestBody(apiRequest),
        stream: true,
        stream_options: { include_usage: true },
      }),
    });

    if (!response.ok) {
      throw await streamHttpError(response, tracker);
    }

    yield* this.readOpenAIStream(response, tracker);
  }

  /**
   * Call Ollama API
   * Uses stream=true internally to avoid headersTimeout on slow responses,
   * but buffers the full response before returning (acts like non-streaming).
   */
  private async ollamaChatCompletion(request: LLMRequest): Promise<LLMResponse> {
    const startTime = Date.now();
    let success = true;
    let statusCode = 200;
    let errorMessage: string | undefined;

    try {
      // Convert multimodal messages to text-only for Ollama (doesn't support content arrays)
      const normalizedMessages = request.messages.map(msg => {
        if (Array.isArray(msg.content)) {
          // Convert content array to string with image URLs
          const textParts: string[] = [];
          const imageParts: string[] = [];

          for (const part of msg.content) {
            if (part.type === 'text' && part.text) {
              textParts.push(part.text);
            } else if (part.type === 'image_url' && part.image_url?.url) {
              imageParts.push(part.image_url.url);
            }
          }

          let content = textParts.join('\n');
          if (imageParts.length > 0) {
            content += `\n\n[Image URLs: ${imageParts.join(', ')}]`;
          }

          return { ...msg, content };
        }
        return msg;
      });

      const ollamaBody = {
        model: request.model,
        messages: normalizedMessages,
        stream: true,  // Use streaming to send headers immediately
        tools: request.tools,
        options: {
          temperature: request.temperature,
          num_predict: request.max_tokens,
        },
      };
      console.log('[Ollama] Sending tools:', JSON.stringify(request.tools?.map(t => t.function?.name)));
      let response = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(ollamaBody),
        signal: AbortSignal.timeout(600000),
      });

      // If model doesn't support tools, retry without them
      if (!response.ok && request.tools?.length) {
        const errorText = await response.text();
        if (errorText.includes('does not support tools')) {
          console.log('[Ollama] Model does not support tools, retrying without tools');
          response = await fetch(`${this.baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...ollamaBody, tools: undefined }),
            signal: AbortSignal.timeout(600000),
          });
        } else {
          statusCode = response.status;
          success = false;
          errorMessage = errorText || response.statusText;
          await this.logMetrics(request, {
            responseTime: Date.now() - startTime,
            success: false,
            statusCode,
            errorMessage,
            errorType: this.getErrorType(statusCode, errorMessage),
          });
          throw new Error(errorMessage);
        }
      }

      statusCode = response.status;

      if (!response.ok) {
        success = false;
        const errorText = await response.text();
        errorMessage = errorText || response.statusText;

        await this.logMetrics(request, {
          responseTime: Date.now() - startTime,
          success: false,
          statusCode,
          errorMessage,
          errorType: this.getErrorType(statusCode, errorMessage),
        });

        throw new Error(errorMessage);
      }

      // Read the stream and reconstruct the final response.
      // Tool calls come in intermediate chunks (done: false); the final chunk
      // (done: true) only contains usage stats and no message content.
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finalData: any = null;
      let messageContent = '';
      let messageToolCalls: any[] | undefined;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed.message?.content) {
              messageContent += parsed.message.content;
            }
            if (parsed.message?.tool_calls) {
              messageToolCalls = parsed.message.tool_calls;
            }
            if (parsed.done) {
              finalData = parsed;
            }
          } catch { /* skip malformed lines */ }
        }
      }

      if (!finalData) {
        throw new Error('No final response from Ollama stream');
      }

      console.log('[Ollama] tool_calls received:', JSON.stringify(messageToolCalls));
      console.log('[Ollama] finish_reason:', finalData.done_reason);

      const data = finalData;

      // Convert Ollama response to standard format
      const standardResponse: LLMResponse = {
        choices: [{
          message: {
            role: 'assistant',
            content: messageContent,
            tool_calls: messageToolCalls,
          },
          finish_reason: data.done_reason || (data.done ? 'stop' : 'length'),
        }],
        usage: {
          prompt_tokens: data.prompt_eval_count || 0,
          completion_tokens: data.eval_count || 0,
          total_tokens: (data.prompt_eval_count || 0) + (data.eval_count || 0),
        },
        model: request.model,
      };

      // Log success metrics
      await this.logMetrics(request, {
        responseTime: Date.now() - startTime,
        success: true,
        statusCode: 200,
        usage: usageFromOllama(finalData) ?? estimateUsage(messagesText(request.messages), messageContent),
        hasTools: request.tools && request.tools.length > 0,
        messageCount: request.messages.length,
      });

      return standardResponse;
    } catch (error: any) {
      // Ensure metrics are logged even if there's an exception
      if (success) {
        await this.logMetrics(request, {
          responseTime: Date.now() - startTime,
          success: false,
          statusCode: statusCode || 500,
          errorMessage: error.message,
          errorType: error.name || 'Error',
        });
      }
      throw error;
    }
  }

  /**
   * Stream Anthropic API response
   */
  private async *anthropicStreamChatCompletion(request: LLMRequest, tracker: StreamTracker): AsyncGenerator<string> {
    const systemMsg = request.messages.find(m => m.role === 'system');
    const systemPrompt = systemMsg ? (typeof systemMsg.content === 'string' ? systemMsg.content : '') : '';
    const messages = convertToAnthropicMessages(request.messages);

    // Convert tools from OpenAI to Anthropic format
    const tools = request.tools?.map((tool: any) => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
    })) || [];

    try {
      const stream = this.anthropicClient!.messages.stream({
        model: request.model,
        max_tokens: request.max_tokens || 4096,
        system: systemPrompt || undefined,
        tools: tools.length > 0 ? tools : undefined,
        messages: messages,
        temperature: request.temperature,
      });

      // message_start carries the input usage; message_delta the running output count.
      let usage: Record<string, unknown> = {};
      for await (const event of stream) {
        if (event.type === 'message_start' && event.message?.usage) {
          usage = { ...event.message.usage };
          tracker.usage = usageFromAnthropic(usage);
        } else if (event.type === 'message_delta' && event.usage) {
          for (const [key, value] of Object.entries(event.usage)) {
            if (typeof value === 'number') usage[key] = value;
          }
          tracker.usage = usageFromAnthropic(usage);
        } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          yield event.delta.text;
        }
      }
    } catch (error: any) {
      tracker.status = error.status;
      const wrapped: StatusError = new Error(`Anthropic streaming error: ${error.message}`);
      wrapped.status = error.status;
      throw wrapped;
    }
  }

  /**
   * Call Anthropic API (non-streaming)
   */
  private async anthropicChatCompletion(request: LLMRequest): Promise<LLMResponse> {
    const startTime = Date.now();
    let success = true;
    let statusCode = 200;
    let errorMessage: string | undefined;

    try {
      const systemMsg = request.messages.find(m => m.role === 'system');
      const systemPrompt = systemMsg ? (typeof systemMsg.content === 'string' ? systemMsg.content : '') : '';
      const messages = convertToAnthropicMessages(request.messages);

      // Convert tools from OpenAI to Anthropic format
      const tools = request.tools?.map((tool: any) => ({
        name: tool.function.name,
        description: tool.function.description,
        input_schema: tool.function.parameters,
      })) || [];

      const response = await this.anthropicClient!.messages.create({
        model: request.model,
        max_tokens: request.max_tokens || 4096,
        system: systemPrompt || undefined,
        tools: tools.length > 0 ? tools : undefined,
        messages: messages,
        temperature: request.temperature,
      });

      const usage = usageFromAnthropic(response.usage);

      // Convert Anthropic response to OpenAI format
      let content = '';
      const toolCalls: any[] = [];

      for (const block of response.content) {
        if (block.type === 'text') {
          content += block.text;
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input),
            },
          });
        }
      }

      const llmResponse: LLMResponse = {
        choices: [{
          message: {
            role: 'assistant',
            content: content,
            tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
          },
          finish_reason: response.stop_reason === 'tool_use' ? 'tool_calls' : 'stop',
        }],
        model: request.model,
        usage: usage ? {
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          total_tokens: usage.promptTokens + usage.completionTokens,
        } : undefined,
      };

      await this.logMetrics(request, {
        responseTime: Date.now() - startTime,
        success: true,
        statusCode: 200,
        usage: usage ?? estimateUsage(messagesText(request.messages), content),
        hasTools: tools.length > 0,
        messageCount: request.messages.length,
      });

      return llmResponse;
    } catch (error: any) {
      success = false;
      statusCode = error.status || 500;
      errorMessage = error.message || error.error?.message || 'Unknown error';

      await this.logMetrics(request, {
        responseTime: Date.now() - startTime,
        success: false,
        statusCode: statusCode,
        errorMessage: errorMessage,
        errorType: error.name || 'Error',
      });

      throw error;
    }
  }

  /**
   * Logs the call (api_logs) and its usage and cost (tokens_usage), attributed
   * to the request's purpose, user, conversation and domain.
   */
  private async logMetrics(request: LLMRequest, data: {
    responseTime: number;
    success: boolean;
    statusCode: number;
    errorMessage?: string;
    errorType?: string;
    errorCode?: string | null;
    usage?: NormalizedUsage | null;
    hasTools?: boolean;
    messageCount?: number;
    streamed?: boolean;
  }) {
    const provider = this.provider;
    const billingError = data.success ? null : classifyBillingError(provider, data.errorMessage, data.errorCode);
    try {
      await metricsService.logApiCall({
        api_name: provider === 'github' ? 'github-models' : provider,
        endpoint: '/chat/completions',
        method: 'POST',
        response_time_ms: data.responseTime,
        status_code: data.statusCode,
        success: data.success,
        error_message: data.errorMessage,
        error_type: billingError === 'credit_exhausted'
          ? 'CreditExhaustedError'
          : billingError === 'provider_spend_limit'
            ? 'ProviderSpendLimitError'
            : data.errorType,
        user_id: request.userId,
        metadata: {
          model: request.model,
          purpose: request.purpose,
          domain: request.domain ?? undefined,
          has_tools: data.hasTools,
          message_count: data.messageCount,
          streamed: data.streamed || undefined,
        },
      });
    } catch (error) {
      // Metrics failures must never break the app.
      console.error('Failed to log metrics:', error);
    }

    if (billingError) void notifyBillingError(provider, billingError, request.domain);

    // Tokens a provider counted are billed even when the call then failed.
    if (data.usage) {
      await recordLlmUsage({
        provider,
        model: request.model,
        usage: data.usage,
        attribution: {
          purpose: request.purpose,
          userId: request.userId,
          conversationId: request.conversationId,
          domain: request.domain,
        },
        metadata: {
          has_tools: data.hasTools,
          message_count: data.messageCount,
          streamed: data.streamed || undefined,
        },
      });
    }
  }

  /**
   * Determine error type from status code and message
   */
  private getErrorType(statusCode: number, message?: string): string {
    const msg = typeof message === 'string' ? message : '';
    if (msg.includes('Rate limit')) return 'RateLimitError';
    if (msg.includes('authentication')) return 'AuthenticationError';
    if (msg.includes('quota')) return 'QuotaError';

    switch (statusCode) {
      case 400: return 'BadRequestError';
      case 401: return 'AuthenticationError';
      case 403: return 'PermissionError';
      case 404: return 'NotFoundError';
      case 429: return 'RateLimitError';
      case 500: return 'ServerError';
      case 503: return 'ServiceUnavailableError';
      default: return 'APIError';
    }
  }
}
